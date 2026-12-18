// search-table-base.ts
import type { Query, Table, VectorQuery } from "@lancedb/lancedb";
import type { Schema } from "apache-arrow";
import Logger from "electron-log/main.js";
import { throwPrecondition } from "../utils/err.js";
import { getGlobalRerankService } from "./global-rerank-service.js";
import { getIndexStatusService } from "./index-status.js";
import { ZERO_VECTOR_META_KEY } from "./metadata-keys.js";
import { createFtsConfig } from "./schema.js";
import type { SearchDbBase } from "./search-db-base.js";
import type { SearchOptions, SearchRow } from "./types.js";

/**
 * 未配置 embed_model 时用于建表的占位向量维度。
 * FTS 仍可正常工作，向量字段写入零向量；后续配置 embedding 会整体重建。
 */
const PLACEHOLDER_VEC_SIZE = 1;

/**
 * 启用 Rerank 时，先多取若干候选，再交给 Rerank 精排。
 * 3 倍是检索场景中较常见的候选扩展倍数。
 */
const RERANK_CANDIDATE_MULTIPLIER = 3;

/** RRF 平滑常数默认值，与 LanceDB RRFReranker 默认值保持一致 */
const DEFAULT_RRF_K = 60;

/**
 * 断崖检测的固定参数。
 *
 * - MIN_TOP_K：即使断崖很早，也至少保留这么多条，避免空结果；
 * - GAP_ABS_MULTIPLIER：相邻 gap 超过平均 gap 的倍数，视为断崖；
 * - GAP_REL_RATIO：相邻 gap / 当前分 的相对比例下限，避免整体分数接近时误判。
 *
 * 这里没有绝对 minScore：rerank 分数是排序信号，不具备跨查询可比性。
 * 断崖由当前候选集分布决定，不使用全局固定阈值。
 */
const GAP_MIN_TOP_K = 2;
const GAP_ABS_MULTIPLIER = 2;
const GAP_REL_RATIO = 0.2;

/**
 * 写入后合并增量数据 / 更新 FTS 索引的 debounce 延迟（毫秒）。
 *
 * 500ms 覆盖"批量 add 一次"的典型场景；连续写入会重置计时器，
 * 只在静默后触发一次 optimize。表越大越需要 debounce，
 * 因为 `optimize()` 会全量合并小文件、清理旧版本。
 */
const OPTIMIZE_DELAY_MS = 500;

/**
 * 单条 SQL `WHERE id IN (...)` 的最大 id 数量。
 *
 * 用于 `#findMissingIds` 的存在性批量查询：过长的 IN 列表容易触达
 * SQL 解析 / 参数节点上限。取值与 `ToolTable.DELETE_CHUNK_SIZE`
 * 保持一致，便于排障与调优。
 */
const METADATA_UPDATE_CHUNK_SIZE = 100;

const RENAME_UNSUPPORTED_KEY = Symbol.for(
    "unigen.singleton.renameTableUnsupported",
);

interface RenameTableState {
    unsupported: boolean;
}

function getRenameTableState(): RenameTableState {
    const g = globalThis as unknown as Record<
        symbol,
        RenameTableState | undefined
    >;
    return (g[RENAME_UNSUPPORTED_KEY] ??= { unsupported: false });
}

type RenameableConnection = {
    renameTable?: (from: string, to: string) => Promise<void>;
};

/**
 * 判断是否应执行 debug 日志。
 *
 * electron-log v5 的 `level` 是字符串：`"debug" | "silly"` 会打开 debug 输出。
 * 读 level 是同步属性访问，开销极小；但参数里的 `JSON.stringify` 等
 * 高成本表达式必须在这里门控后才能延迟构造。
 *
 * 若将来 electron-log 改 API，此函数返回 false 时最多"少打日志"，
 * 不影响功能。
 */
function isDebugEnabled(): boolean {
    const level = String(
        (Logger as unknown as { level?: unknown }).level ?? "",
    ).toLowerCase();
    return level === "debug" || level === "silly";
}

/**
 * 单个 metadata 更新项。
 *
 * `id` 必须已存在于表中；`metadata` 应是一个 JSON 字符串（与库里
 * `metadata` 列的存储形态一致），本方法**不做序列化 / 反序列化**，
 * 由调用方保证形态，避免在批量路径上重复 `JSON.parse` / `stringify`。
 */
export interface MetadataUpdate {
    id: string;
    metadata: string;
}

export abstract class SearchTableBase<
    T extends Record<string, unknown> = Record<string, unknown>,
> {
    protected table: Table | null = null;
    readonly name: string;

    /** 当前表的向量维度；init / 交换后从 schema 读取 */
    #vecSize: number | null = null;

    /**
     * 正在进行的后台重建。
     * 用于防重入：多个检索同时发现维度不一致时，只触发一次重建。
     */
    #aligning: Promise<void> | null = null;

    /**
     * 已排队但尚未开始执行的后台重建。
     * requestAlign 用 setTimeout(..., 0) 让出当前 tick，避免打断正在
     * toArray 的 query；在 setTimeout 回调执行前，新的检索命中本字段
     * 会被直接吞掉，不会重复排队。
     */
    #alignPending = false;

    /** optimize 的 debounce 定时器（每实例一个）。 */
    #optimizeTimer: ReturnType<typeof setTimeout> | null = null;
    /** 是否有 optimize 正在执行。 */
    #optimizeRunning = false;
    /** optimize 期间又收到新写入，需要在当前次完成后重跑一次。 */
    #optimizeAgain = false;
    /** 一旦发现当前 LanceDB 不支持 optimize()，后续不再尝试。 */
    #optimizeUnsupported = false;

    constructor(
        protected readonly host: SearchDbBase,
        name: string,
    ) {
        this.name = name;
    }

    protected abstract schema(vecSize: number): Schema;

    protected ftsColumns(): string[] {
        return ["text"];
    }

    close(): void {
        if (this.#optimizeTimer) {
            clearTimeout(this.#optimizeTimer);
            this.#optimizeTimer = null;
        }
        // 不强行重置 #optimizeRunning：正在执行的 optimize 会在自己的
        // finally 里复位；close 后 ensureTable() 抛错被 catch，一次 warn 即可。

        if (!this.table) return;
        try {
            this.table.close();
        } catch (error) {
            Logger.warn(`[Search] 表 [${this.name}] 关闭异常:`, error);
        }
        this.table = null;
        this.#vecSize = null;
    }

    async init(): Promise<void> {
        if (this.table) return;

        const names = await this.host.db.tableNames();
        if (names.includes(this.name)) {
            this.table = await this.host.db.openTable(this.name);
            this.#vecSize = await this.readVectorSize(this.table);
            return;
        }

        await this.createTable();
    }

    protected async createTable(): Promise<void> {
        const vecSize = this.host.embedReady
            ? this.host.embedSize
            : PLACEHOLDER_VEC_SIZE;

        this.#vecSize = vecSize;
        this.table = await this.createTableNamed(this.name, vecSize);
    }

    protected async createTableNamed(
        name: string,
        vecSize: number,
    ): Promise<Table> {
        const table = await this.host.db.createEmptyTable(
            name,
            this.schema(vecSize),
        );

        await this.ensureIndexes(table);
        return table;
    }

    protected async ensureIndexes(
        table: Table = this.ensureTable(),
    ): Promise<void> {
        try {
            await table.createIndex("id", {
                config: this.host.lanceInst.Index.btree(),
                replace: true,
            });
        } catch (error) {
            Logger.warn(
                `[Search] 表 [${this.name}] 创建 id 索引失败:`,
                error,
            );
        }

        for (const column of this.ftsColumns()) {
            try {
                await table.createIndex(column, {
                    config: createFtsConfig(this.host.lanceInst),
                    replace: true,
                });
            } catch (error) {
                Logger.warn(
                    `[Search] 表 [${this.name}] 创建 FTS(${column}) 索引失败:`,
                    error,
                );
            }
        }
    }

    /**
     * 按当前 FTS 分词策略重建本表的全文检索索引。
     *
     * 只重建 ftsColumns() 声明的列，不动 btree(id) 索引。
     * 供全局 `recreateFtsIndexes` 在用户切换 fts_tokenizer 后调用。
     */
    async recreateFtsIndexes(): Promise<void> {
        const table = this.ensureTable();

        for (const column of this.ftsColumns()) {
            await table.createIndex(column, {
                config: createFtsConfig(this.host.lanceInst),
                replace: true,
            });

            Logger.debug(
                `[Search] 表 [${this.name}] 全文检索索引(${column})已重建。`,
            );
        }
    }

    protected async readVectorSize(table: Table): Promise<number> {
        try {
            const schema = await table.schema();
            const field = schema.fields.find((f) => f.name === "vector");
            if (!field) return PLACEHOLDER_VEC_SIZE;

            const type = field.type as unknown as { listSize?: number };
            const size = type?.listSize ?? 0;
            return size > 0 ? size : PLACEHOLDER_VEC_SIZE;
        } catch {
            return PLACEHOLDER_VEC_SIZE;
        }
    }

    protected async resolveVectorSize(): Promise<number> {
        if (this.#vecSize !== null && this.#vecSize > 0) {
            return this.#vecSize;
        }
        this.#vecSize = await this.readVectorSize(this.ensureTable());
        return this.#vecSize;
    }

    /**
     * 按当前 schema 重建表，保留表名、清空数据。
     *
     * 用于 schema 迁移（如 ToolTable 增加 server_id 列）：调用方负责在
     * 重建后**原生**写入数据（绕过 embed 流程，保留已有 vector），
     * 然后按需对齐维度。
     */
    protected async rebuildTableWithSchema(vecSize: number): Promise<void> {
        await this.drop();
        this.#vecSize = vecSize;
        this.table = await this.createTableNamed(this.name, vecSize);
    }

    ensureTable(): Table {
        if (!this.table) {
            throwPrecondition(`[Search] 表 [${this.name}] 未初始化。`);
        }
        return this.table;
    }

    /**
     * 请求后台重建（fire-and-forget）。
     *
     * 使用场景：检索路径发现「表维度 ≠ embedSize」。这是语义检索
     * 静默退化最典型的原因（首次无 embed 时建的表、appliedState 与
     * 实际 schema 漂移等），如果不主动修复，会永远降级为全文检索，
     * 且只在 debug 日志里可见。
     *
     * 特性：
     * - 用 setTimeout(..., 0) 让出当前 tick：buildQuery 调用 requestAlign
     *   后本次检索仍会 toArray 完成，不会被 close/drop 打断；
     * - #alignPending / #aligning 双重防重入：并发检索只触发一次；
     * - 只做一次 warn（不是每次检索都 warn），避免日志刷屏；
     * - 重建失败打 error 但不再自动重试，避免无限循环；下次 embed 变化
     *   或重启会再次走到 onEmbeddingReady → alignVectorSize。
     *
     * 不 await：调用方（buildQuery）本次检索继续走 FTS 返回。
     */
    requestAlign(reason: string): void {
        if (this.#aligning || this.#alignPending) return;
        if (!this.host.embedReady) return;
        if (this.host.rebuilding) return;

        this.#alignPending = true;

        Logger.warn(
            `[Search] 表 [${this.name}] 检测到向量维度不一致（${reason}），` +
            `本次检索降级为全文检索，已排队后台重建。`,
        );

        setTimeout(() => {
            void this.#runAlign(reason);
        }, 0);
    }

    async #runAlign(reason: string): Promise<void> {
        if (this.#aligning) return;

        const statusId = `align:${this.name}`;
        const status = getIndexStatusService();

        this.#aligning = (async () => {
            status.setStatus(statusId, {
                phase: "rebuilding",
                message: `正在修复表 [${this.name}] 的向量维度`,
                detail: `原因：${reason}。修复期间该表检索降级为全文检索。`,
            });

            try {
                await this.alignVectorSize();
                Logger.info(
                    `[Search] 表 [${this.name}] 后台重建完成（原因：${reason}）。`,
                );
            } catch (error) {
                Logger.error(
                    `[Search] 表 [${this.name}] 后台重建失败，检索将继续降级为全文检索。`,
                    error,
                );
            } finally {
                status.setStatus(statusId, null);
                this.#aligning = null;
                this.#alignPending = false;
            }
        })();

        await this.#aligning;
    }

    /**
     * 自愈：检查已存在表的向量维度是否与当前 embedSize 一致。
     *
     * 背景：首次启动时若未配置 embed_model，表会以 1 维占位创建；
     * 之后配置 embed_model，onEmbeddingChanged 只在「applied state 变化」
     * 时触发，且 apply 后会被记录，下次启动不再检查。如果那次重建时表
     * 为空（replaceAll([]) 的旧实现只 delete("true") 不重建 schema），
     * 表会一直停留在 1 维，后续 add 全部落零向量、buildQuery 全部降级
     * 为 FTS —— 这就是「配了 embedding 但检索像全文」的根因。
     *
     * 本方法在每次 embed 就绪时（onEmbeddingReady）调用：
     * - embed 未就绪：直接 return，不动表；
     * - 维度一致：一次 schema 读，零成本；
     * - 维度不一致：按当前 embedSize 重建（无数据则新建空表，
     *   有数据则 rebuild 全量重算向量）。
     *
     * 也由 requestAlign 在检索路径触发，作为 onEmbeddingReady 漏跑
     * 时的兜底。
     */
    async alignVectorSize(): Promise<void> {
        if (!this.host.embedReady) return;

        const current = await this.resolveVectorSize();
        if (current === this.host.embedSize) return;

        const rows = await this.queryAll();

        Logger.warn(
            `[Search] 表 [${this.name}] 维度(${current})与 embedSize(${this.host.embedSize}) 不一致，` +
            `行数=${rows.length}，开始按新维度重建。`,
        );

        if (rows.length === 0) {
            await this.rebuildTableWithSchema(this.host.embedSize);
            Logger.debug(
                `[Search] 表 [${this.name}] 已按 ${this.host.embedSize} 重建为空表。`,
            );
            return;
        }

        await this.rebuild(rows);
        Logger.debug(
            `[Search] 表 [${this.name}] 已按 ${this.host.embedSize} 重建，行数=${rows.length}。`,
        );
    }

    /**
     * 构造写入记录。
     *
     * 嵌入异常（服务不可用、网络失败、维度不一致等）不得打断入库：
     * 捕获后降级为零向量占位，FTS 索引仍会正常建立；检索侧会因
     * `embedReady` 失效或 `vecSize !== embedSize` 自动走全文检索。
     */
    protected async buildRecords(
        items: SearchRow[],
        opts: {
            fallbackVecSize?: number;
            useEmbedding?: boolean;
        } = {},
    ): Promise<Record<string, unknown>[]> {
        const texts = items.map((item) => String(item.text ?? "").trim());
        if (texts.some((text) => text.length === 0)) {
            throwPrecondition(
                `[Search] 表 [${this.name}] 写入项必须包含非空 text。`,
            );
        }

        const wantEmbedding = opts.useEmbedding !== false;
        let vectors: number[][];
        let usedFallback = false;

        if (wantEmbedding && this.host.embedReady) {
            try {
                vectors = await this.host.doEmbedding(texts, "document");
            } catch (error) {
                Logger.warn(
                    `[Search] 表 [${this.name}] 写入时 Embedding 失败，改用零向量占位，FTS 仍可用。`,
                    error,
                );
                const size =
                    opts.fallbackVecSize ?? (await this.resolveVectorSize());
                vectors = texts.map(() => new Array(size).fill(0));
                usedFallback = true;
            }
        } else {
            const size =
                opts.fallbackVecSize ?? (await this.resolveVectorSize());
            vectors = texts.map(() => new Array(size).fill(0));
            usedFallback = true;
        }

        if (usedFallback) {
            Logger.debug(
                `[Search] 表 [${this.name}] 本次写入 ${texts.length} 行使用零向量占位。`,
            );
        }

        return items.map((item, index) => ({
            ...item,
            text: texts[index],
            vector: vectors[index],
            metadata: usedFallback
                ? markZeroVector(item.metadata)
                : item.metadata,
        }));
    }

    async add(items: SearchRow[]): Promise<void> {
        if (items.length === 0) return;

        const vecSize = await this.resolveVectorSize();

        let useEmbedding = this.host.embedReady;
        if (useEmbedding && vecSize !== this.host.embedSize) {
            Logger.warn(
                `[Search] 表 [${this.name}] 向量维度(${vecSize})与当前 Embedding 维度(${this.host.embedSize}) 不一致，本次写入使用零向量占位，FTS 仍可用。`,
            );
            useEmbedding = false;
        }

        /**
         * 只有真正计算向量时才通知状态。
         *
         * 零向量占位是瞬时操作，通知反而会让状态栏闪烁；而 `doEmbedding`
         * 可能涉及网络 / 本地推理，是用户感知到"索引正在更新"的核心阶段。
         * 写完后 `scheduleOptimize` 会再发一条 `optimize:<name>` 通知，
         * 用于表达"合并小文件 / 更新 FTS 索引"这另一个阶段。
         */
        const status = getIndexStatusService();
        const statusId = `table-add:${this.name}`;
        if (useEmbedding) {
            status.setStatus(statusId, {
                phase: "rebuilding",
                message: `正在写入表 [${this.name}]（${items.length} 行）`,
                detail: "正在计算向量；期间该表的语义检索结果可能不完整。",
            });
        }

        try {
            const records = await this.buildRecords(items, {
                fallbackVecSize: vecSize,
                useEmbedding,
            });

            if (isDebugEnabled()) {
                Logger.debug(
                    `[Search] 表 [${this.name}] 追加写入 ${records.length} 行，` +
                    `vecSize=${vecSize}，requestedEmbedding=${useEmbedding}。`,
                );
            }

            await this.ensureTable().add(records);

            // 增量写入不再重建 FTS 索引：新数据落到未索引段，可被查询到，
            // 只是索引暂时 stale。`optimize()` 会在 debounce 后合并增量 + 更新索引。
            // 首次建表时 ensureIndexes 已建好索引；replaceAll 走 staging 也已建。
            this.scheduleOptimize();
        } finally {
            if (useEmbedding) {
                status.setStatus(statusId, null);
            }
        }
    }

    /**
     * 仅更新已存在行的 `metadata` 列（+ `updated_at`），**不重算向量**。
     *
     * 适用场景：
     * - `mcp_catalog` 的 `payload`（transport / auth / install / argvTemplate
     *   等）变化、但 `name` / `description`（embedding 与 FTS 输入）不变；
     * - `tool` 的 `llmName` 等辅助字段修正；
     * - `skill` / `kb_*` 的附加标签、灰度字段等。
     *
     * 语义契约（刻意保守，避免把调用方 bug 藏成数据 bug）：
     * - **要求行已存在**：任一 id 不存在则整批抛错，不会静默新建。
     *   静默 upsert 会造出零向量占位记录，污染检索结果。
     * - 不改 `text` / `name` / `description` / `vector`，因此不进
     *   `doEmbedding`、不发 `table-add:*` 状态、也不占用 `queue`。
     * - `metadata` 是"已序列化好的 JSON 字符串"，本方法**不做**
     *   `JSON.parse` / `stringify`。理由：批量路径上每条都 parse 再
     *   stringify 是纯浪费；且基类无法得知各表的 metadata 规约
     *   （有的表 metadata 可能是对象、有的可能已经预处理过）。
     *   调用方（如 `McpCatalogTable.updatePayloadOnly`）本就必须
     *   知道 metadata 结构才能构造入参，多一步 stringify 微不足道。
     * - `updated_at` 刷新为当前时间（`created_at` 不动）。
     *
     * 实现：
     * - normalize 阶段对 id 去重、trim，并校验 metadata 是 string；
     * - 预检"全部 id 存在"（只 select id 列，避免拉大字段），任一
     *   缺失即抛错，把调用方 bug 显式暴露、不落半成品；
     * - 逐条 `table.update({ where, values })`，跳过 `buildRecords`，
     *   不走 embedding / FTS 索引重建；
     * - 逐条失败打 warn 继续下一条——调用方按 id 幂等，可重试，
     *   不必维护补偿事务；返回值反映实际影响行数；
     * - 结束后 `scheduleOptimize`：LanceDB 的 update 会重写行（旧行标删、
     *   新行写入），FTS 列虽未变，但合并标记仍需 optimize 推进。
     *
     * @returns 实际更新的行数（不含失败行）。
     */
    async updateMetadataOnly(updates: MetadataUpdate[]): Promise<number> {
        if (updates.length === 0) return 0;

        // normalize + 校验：去重、trim id、确认 metadata 是 JSON 字符串。
        // 把类型检查放在这里而非 update 时，是为了"早失败"：调用方
        // 绕过 TS 传入对象时立刻抛错，而不是让 LanceDB 静默写坏数据。
        const normalized: MetadataUpdate[] = [];
        const seen = new Set<string>();
        for (const item of updates) {
            const id = String(item.id ?? "").trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);

            if (typeof item.metadata !== "string") {
                throwPrecondition(
                    `[Search] 表 [${this.name}] updateMetadataOnly: ` +
                    `id=${id} 的 metadata 必须是 JSON 字符串。`,
                );
            }

            normalized.push({ id, metadata: item.metadata });
        }
        if (normalized.length === 0) return 0;

        const table = this.ensureTable();
        const now = new Date().toISOString();

        // 先校验"全部存在"，再执行更新，避免批量场景下的部分成功。
        // 该检查只 select id 列（走 btree 索引），成本与 updates 长度
        // 线性，远小于一次 `doEmbedding`。
        const missing = await this.#findMissingIds(
            normalized.map((u) => u.id),
        );
        if (missing.length > 0) {
            const preview = missing.slice(0, 10).join(", ");
            throwPrecondition(
                `[Search] 表 [${this.name}] updateMetadataOnly: ` +
                `以下 id 不存在: ${preview}${missing.length > 10 ? " ..." : ""}。`,
            );
        }

        let affected = 0;

        // 逐条 update：同一批次内不同 id 的 metadata 必须不同，
        // SQL 无"逐值 CASE WHEN"的高效等价；且 metadata-only 更新一般
        // 行数少，逐条成本可接受。失败时打 warn 继续下一条——调用方
        // 按 id 幂等，可重试。
        for (const item of normalized) {
            const escaped = escapeSqlLiteral(item.id);
            try {
                await table.update({
                    where: `id = '${escaped}'`,
                    values: {
                        metadata: item.metadata,
                        updated_at: now,
                    },
                });
                affected++;
            } catch (error) {
                Logger.warn(
                    `[Search] 表 [${this.name}] 更新 id=${item.id} 的 metadata 失败。`,
                    error,
                );
            }
        }

        if (isDebugEnabled()) {
            Logger.debug(
                `[Search] 表 [${this.name}] updateMetadataOnly 完成: ` +
                `输入=${normalized.length}，影响=${affected}，` +
                `缺失=${missing.length}。`,
            );
        }

        if (affected > 0) {
            this.scheduleOptimize();
        }

        return affected;
    }

    /**
     * 批量查询给定 id 中哪些在表里不存在。
     *
     * 用 `WHERE id IN (...)` 走 btree 索引一次查完（分块避免 SQL 过长）；
     * 只 select `id` 列，避免拉取 vector / metadata 大字段。
     */
    async #findMissingIds(ids: string[]): Promise<string[]> {
        const missing: string[] = [];
        if (ids.length === 0) return missing;

        for (let i = 0; i < ids.length; i += METADATA_UPDATE_CHUNK_SIZE) {
            const chunk = ids.slice(i, i + METADATA_UPDATE_CHUNK_SIZE);
            const escaped = chunk
                .map((id) => `'${escapeSqlLiteral(id)}'`)
                .join(",");

            const rows = (await this.ensureTable()
                .query()
                .where(`id IN (${escaped})`)
                .select(["id"])
                .toArray()) as Array<{ id: string }>;

            const found = new Set(rows.map((r) => String(r.id)));
            for (const id of chunk) {
                if (!found.has(id)) missing.push(id);
            }
        }

        return missing;
    }

    /**
     * 排一次 debounce 后的 optimize()。
     *
     * - 连续写入会重置计时器：批量 add 一次，只 optimize 一次；
     * - timer 已 unref，不会阻止进程退出；进程退出时若仍有 pending，
     *   下次启动的首次写入或检索会继续补上；
     * - optimize 失败只 warn，不阻塞写入；
     * - 若写入是纯 delete（`scheduleOptimize` 也可能由子类单独调用），
     *   则用于让删除标记尽快合并、FTS 索引及时刷新。
     */
    protected scheduleOptimize(delayMs: number = OPTIMIZE_DELAY_MS): void {
        if (this.#optimizeUnsupported) return;

        if (this.#optimizeTimer) {
            clearTimeout(this.#optimizeTimer);
        }

        const timer = setTimeout(() => {
            this.#optimizeTimer = null;
            void this.#runOptimize();
        }, delayMs);
        timer.unref?.();
        this.#optimizeTimer = timer;
    }

    async #runOptimize(): Promise<void> {
        if (this.#optimizeUnsupported) return;
        if (this.#optimizeRunning) {
            this.#optimizeAgain = true;
            return;
        }

        this.#optimizeRunning = true;

        const statusId = `optimize:${this.name}`;
        const status = getIndexStatusService();
        status.setStatus(statusId, {
            phase: "optimizing",
            message: `正在合并表 [${this.name}] 的增量数据`,
            detail: "后台合并小文件并更新全文检索索引；检索仍可用，但可能稍慢。",
        });

        try {
            do {
                this.#optimizeAgain = false;
                const table = this.ensureTable();
                const optimizer = (
                    table as unknown as {
                        optimize?: () => Promise<unknown>;
                    }
                ).optimize;

                if (typeof optimizer !== "function") {
                    this.#optimizeUnsupported = true;
                    Logger.warn(
                        `[Search] 表 [${this.name}] 当前 LanceDB 版本不支持 optimize()，已跳过增量合并。`,
                    );
                    return;
                }

                try {
                    await optimizer.call(table);
                } catch (error) {
                    Logger.warn(
                        `[Search] 表 [${this.name}] optimize 失败，已忽略本次调度。`,
                        error,
                    );
                    break;
                }
            } while (this.#optimizeAgain);
        } finally {
            this.#optimizeRunning = false;
            status.setStatus(statusId, null);
        }
    }

    async replaceAll(items: SearchRow[]): Promise<void> {
        if (items.length === 0) {
            // 空数组同步是修复"表维度停留在占位维度"的兜底窗口。
            // 主修复在 alignVectorSize（onEmbeddingReady / requestAlign），
            // 这里保留兜底，避免 embed 就绪后 sync 空目录时表维度仍然错位。
            const needRebuild =
                this.host.embedReady &&
                (await this.resolveVectorSize()) !== this.host.embedSize;

            if (needRebuild) {
                const vecSize = this.host.embedSize;
                Logger.debug(
                    `[Search] 表 [${this.name}] 空数组 replaceAll：表维度与 embedSize 不一致，按 ${vecSize} 重建空表。`,
                );
                await this.rebuildTableWithSchema(vecSize);
                return;
            }

            Logger.debug(
                `[Search] 表 [${this.name}] 全量替换为空，清空数据。`,
            );
            await this.ensureTable().delete("true");
            return;
        }

        Logger.debug(
            `[Search] 表 [${this.name}] 全量替换开始，输入 ${items.length} 行，` +
            `embedReady=${this.host.embedReady}。`,
        );

        /**
         * 全量重建是最重的操作（staging 写入 + rename / 回退重建），
         * 状态栏必须能感知到。此处不区分 embedReady：即便走零向量占位，
         * staging 建表 + 索引 + 交换也耗时，值得展示。
         */
        const status = getIndexStatusService();
        const statusId = `table-replace:${this.name}`;
        status.setStatus(statusId, {
            phase: "rebuilding",
            message: `正在全量重建表 [${this.name}]（${items.length} 行）`,
            detail: "该表的旧索引将被新数据替换；期间该表的检索结果可能不完整。",
        });

        const stagingName = `${this.name}__rebuild_${Date.now()}_${Math.random()
            .toString(36)
            .slice(2, 8)}`;

        try {
            const vecSize = this.host.embedReady
                ? this.host.embedSize
                : await this.resolveVectorSize();

            const staging = await this.createTableNamed(stagingName, vecSize);
            const records = await this.buildRecords(items, {
                fallbackVecSize: vecSize,
                useEmbedding: this.host.embedReady,
            });
            await staging.add(records);

            Logger.debug(
                `[Search] 表 [${this.name}] staging 写入 ${records.length} 行，` +
                `vecSize=${vecSize}，embedReady=${this.host.embedReady}。`,
            );

            await this.ensureIndexes(staging);

            const swapped = await this.trySwapStaging(stagingName);
            if (swapped) {
                this.#vecSize = await this.readVectorSize(this.ensureTable());
                Logger.debug(
                    `[Search] 表 [${this.name}] 全量替换完成，行数=${records.length}，` +
                    `vecSize=${this.#vecSize}。`,
                );
                return;
            }

            await this.dropTableIfExists(stagingName);
            await this.drop();

            // 显式按 records 的维度重建表，避免 buildRecords 期间嵌入状态
            // 变化导致 init() 选错占位维度、与 records 维度错位而再次写入失败。
            this.#vecSize = vecSize;
            this.table = await this.createTableNamed(this.name, vecSize);
            await this.ensureTable().add(records);

            Logger.debug(
                `[Search] 表 [${this.name}] fallback 重建写入 ${records.length} 行，` +
                `vecSize=${vecSize}。`,
            );

            await this.ensureIndexes();
        } catch (error) {
            await this.dropTableIfExists(stagingName);
            throw error;
        } finally {
            status.setStatus(statusId, null);
        }
    }

    private async trySwapStaging(stagingName: string): Promise<boolean> {
        const state = getRenameTableState();
        if (state.unsupported) {
            return false;
        }

        const db = this.host.db as unknown as RenameableConnection;
        if (typeof db.renameTable !== "function") {
            state.unsupported = true;
            return false;
        }

        const backup = `${this.name}__old_${Date.now()}`;
        const names = await this.host.db.tableNames();
        const hadCurrent = names.includes(this.name);

        try {
            if (hadCurrent) {
                await db.renameTable(this.name, backup);
            }
            await db.renameTable(stagingName, this.name);

            this.close();
            this.table = await this.host.db.openTable(this.name);

            if (hadCurrent) {
                await this.host.db.dropTable(backup).catch(() => undefined);
            }
            return true;
        } catch (error) {
            if (isRenameTableUnsupportedError(error)) {
                state.unsupported = true;
                Logger.warn(
                    "[Search] 当前 LanceDB 不支持 renameTable，后续全量替换将直接走重建路径。",
                    error,
                );
            } else {
                Logger.warn(
                    `[Search] 表 [${this.name}] staging 交换失败，回退重建:`,
                    error,
                );
            }

            try {
                const now = await this.host.db.tableNames();
                if (
                    hadCurrent &&
                    now.includes(backup) &&
                    !now.includes(this.name)
                ) {
                    await db.renameTable(backup, this.name);
                }
            } catch {
                // ignore rollback failure
            }

            await this.dropTableIfExists(stagingName);
            if (hadCurrent) {
                await this.dropTableIfExists(backup);
            }
            return false;
        }
    }

    async rebuild(rows: T[]): Promise<void> {
        const searchable = rows.filter((row) => {
            const text = row["text"];
            return typeof text === "string" && text.trim().length > 0;
        }) as SearchRow[];

        await this.replaceAll(searchable);
    }

    async queryAll(): Promise<T[]> {
        return (await this.ensureTable().query().toArray()) as T[];
    }

    /**
 * 列出表中全部或分页后的 id。
 *
 * - 不传 options：返回全部 id。
 * - 传入 limit / offset：走 LanceDB Query 原生分页。
 * - 只 select id 列，不拉 vector / metadata，也不触发向量检索。
 *
 * LanceDB 0.41 的 Query 支持 limit() 与 offset()，
 * 普通查询默认不设 limit 时返回全部行。
 */
    async listAllIds(options: {
        limit?: number;
        offset?: number;
    } = {}): Promise<string[]> {
        let query = this.ensureTable().query().select(["id"]);

        if (typeof options.offset === "number" && options.offset > 0) {
            query = query.offset(options.offset);
        }

        if (typeof options.limit === "number" && options.limit >= 0) {
            query = query.limit(options.limit);
        }

        const rows = (await query.toArray()) as Array<{ id: string }>;
        return rows.map((row) => String(row.id));
    }

    protected async findById(id: string): Promise<T | null> {
        const trimmed = id.trim();
        if (!trimmed) return null;

        const escaped = trimmed.replace(/'/g, "''");
        const rows = (await this.ensureTable()
            .query()
            .where(`id = '${escaped}'`)
            .limit(1)
            .toArray()) as T[];

        return rows[0] ?? null;
    }

    async search(queryText: string, opts: SearchOptions = {}): Promise<T[]> {
        const limit = opts.limit ?? 10;
        const rerank = getGlobalRerankService();
        const rerankEnabled =
            !opts.disableRerank && (await rerank.isEnabled());

        const candidateLimit = rerankEnabled
            ? Math.max(limit, limit * RERANK_CANDIDATE_MULTIPLIER)
            : limit;

        if (isDebugEnabled()) {
            Logger.debug(
                `[Search] 表 [${this.name}] 检索开始: query=${JSON.stringify(
                    queryText,
                )}, limit=${limit}, rerankEnabled=${rerankEnabled}, ` +
                `rerankStatus=${rerank.status}, candidateLimit=${candidateLimit}`,
            );
        }

        const query = await this.buildQuery(queryText, {
            ...opts,
            limit: candidateLimit,
        });
        const rows = (await query.toArray()) as T[];

        if (isDebugEnabled()) {
            Logger.debug(
                `[Search] 表 [${this.name}] 检索候选完成: rows=${rows.length}`,
            );
        }

        // 未启用 Rerank：没有可靠的跨查询相关度信号。
        // 按候选数截断，不做"明显不相关"判断（_distance 不可比，不上浮）。
        if (!rerankEnabled || rows.length === 0) {
            return rows.slice(0, limit);
        }

        try {
            const documents = rows.map((row) =>
                String(row.text ?? ""),
            );

            if (documents.some((text) => text.length === 0)) {
                return rows.slice(0, limit);
            }

            // topN 取 candidateLimit 而非 limit：
            // 断崖检测需要看到足够多的候选分布，才能正确找到边界。
            const result = await rerank.rerank(queryText, documents, {
                topN: candidateLimit,
            });

            const ranked = result.ranking
                .map((item): T | null => {
                    const row = rows[item.originalIndex];
                    if (!row) return null;

                    const score = readRerankScore(item);
                    return score === undefined
                        ? row
                        : { ...row, rerankScore: score };
                })
                .filter((row): row is T => row !== null);

            if (ranked.length === 0) {
                return rows.slice(0, limit);
            }

            // Rerank 参与时：用断崖检测决定自然边界，
            // 截掉"明显不同"的低分尾部，而不是机械 slice(0, limit)。
            return truncateByScoreGap(ranked, limit);
        } catch (error) {
            Logger.warn(
                `[Search] 表 [${this.name}] Rerank 失败，本次使用未重排结果。`,
                error,
            );
            return rows.slice(0, limit);
        }
    }

    async buildQuery(
        queryText: string,
        opts: SearchOptions = {},
    ): Promise<Query | VectorQuery> {
        const {
            mode = "vector",
            limit = 10,
            ftsColumn,
            filter,
            select,
        } = opts;

        const q = (queryText ?? "").trim();
        if (!q) {
            throwPrecondition("[Search] queryText 不能为空。");
        }

        const table = this.ensureTable();

        let canUseVector = this.host.embedReady && !this.host.rebuilding;
        let vecSize: number | null = null;
        if (canUseVector) {
            vecSize = await this.resolveVectorSize();
            canUseVector = vecSize === this.host.embedSize;
        }

        const effectiveMode =
            mode !== "fts" && !canUseVector ? "fts" : mode;

        // 容错：调用方请求了向量/混合检索，但表维度与 embedSize 不一致。
        // 这是语义检索静默退化为全文检索最典型的成因（首次无 embed 时建的
        // 1 维表、appliedState 与实际 schema 漂移等）。只降级不修复会导致
        // 「一错永错」，因此这里主动排队后台重建；本次检索仍走 FTS 返回。
        //
        // 显式 mode="fts" 时不动：那是调用方主动选择全文检索，与健康度无关。
        if (mode !== "fts" && !canUseVector && this.host.embedReady) {
            this.requestAlign(
                `vecSize=${vecSize ?? "n/a"} vs embedSize=${this.host.embedSize}`,
            );
        }

        if (isDebugEnabled()) {
            Logger.debug(
                `[Search] 表 [${this.name}] 模式解析: requested=${mode}, effective=${effectiveMode}, ` +
                `embedReady=${this.host.embedReady}, rebuilding=${this.host.rebuilding}, ` +
                `vecSize=${vecSize ?? "n/a"}, ` +
                `embedSize=${this.host.embedReady ? this.host.embedSize : "n/a"}`,
            );
        }

        const ftsColumns = ftsColumn ? [ftsColumn] : this.ftsColumns();

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let query: any = table.query();

        // 注意：不要在这里用 LanceDB SQL 函数判断零向量。
        // 当前运行时不支持 array_sum，拼进 where 会导致所有向量/混合检索
        // 直接失败（Invalid function 'array_sum'）。
        // 零向量占位行相似度低，通常排在候选末尾；稳定性优先，
        // 这里只使用调用方显式传入的 filter。
        const combinedFilter = filter?.trim() ? filter : "";

        switch (effectiveMode) {
            case "fts": {
                query = query.fullTextSearch(q, { columns: ftsColumns });
                break;
            }
            case "hybrid": {
                try {
                    const [vector] = await this.host.doEmbedding([q], "query");
                    const rrfK = opts.rrfK ?? DEFAULT_RRF_K;
                    // LanceDB hybrid 链式调用：fullTextSearch + nearestTo 后
                    // 使用内置 RRFReranker 做排名融合，而非向量偏置排序。
                    const rr = await this.host.lanceInst.rerankers
                        .RRFReranker.create(rrfK);
                    query = query
                        .fullTextSearch(q, { columns: ftsColumns })
                        .nearestTo(vector)
                        .rerank(rr);
                } catch (error) {
                    Logger.warn(
                        `[Search] 表 [${this.name}] 混合检索失败，本次退化为全文检索。`,
                        error,
                    );
                    query = query.fullTextSearch(q, { columns: ftsColumns });
                }
                break;
            }
            case "vector":
            default: {
                try {
                    const [vector] = await this.host.doEmbedding([q], "query");
                    query = query.nearestTo(vector);
                } catch (error) {
                    Logger.warn(
                        `[Search] 表 [${this.name}] 向量检索失败，本次退化为全文检索。`,
                        error,
                    );
                    query = query.fullTextSearch(q, { columns: ftsColumns });
                }
                break;
            }
        }

        if (combinedFilter) query = query.where(combinedFilter);
        if (select?.length) query = query.select(select);

        return query.limit(limit) as Query | VectorQuery;
    }

    private async dropTableIfExists(name: string): Promise<void> {
        try {
            await this.host.db.dropTable(name);
        } catch {
            // ignore
        }
    }

    async drop(): Promise<void> {
        this.close();
        try {
            await this.host.db.dropTable(this.name);
        } catch (error) {
            Logger.warn(
                `[Search] 删除表 [${this.name}] 失败或表不存在:`,
                error,
            );
        }
    }
}

// ------------------------------------------------------------
// Rerank 分数与断崖截断
// ------------------------------------------------------------

function readRerankScore(value: unknown): number | undefined {
    if (!value || typeof value !== "object") return undefined;

    const record = value as Record<string, unknown>;
    for (const key of [
        "score",
        "rerankScore",
        "relevanceScore",
        "relevance_score",
    ]) {
        const raw = record[key];
        if (typeof raw === "number" && Number.isFinite(raw)) {
            return raw;
        }
    }

    return undefined;
}

/**
 * 断崖检测：按 rerankScore 降序，找到第一个"相邻落差显著大于整体落差"的位置，
 * 在该处截断。不依赖跨查询不可比的绝对阈值。
 *
 * - 仅在 Rerank 参与时调用（所有行都有 rerankScore）；
 * - n <= 3 不做统计，直接按 limit 切片；
 * - 若任一缺失 rerankScore，说明上游非预期，回退到按 limit 切片；
 * - 至少保留 GAP_MIN_TOP_K 条，避免断崖过早导致空结果；
 * - 最多 maxTopK = min(limit, n) 条，不突破调用方上限。
 */
function truncateByScoreGap<T extends Record<string, unknown>>(
    rows: T[],
    limit: number,
): T[] {
    const fallback = rows.slice(0, limit);
    if (rows.length <= 3) return fallback;

    const indexed: Array<{ row: T; score: number }> = [];
    for (const row of rows) {
        const s = row["rerankScore"];
        if (typeof s !== "number" || !Number.isFinite(s)) {
            return fallback;
        }
        indexed.push({ row, score: s });
    }
    if (indexed.length <= 3) return fallback;

    indexed.sort((a, b) => b.score - a.score);

    const minTopK = Math.min(GAP_MIN_TOP_K, indexed.length);
    const maxTopK = Math.min(limit, indexed.length);

    if (maxTopK <= minTopK) {
        return indexed.slice(0, maxTopK).map((x) => x.row);
    }

    const gaps: number[] = [];
    for (let i = 0; i < indexed.length - 1; i++) {
        gaps.push(indexed[i].score - indexed[i + 1].score);
    }
    const meanGap =
        gaps.reduce((s, g) => s + g, 0) / gaps.length;

    let cut = maxTopK;
    // 从 minTopK-1 开始，到 maxTopK-1 前停止：
    // 边界至少要有 minTopK 条在前，最多切到 maxTopK。
    for (let i = minTopK - 1; i < maxTopK - 1; i++) {
        const gap = gaps[i];
        const cur = Math.abs(indexed[i].score) || 1;
        const relative = gap / cur;
        if (gap > GAP_ABS_MULTIPLIER * meanGap && relative > GAP_REL_RATIO) {
            cut = i + 1;
            break;
        }
    }

    return indexed.slice(0, cut).map((x) => x.row);
}

function markZeroVector(metadata: unknown): string {
    if (typeof metadata === "string" && metadata) {
        try {
            const parsed = JSON.parse(metadata) as Record<string, unknown>;
            parsed[ZERO_VECTOR_META_KEY] = true;
            return JSON.stringify(parsed);
        } catch {
            // 非 JSON 字符串：保留原值，不强行改写
            return metadata;
        }
    }
    return JSON.stringify({ [ZERO_VECTOR_META_KEY]: true });
}

function isRenameTableUnsupportedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /rename_table.*not supported|renameTable.*not supported/i.test(
        message,
    );
}

/**
 * SQL 单引号字符串字面量转义。
 *
 * 单引号在 SQL 字面量中必须双写。`ToolTable` / `McpCatalogTable` 各自
 * 有同名私有函数，语义与此完全一致；此处为基类 `#findMissingIds` /
 * `updateMetadataOnly` 提供模块内版本，不侵入子类既有实现。
 */
function escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
}