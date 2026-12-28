// packages/main/src/libs/prolog/store.ts
//
// Prolog clause 持久化（SQLite 版）。
//
// 分工：
//   - SQLite：唯一真相。clause 元信息（description/rationale/meta）完整保留；
//   - main.pl：可读快照，由 instance.flush() 从 clause 池构建，供人工排查；
//   - LanceDB：查询层（向量 + FTS），由 PrologSyncService 从 SQLite 同步。
//
// 本文件保留 PrologStore 的 async 接口（enqueue 串行化），backend 换为 PrjDB。
//
// 同步协作：
//   - 每次写入（replaceAll / upsert / delete 命中）后调 #markDirty 更新
//     kv `prolog:sync:<instanceId>` 的 sqliteRev + dirty=false；
//   - #markDirty 只动 kv，不触 LanceDB / embedding（写路径清爽）；
//   - main.pl 每次 flush 后由 instance 调 markPlSynced 记录 plRev。

import type { PrjDB } from '$libs/project/controllers/drizzle/index.js';
import type { PrologClauseRow } from '$libs/project/controllers/drizzle/prolog.js';
import { ProjectDbKeys } from '$libs/utils/db/dbkeys.js';
import { normalizeClausePart } from './clauses.js';
import type {
    PrologClause,
    PrologClauseKind,
    PrologSyncState,
} from './types.js';

/** 单条 clause 的持久化形态。`head` 已规范化（去尾点、trim）。 */
export interface PrologClauseRecord {
    head: string;
    kind: PrologClauseKind;
    body?: string;
    description?: string;
    rationale?: string;
    meta?: Record<string, unknown>;
    createdAt?: string;
    updatedAt?: string;
}

/**
 * 单个 Prolog instance 的聚合视图（load() 返回）。
 *
 * 由 SQLite 多张表拼装得到；作为面向调用方的只读快照，
 * 不对应任何磁盘文件。
 */
export interface PrologInstanceDocument {
    instanceId: string;
    meta: Record<string, unknown>;
    clauses: PrologClauseRecord[];
}

/**
 * 缺省同步状态（kv-store 中无记录时以此为初值）。
 *
 * 与 `PrologSyncService` 中的常量镜像一致；分开定义避免 store → sync 的
 * upward 依赖（sync 依赖 store 会形成环）。
 */
const DEFAULT_SYNC_STATE: PrologSyncState = {
    sqliteRev: "",
    lanceRev: null,
    plRev: null,
    dirty: false,
    lastSyncedAt: null,
};

/**
 * 生成唯一的 revision 标记。
 *
 * 时间戳（毫秒）+ 随机后缀：确保"两次相邻写入"即便在同一毫秒也不同。
 * 为什么需要：`sqliteRev` 用于"sync 结束时的并发写入检测"（比较
 * `after.sqliteRev === initial.sqliteRev`）；只用毫秒时间戳在同一 ms
 * 两次写入时会产生漏判，让第二次写入的变更永久丢失同步窗口。
 */
function makeRev(): string {
    return `${new Date().toISOString()}#${Math.random()
        .toString(36)
        .slice(2, 8)}`;
}

/** 把持久化 record 恢复成 `PrologClause`（用于运行时 / toPrologSource）。 */
export function recordToClause(record: PrologClauseRecord): PrologClause {
    return {
        head: record.head,
        kind: record.kind,
        ...(record.body !== undefined ? { body: record.body } : {}),
        ...(record.description !== undefined
            ? { description: record.description }
            : {}),
        ...(record.rationale !== undefined
            ? { rationale: record.rationale }
            : {}),
        ...(record.meta !== undefined ? { meta: record.meta } : {}),
    };
}

/**
 * 单 project-instance 的 Prolog 子句持久化。
 *
 * 并发模型：
 *  - 读路径（get/list/load）：每次直达 SQLite，无内存 cache。
 *    真相源是 SQLite，缓存会引入"内存陈旧"的风险；查询成本可接受。
 *  - 写路径（upsert/delete/replaceAll/setMeta）经 `enqueue` 串行化，
 *    避免并发 read-modify-write 丢更新（虽然 SQLite 事务本身也原子，
 *    但跨"读-改-写"两次 DB 调用仍需串行）。
 *  - 每次写路径结束时调 `#markDirty`：更新 kv `prolog:sync:<id>`，
 *    不触发任何 LanceDB / embedding 工作，写延迟不变。
 *
 * 后端：PrjDB —— 直接调用其 prolog 方法（PrjDB 已在 facade 层转发到 prolog.ts）。
 */
export class PrologStore {
    private writeChain: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly prjDB: PrjDB,
        private readonly instanceId: string,
    ) { }

    /** 拼装整份聚合视图。 */
    async load(): Promise<PrologInstanceDocument> {
        return this.#buildDocument();
    }

    /** 以 head 为唯一键的全量替换。 */
    async replaceAll(
        clauses: readonly PrologClause[],
    ): Promise<PrologInstanceDocument> {
        return this.enqueue(() => {
            this.prjDB.replacePrologClauses(this.instanceId, clauses);
            this.#markDirty();
            return this.#buildDocument();
        });
    }

    /** 增量 upsert（存在则替换，不存在则新增）。 */
    async upsert(clause: PrologClause): Promise<PrologClauseRecord> {
        const head = normalizeClausePart(clause.head);
        if (!head) {
            throw new Error('[PrologStore] clause.head 不能为空');
        }
        return this.enqueue(() => {
            const row = this.prjDB.upcertPrologClause(
                this.instanceId,
                clause,
            );
            this.#markDirty();
            return rowToRecord(row);
        });
    }

    /** 按 head 删除；返回是否命中。 */
    async delete(head: string): Promise<boolean> {
        const key = normalizeClausePart(head);
        if (!key) return false;

        return this.enqueue(() => {
            const ok = this.prjDB.rmPrologClause(this.instanceId, key);
            if (ok) {
                // 只有实际命中并删除时才 mark dirty；miss 不影响状态
                this.#markDirty();
            }
            return ok;
        });
    }

    /** 按 head 读取。 */
    async get(head: string): Promise<PrologClauseRecord | null> {
        const row = this.prjDB.getPrologClause(this.instanceId, head);
        return row ? rowToRecord(row) : null;
    }

    /** 列出全部 record。 */
    async list(): Promise<PrologClauseRecord[]> {
        return this.prjDB
            .listPrologClauses(this.instanceId)
            .map(rowToRecord);
    }

    /** 列出全部 clause（`PrologClause` 形态）。 */
    async listClauses(): Promise<PrologClause[]> {
        const rows = this.prjDB.listPrologClauses(this.instanceId);
        return rows.map(row => recordToClause(rowToRecord(row)));
    }

    /** instance 级 meta。 */
    async getMeta(): Promise<Record<string, unknown>> {
        return this.prjDB.getPrologInstanceMeta(this.instanceId);
    }

    /** 浅合并 patch 到 meta。 */
    async setMeta(
        patch: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new Error('[PrologStore] meta 必须是 JSON 对象');
        }
        return this.enqueue(() =>
            this.prjDB.setPrologInstanceMeta(this.instanceId, patch),
        );
    }

    /**
     * 标记 main.pl 已同步到当前 sqliteRev（由 instance.flush 结束后调）。
     *
     * 幂等；不经过 `enqueue`（不修改 clause 池），只更新 kv 状态。
     * 若 kv 里无 sync 记录（未建过 / 已残），以默认 state 为基底写入
     * plRev；`sqliteRev` 用当前 `Date` 兜底（保证下次 sync 时 rev 检查
     * 不会误判）。
     */
    markPlSynced(): void {
        const syncKey = ProjectDbKeys.prologSyncState(this.instanceId);
        const existing =
            this.prjDB.get<PrologSyncState>(syncKey) ?? DEFAULT_SYNC_STATE;

        // plRev 记录"main.pl 当前反映的 sqliteRev"。若 kv 中已有 sqliteRev，
        // 就用它；否则用当前时刻（新实例第一次 flush 走这条分支）。
        const currentRev = existing.sqliteRev || makeRev();

        this.prjDB.set(syncKey, {
            ...existing,
            sqliteRev: currentRev,
            plRev: currentRev,
        });
    }

    // ------------------------------------------------------------------------

    /**
     * 从 SQLite 拼装聚合视图。
     *
     * - clauses：按 createdAt 升序（与旧 JSON 版本保持相同排序语义）；
     * - meta：instance 级自由对象。
     */
    async #buildDocument(): Promise<PrologInstanceDocument> {
        const rows = this.prjDB.listPrologClauses(this.instanceId);
        const clauses: PrologClauseRecord[] = rows.map(rowToRecord);
        const meta = this.prjDB.getPrologInstanceMeta(this.instanceId);

        return {
            instanceId: this.instanceId,
            meta,
            clauses,
        };
    }

    /**
     * 写入 SQLite 后的同步标记：把 kv `prolog:sync:<id>` 的 sqliteRev
     * 刷新为当前时刻、dirty 置 true。
     *
     * 只动 kv，不触 LanceDB；真正的 LanceDB 同步由 PrologSyncService 根据
     * dirty 触发（read-through 或手动）。
     */
    #markDirty(): void {
        const syncKey = ProjectDbKeys.prologSyncState(this.instanceId);
        const existing =
            this.prjDB.get<PrologSyncState>(syncKey) ?? DEFAULT_SYNC_STATE;

        this.prjDB.set(syncKey, {
            ...existing,
            sqliteRev: makeRev(),
            dirty: true,
        });
    }

    private enqueue<R>(fn: () => R | Promise<R>): Promise<R> {
        const task = this.writeChain.then(async () => await fn());
        // 不让任何调用方失败后污染链条：链始终向前走。
        this.writeChain = task.then(
            () => undefined,
            () => undefined,
        );
        return task;
    }
}

/**
 * `PrologClauseRow`（SQLite 行）→ `PrologClauseRecord`（聚合视图条目）。
 *
 * 把 `null` 的 DB 列转成"字段缺省"语义：与 `recordToClause` 的
 * "存在才赋值"契约保持一致。
 */
function rowToRecord(row: PrologClauseRow): PrologClauseRecord {
    return {
        head: row.head,
        kind: row.kind,
        ...(row.body !== null && row.body !== undefined
            ? { body: row.body }
            : {}),
        ...(row.description !== null && row.description !== undefined
            ? { description: row.description }
            : {}),
        ...(row.rationale !== null && row.rationale !== undefined
            ? { rationale: row.rationale }
            : {}),
        ...(row.meta !== null && row.meta !== undefined
            ? { meta: { ...row.meta } }
            : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}