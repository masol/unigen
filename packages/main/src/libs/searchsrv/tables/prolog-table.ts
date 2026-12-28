// packages/main/src/libs/searchsrv/tables/prolog-table.ts
//
// Prolog clause 检索表（LanceDB）。
//
// 设计：
//  - 一张共享表 + instance_id 过滤（参考 ToolTable 的 server_id 模式）
//  - id 由 sha1(instanceId + '\0' + head) 生成：规避 head 中单引号的 SQL 转义
//    问题 + 规避 (instanceId, head) 拼接歧义
//  - text = description + head + body，用于 embedding / FTS；
//    不含 rationale（rationale 是过程性语言，容易污染召回）
//  - 全量同步走 `syncInstance`：diff 后只重算变化的项（保留未变项的 vector）
//
// 调用约定：
//  - `syncInstance` 是幂等的；上层（PrologSyncService）根据 dirty 标志触发

import {
    extractPrologPredicate,
    normalizeClausePart,
} from "$libs/prolog/clauses.js";
import type { PrologClause } from "$libs/prolog/types.js";
import type { Table } from "@lancedb/lancedb";
import type { Schema } from "apache-arrow";
import Logger from "electron-log/main.js";
import { createHash } from "node:crypto";
import { getPrologSchema, PROLOG_TABLE } from "../schema.js";
import type { SearchDbBase } from "../search-db-base.js";
import { SearchTableBase } from "../search-table-base.js";
import type { SearchOptions, SearchRow } from "../types.js";

/** Prolog clause 检索行（一行对应一个 head）。 */
export interface PrologClauseRow extends Record<string, unknown> {
    id: string;
    instance_id: string;
    head: string;
    predicate: string;
    kind: string;
    body: string;
    /** 用于 embedding / FTS 的线性化文本：description + head + body */
    text: string;
    /** JSON：{ description, rationale, meta } */
    metadata: string;
    vector?: number[];
    /** 启用 Rerank 时附带精排分数；未启用时不出现。 */
    rerankScore?: number;
    created_at?: string;
    updated_at?: string;
}

/** `syncInstance` 的执行结果摘要。 */
export interface PrologSyncResult {
    /** 新增或内容变更（重算 vector）的行数。 */
    upserted: number;
    /** 删除的行数（head 已不在 SQLite）。 */
    deleted: number;
    /** 未变化、保留原 vector 的行数。 */
    unchanged: number;
}

/** 批 delete 的单条 SQL 最大 id 数；避免 SQL 过长。 */
const DELETE_CHUNK_SIZE = 100;

/**
 * 构造 clause 的检索行 id。
 *
 * `instance_id` 与 `head` 都可能包含任意字符；直接拼接会产生歧义：
 *   - `("a::b", "c")` 与 `("a", "b::c")` 拼出同一个 `a::b::c`；
 *   - head 中的 `'` 会破坏 SQL 单引号字面量（需先转义）。
 *
 * 用 sha1 把这一对压成定长 id：
 *   - `prolog:` 前缀仅作调试可读性（表内 id 本身唯一）；
 *   - 16 位 hex = 64 bits；对几千到几万量级 collision 概率可忽略。
 */
function makeClauseId(instanceId: string, head: string): string {
    const hash = createHash("sha1")
        .update(`${instanceId}\0${head}`)
        .digest("hex")
        .slice(0, 16);
    return `prolog:${hash}`;
}

/**
 * 构造 embedding / FTS 的源文本。
 *
 * - description 若存在：放最前（自然语言最贴合用户 query）
 * - head 一定加入（LLM 需要看到准确谓词）
 * - body 若有（rule）：加入
 * - **不含 rationale**：reasoning 是过程性语言（"因为 X 所以 Y"），
 *   容易在语义匹配时污染召回
 */
function buildClauseText(clause: PrologClause): string {
    const parts: string[] = [];
    if (clause.description?.trim()) {
        parts.push(clause.description.trim());
    }
    const head = clause.head?.trim() ?? "";
    if (head) parts.push(head);
    if (clause.body?.trim()) {
        parts.push(`:- ${clause.body.trim()}`);
    }
    return parts.join("\n");
}

/** 构造 metadata JSON（description / rationale / meta 完整保留）。 */
function buildMetadataJson(clause: PrologClause): string {
    return JSON.stringify({
        description: clause.description ?? "",
        rationale: clause.rationale ?? "",
        meta: clause.meta ?? {},
    });
}

/** SQL 单引号字面量转义。 */
function escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
}

export class PrologTable extends SearchTableBase<PrologClauseRow> {
    constructor(host: SearchDbBase, name = PROLOG_TABLE) {
        super(host, name);
    }

    protected schema(vecSize: number): Schema {
        return getPrologSchema(vecSize);
    }

    protected ftsColumns(): string[] {
        // head: 精确片段（"ancestor(" 等）
        // text: description 的模糊匹配
        return ["head", "text"];
    }

    /**
     * 覆写：在基类 id btree + FTS 索引之后，追加 `instance_id` btree。
     *
     * 与 ToolTable 的 `server_id` 索引模式一致用途：
     *  `WHERE instance_id = ?` 走索引。
     */
    protected async ensureIndexes(
        table: Table = this.ensureTable(),
    ): Promise<void> {
        await super.ensureIndexes(table);

        try {
            await table.createIndex("instance_id", {
                config: this.host.lanceInst.Index.btree(),
                replace: true,
            });
        } catch (error) {
            Logger.warn(
                `[Search] 表 [${this.name}] 创建 instance_id 索引失败:`,
                error,
            );
        }
    }

    /**
     * 单 instance 全量 diff 同步。
     *
     * 语义：
     *  - head 已不在 incoming：删除对应行
     *  - head 在且所有字段不变：**跳过**（保留原 vector，避免重复计算 embedding）
     *  - 新增或变更：先 delete 旧行、再 add 新行
     *
     * **非原子**（delete + add 两次 LanceDB 操作）；失败时下一次 sync 以
     * LanceDB 当前状态为基线重新对齐，语义幂等。
     */
    async syncInstance(
        instanceId: string,
        clauses: readonly PrologClause[],
    ): Promise<PrologSyncResult> {
        const existing = await this.listByInstance(instanceId);
        const existingByHead = new Map<string, PrologClauseRow>();
        for (const row of existing) {
            existingByHead.set(row.head, row);
        }

        const incomingByHead = new Map<string, PrologClause>();
        for (const clause of clauses) {
            const head = normalizeClausePart(clause.head);
            if (!head) continue;
            incomingByHead.set(head, clause);
        }

        const toDeleteIds: string[] = [];
        const toUpsertIds: string[] = [];
        const toUpsertClauses: PrologClause[] = [];
        let unchanged = 0;

        // 1) 找出要删的（existed 但 incoming 中没有）
        for (const [head, row] of existingByHead) {
            if (!incomingByHead.has(head)) {
                toDeleteIds.push(row.id);
            }
        }

        // 2) 找出新增 / 变更项
        for (const [head, clause] of incomingByHead) {
            const current = existingByHead.get(head);
            if (!current) {
                // 新增
                toUpsertIds.push(makeClauseId(instanceId, head));
                toUpsertClauses.push(clause);
                continue;
            }
            if (this.#isSameClause(clause, current)) {
                unchanged++;
                continue;
            }
            // 变更：删旧行 + 写新行（新 id 与旧 id 相同，因 id 由 (instanceId, head) 派生）
            toUpsertIds.push(current.id);
            toUpsertClauses.push(clause);
        }

        if (toDeleteIds.length > 0) {
            await this.deleteByIds(toDeleteIds);
        }

        if (toUpsertClauses.length > 0) {
            // LanceDB 的 add 不会按 id 去重（与 SQL UPSERT 语义不同），
            // 变更项必须先 delete 旧行再 add，否则同 id 会出双行。
            await this.deleteByIds(toUpsertIds);
            await this.add(
                toUpsertClauses.map((c) => this.#toRecord(instanceId, c)),
            );
        }

        return {
            upserted: toUpsertClauses.length,
            deleted: toDeleteIds.length,
            unchanged,
        };
    }

    /** 列出某 instance 下的全部行（跳过 vector 大字段）。 */
    async listByInstance(instanceId: string): Promise<PrologClauseRow[]> {
        const escaped = escapeSqlLiteral(instanceId);
        return (await this.ensureTable()
            .query()
            .where(`instance_id = '${escaped}'`)
            .select([
                "id",
                "instance_id",
                "head",
                "predicate",
                "kind",
                "body",
                "text",
                "metadata",
                "created_at",
                "updated_at",
            ])
            .toArray()) as PrologClauseRow[];
    }

    /** 按 id 获取单行（复用基类 protected `findById`）。 */
    async getById(id: string): Promise<PrologClauseRow | null> {
        return this.findById(id);
    }

    /** 按 instanceId + head 定位单行。 */
    async getByHead(
        instanceId: string,
        head: string,
    ): Promise<PrologClauseRow | null> {
        const normalized = normalizeClausePart(head);
        if (!normalized) return null;
        return this.findById(makeClauseId(instanceId, normalized));
    }

    /**
     * 检索某 instance 下的 clause（语义 + FTS 混合）。
     *
     * 强制限定 `instance_id`；`opts.filter` 与 instance 过滤以 `AND` 组合。
     */
    async searchClauses(
        instanceId: string,
        queryText: string,
        opts: SearchOptions = {},
    ): Promise<PrologClauseRow[]> {
        const trimmedInstance = instanceId.trim();
        const trimmedQuery = queryText.trim();
        if (!trimmedInstance || !trimmedQuery) return [];

        const instanceFilter = `instance_id = '${escapeSqlLiteral(trimmedInstance)}'`;
        const userFilter = opts.filter?.trim();
        const combined = userFilter
            ? `(${userFilter}) AND (${instanceFilter})`
            : instanceFilter;

        // 注意：opts 展开在前、filter 在后 —— 确保我们合并后的 filter 生效
        // （调用方通过 opts.filter 传的过滤条件已被并入 combined）。
        return this.search(queryText, {
            mode: "hybrid",
            ...opts,
            filter: combined,
        });
    }

    /**
     * 按 id 批量删除。
     *
     * 分批执行（避免单条 SQL 过长）；批量失败时退化为逐条删除；完成后
     * 调度一次 optimize（LanceDB delete 只落标记，FTS 索引需要 optimize
     * 刷新；同批 add 也会调度 -> debounce 只 optimize 一次）。
     */
    async deleteByIds(ids: readonly string[]): Promise<void> {
        if (ids.length === 0) return;

        const unique = [
            ...new Set(ids.map((id) => id.trim()).filter(Boolean)),
        ];
        if (unique.length === 0) return;

        const table = this.ensureTable();

        for (let i = 0; i < unique.length; i += DELETE_CHUNK_SIZE) {
            const chunk = unique.slice(i, i + DELETE_CHUNK_SIZE);
            const escaped = chunk
                .map((id) => `'${escapeSqlLiteral(id)}'`)
                .join(",");

            try {
                await table.delete(`id IN (${escaped})`);
            } catch (error) {
                Logger.warn(
                    `[Search] 表 [${this.name}] 批量删除失败，逐条退化:`,
                    error,
                );
                for (const id of chunk) {
                    await table.delete(`id = '${escapeSqlLiteral(id)}'`);
                }
            }
        }

        this.scheduleOptimize();
    }

    /**
     * 判断 clause 与行内容是否一致（用于 diff 跳过未变项）。
     *
     * 比较：
     *  - kind / body（最核心的语义字段）
     *  - predicate（派生，防御性检查：若旧版有 bug 会重新写）
     *  - text（与 buildClauseText 输出对比）
     *  - metadata 里的 description / rationale / meta
     *
     * 未变化项保留原 vector，避免重复 embedding。
     */
    #isSameClause(clause: PrologClause, row: PrologClauseRow): boolean {
        if ((row.kind ?? "") !== clause.kind) return false;
        if ((row.body ?? "") !== (clause.body ?? "")) return false;

        const expectedPredicate = extractPrologPredicate(clause.head);
        if ((row.predicate ?? "") !== expectedPredicate) return false;

        const expectedText = buildClauseText(clause);
        if ((row.text ?? "") !== expectedText) return false;

        try {
            const parsed = JSON.parse(row.metadata ?? "{}") as {
                description?: unknown;
                rationale?: unknown;
                meta?: unknown;
            };

            const currentDescription =
                typeof parsed.description === "string"
                    ? parsed.description
                    : "";
            if (currentDescription !== (clause.description ?? "")) {
                return false;
            }

            const currentRationale =
                typeof parsed.rationale === "string"
                    ? parsed.rationale
                    : "";
            if (currentRationale !== (clause.rationale ?? "")) {
                return false;
            }

            // 用稳定序列化比较 meta：`JSON.stringify` 依赖对象属性插入顺序，
            // 若 SQLite / LanceDB 往返后 key 顺序变化会产生 false positive
            // （多算一次 embedding、不影响正确性）。stableStringify 消除这个
            // tail risk。
            const currentMeta = stableStringify(parsed.meta ?? {});
            const expectedMeta = stableStringify(clause.meta ?? {});
            if (currentMeta !== expectedMeta) return false;
        } catch {
            // metadata 不是合法 JSON（脏数据 / 老版本格式）→ 按"有变更"处理
            return false;
        }

        return true;
    }

    #toRecord(instanceId: string, clause: PrologClause): SearchRow {
        const now = new Date().toISOString();
        const head = normalizeClausePart(clause.head);

        return {
            id: makeClauseId(instanceId, head),
            instance_id: instanceId,
            head,
            predicate: extractPrologPredicate(head),
            kind: clause.kind,
            body: clause.body ?? "",
            text: buildClauseText(clause),
            metadata: buildMetadataJson(clause),
            created_at: now,
            updated_at: now,
        };
    }
}

/**
 * 稳定序列化：对象 key 排序、数组保序。
 *
 * `JSON.stringify` 依赖对象属性插入顺序，两个语义相同但插入顺序不同的
 * 对象会产生不同字符串。用于 `#isSameClause` 比较 metadata.meta：避免
 * 上游重排 key 时误判为"有变更"（会触发不必要的 embedding 重算）。
 *
 * 只用于比较，不用于存储（存储用 JSON.stringify，路径更短）。
 *
 * ⚠️ 仅比较有限元数据（description / rationale / meta），不含循环引用。
 */
function stableStringify(value: unknown): string {
    if (value === null || value === undefined) return "null";
    const t = typeof value;
    if (t !== "object") {
        return JSON.stringify(value) ?? "null";
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => stableStringify(item)).join(",")}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const entries = keys.map(
        (key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`,
    );
    return `{${entries.join(",")}}`;
}