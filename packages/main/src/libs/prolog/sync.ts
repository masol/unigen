// packages/main/src/libs/prolog/sync.ts
//
// Prolog 同步服务：SQLite（真相源）→ LanceDB（检索层）。
//
// 触发模型：
//   - 写路径（PrologStore）在每次写入 SQLite 后 mark dirty：只更新 kv-store，
//     不触发 LanceDB / embedding，写入延迟不变；
//   - 读路径（prolog_search 工具等）在检索前调用 syncInstance：
//       · dirty=false 时 O(1) 跳过；
//       · dirty=true 时做全量 diff 同步；
//   - 手动 API：syncInstance({force:true})、syncDirtyInstances()。
//
// 并发控制：
//   - 同 instanceId 的 sync 调用通过 syncChains 串行化（避免 LanceDB
//     delete/add 竞争）；
//   - 不同 instanceId 互不阻塞；
//   - sync 期间发生的并发写入不会丢失（结束后重读 kv，检出变化则保留 dirty）。
//
// 打开策略（on demand）：
//   - 本服务不再假设"调用方已经 open 过 PrjDB / LanceDB"；
//   - 访问 PrjDB 前 → `await prjDB.ensureOpen()`；访问 LanceDB 前 →
//     `await lanceDB.ensureOpen()`。两者均幂等 O(1)，对已 open 的热路径
//     零成本。
//   - ensureOpen 仍可能失败（例如 Lance storage 故障），此时 `opened`
//     恒为 false —— 由本层继续抛错，不静默降级。

import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { LanceDB } from "$libs/project/controllers/lance/index.js";
import type { IProjectContext } from "$libs/project/type.js";
import type { PrologSyncResult } from "$libs/searchsrv/tables/prolog-table.js";
import { ProjectDbKeys } from "$libs/utils/db/dbkeys.js";
import Logger from "electron-log/main.js";
import type {
    PrologClause,
    PrologClauseKind,
    PrologSyncState,
} from "./types.js";

/** 缺省同步状态（kv 中无记录时以此作为初始值）。 */
export const DEFAULT_PROLOG_SYNC_STATE: PrologSyncState = {
    sqliteRev: "",
    lanceRev: null,
    plRev: null,
    dirty: false,
    lastSyncedAt: null,
};

/** `syncInstance` 的返回形态。 */
export type PrologSyncOutcome =
    | { skipped: true; result: null }
    | { skipped: false; result: PrologSyncResult };

/**
 * SQLite row → PrologClause 的输入结构。
 *
 * 与 drizzle/index.ts 的 `PrologClauseRow` 字段名对齐（只是字段子集）；
 * 独立声明以免上层对两份同名 `PrologClauseRow`（drizzle 侧 / searchsrv 侧）
 * 产生 TypeScript 歧义。
 */
interface ClauseSourceRow {
    head: string;
    kind: PrologClauseKind;
    body: string | null;
    description: string | null;
    rationale: string | null;
    meta: Record<string, unknown> | null;
}

function rowToClause(row: ClauseSourceRow): PrologClause {
    return {
        head: row.head,
        kind: row.kind,
        ...(row.body !== null ? { body: row.body } : {}),
        ...(row.description !== null
            ? { description: row.description }
            : {}),
        ...(row.rationale !== null ? { rationale: row.rationale } : {}),
        ...(row.meta !== null && row.meta !== undefined
            ? { meta: row.meta }
            : {}),
    };
}

/**
 * 项目级 Prolog 同步服务。
 *
 * 典型用法：
 *
 * ```ts
 * const svc = getPrologSyncService(prj);
 * await svc.syncInstance("default");          // 有 dirty 则同步，否则跳过
 * await svc.syncDirtyInstances();              // 全量扫描 dirty
 * await svc.syncInstance("default", {force:true}); // 强制全量
 * ```
 */
export class PrologSyncService {
    /**
     * 同 instanceId 的同步链。
     *
     * 作用：同一 instance 的并发 sync 串行化，避免 LanceDB delete/add 竞争。
     * 不同 instance 互不阻塞（各自独立链）。
     */
    private readonly syncChains = new Map<string, Promise<unknown>>();

    constructor(
        private readonly prjDB: PrjDB,
        private readonly lanceDB: LanceDB,
    ) { }

    /**
     * 同步单个 instance。
     *
     * 默认在 dirty=false 时**快速跳过**（不触 LanceDB 操作）；`force:true`
     * 时无条件执行 diff，适合"手动刷新"之类的显式触发场景。
     */
    syncInstance(
        instanceId: string,
        opts: { force?: boolean } = {},
    ): Promise<PrologSyncOutcome> {
        const previous = this.syncChains.get(instanceId) ?? Promise.resolve();

        const task = previous.then(() =>
            this.#syncInstanceInternal(instanceId, opts),
        );

        // 链向前推进：无论本次成功失败都允许下一轮继续（失败不污染链）。
        this.syncChains.set(
            instanceId,
            task.then(
                () => undefined,
                () => undefined,
            ),
        );

        return task;
    }

    /**
     * 扫描并同步全部 dirty instance。
     *
     * 通过 `PrjDB.listPrologInstanceIds()` 枚举 SQLite 中的所有 instance
     * （不只 dirty 的，也包括仅 metadata 变化的）；每个 instance 内部会
     * 快速跳过未 dirty 项。
     *
     * 单个 instance 的同步失败会记 log 并跳过，不影响其它 instance。
     *
     * 入口处 `ensureOpen()`：枚举 `prolog_instances` 之前必须先保证 PrjDB
     * 已打开（on demand）。`syncInstance` 内部已有 `ensureOpen`；这里加
     * 是因为 `listPrologInstanceIds()` 越过了 `syncInstance` 的入口。
     */
    async syncDirtyInstances(): Promise<
        Array<{ instanceId: string; outcome: PrologSyncOutcome }>
    > {
        await this.prjDB.ensureOpen();

        const ids = this.prjDB.listPrologInstanceIds();
        const out: Array<{
            instanceId: string;
            outcome: PrologSyncOutcome;
        }> = [];

        for (const id of ids) {
            try {
                const outcome = await this.syncInstance(id);
                out.push({ instanceId: id, outcome });
            } catch (err) {
                Logger.error(
                    `[Prolog] instance ${id} 同步失败（跳过）：`,
                    err,
                );
            }
        }

        return out;
    }

    // ------------------------------------------------------------------------

    async #syncInstanceInternal(
        instanceId: string,
        opts: { force?: boolean },
    ): Promise<PrologSyncOutcome> {
        // PrjDB 必须先打开（on demand）；否则下面读 kv `prologSyncState` 就
        // 会在 `ensureDB()` 上 precondition。ensureOpen 幂等 + O(1)。
        await this.prjDB.ensureOpen();

        const syncKey = ProjectDbKeys.prologSyncState(instanceId);
        const initial =
            this.prjDB.get<PrologSyncState>(syncKey) ??
            DEFAULT_PROLOG_SYNC_STATE;

        if (!opts.force && !initial.dirty) {
            return { skipped: true, result: null };
        }

        // LanceDB 必须先打开（on demand）。若打开失败（storage 故障等），
        // `opened` 仍为 false —— 我们不吞掉这个错误，继续 precondition 抛
        // 给上层（同步本身语义上依赖 LanceDB 可用）。
        await this.lanceDB.ensureOpen();

        if (!this.lanceDB.opened) {
            throw new Error(
                "[Prolog] LanceDB 尚未打开，无法同步 prolog 检索层；" +
                "请在 Search DB 就绪后调用。",
            );
        }

        // 记下 initial.sqliteRev：结束后重读 kv，如发现其改变则视为"同步期间
        // 有并发写入"，本轮不清 dirty（否则那次写入的变更会永久丢掉）。
        const initialSqliteRev = initial.sqliteRev;

        // 读 SQLite 真相。better-sqlite3 是同步 API，直接调用。
        const rows = this.prjDB.listPrologClauses(instanceId);
        const clauses = rows.map((row) =>
            rowToClause({
                head: row.head,
                kind: row.kind,
                body: row.body,
                description: row.description,
                rationale: row.rationale,
                meta: row.meta,
            }),
        );

        const table = this.lanceDB.search.prolog;
        const result = await table.syncInstance(instanceId, clauses);

        // ── 竞态检查 ──
        //
        // 窗口：从读 initial 到写 kv 之间，可能有新的 markDirty 把 sqliteRev 改了。
        //
        // 处理：
        //   - !after.dirty：并发 sync 已经清零 → 不去覆盖；
        //   - after.sqliteRev !== initial.sqliteRev：期间有新的 markDirty →
        //     保留 dirty 待下轮；
        //   - 否则：本轮成功，clear dirty + 记录 lanceRev。
        const after =
            this.prjDB.get<PrologSyncState>(syncKey) ??
            DEFAULT_PROLOG_SYNC_STATE;

        if (!after.dirty) {
            Logger.debug(
                `[Prolog] instance ${instanceId} 同步完成，` +
                `但 kv 已被并发 sync 清零（不覆盖）。`,
            );
        } else if (after.sqliteRev !== initialSqliteRev) {
            Logger.debug(
                `[Prolog] instance ${instanceId} 同步期间有并发写入` +
                `（sqliteRev: ${initialSqliteRev} → ${after.sqliteRev}），` +
                `保留 dirty 待下轮。`,
            );
        } else {
            this.prjDB.set(syncKey, {
                ...after,
                lanceRev: initialSqliteRev,
                dirty: false,
                lastSyncedAt: new Date().toISOString(),
            });
            Logger.info(
                `[Prolog] instance ${instanceId} 同步完成: ` +
                `upserted=${result.upserted}, ` +
                `deleted=${result.deleted}, ` +
                `unchanged=${result.unchanged}`,
            );
        }

        return { skipped: false, result };
    }
}

// ----------------------------------------------------------------------------
// Per-project singleton
// ----------------------------------------------------------------------------

const SERVICE_MAP_KEY = Symbol.for(
    "unigen.singleton.prologSyncServiceMap",
);

interface ServiceMap {
    readonly map: WeakMap<object, PrologSyncService>;
}

function getServiceMap(): ServiceMap {
    const g = globalThis as unknown as Record<
        symbol,
        ServiceMap | undefined
    >;
    return (g[SERVICE_MAP_KEY] ??= { map: new WeakMap() });
}

/**
 * 获取项目的 Prolog 同步服务（按 project context 缓存）。
 *
 * 同一 `prj` 对象多次调用返回同一实例；不同项目互不干扰。
 * 内部通过 `PrjDB.ensure(prj)` / `LanceDB.ensure(prj)` 解析依赖，
 * 与项目级 controller 的单例机制对齐。
 *
 * WeakMap 缓存：项目 context 对象被回收后 service 也随之回收（无泄漏）。
 */
export function getPrologSyncService(
    prj: IProjectContext,
): PrologSyncService {
    const state = getServiceMap();
    let service = state.map.get(prj);
    if (!service) {
        const prjDB = PrjDB.ensure(prj);
        const lanceDB = LanceDB.ensure(prj);
        service = new PrologSyncService(prjDB, lanceDB);
        state.map.set(prj, service);
    }
    return service;
}