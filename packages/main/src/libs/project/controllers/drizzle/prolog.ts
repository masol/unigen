// packages/main/src/libs/project/controllers/drizzle/prolog.ts
//
// Prolog 真相源 (SQLite) 的 CRUD。
//
// 单一职责：把 PrologClause 及其 instance 级元信息读写到 SQLite。
// 同步到 LanceDB / main.pl 由 PrologSyncService / SwiplInstance 层负责，
// 本文件不感知这些派生存储。
//
// 语义要点：
//   - 主键 (instance_id, head)；head 在应用层先 normalizeClausePart 后入库。
//   - predicate 列由 extractPrologPredicate 派生。
//   - onConflictDoUpdate 是 insert 语句，不触发 drizzle $onUpdate 钩子，
//     因此显式写入 updatedAt = new Date().toISOString()；createdAt 保留原始。
//   - 所有 multi-step 写操作（特别是 replaceAll）在事务里执行。
//   - clause 的**读出顺序 = 写入顺序**（`ORDER BY rowid`）。
//     ⚠️ 不要改回 `ORDER BY createdAt, head`：`replaceAllPrologClauses` 是
//     一次 insert 多行，DB 默认 createdAt 在同批内**完全相同**，排序会退化
//     成 head 字母序。而 Prolog 的子句顺序是**语义**（影响求解顺序与
//     `!`(cut) 的行为），必须与提交顺序一致，否则"同会话内存态"与"重启/
//     重开实例后从 SQLite 加载"的子句顺序会不一致，`prolog_query` 的
//     maxSolutions 截断结果也随之漂移。
//     rowid 在非 WITHOUT ROWID 表上存在（drizzle 的 sqliteTable 生成普通
//     表），且 insert 按数组顺序分配，故 rowid 升序 == 写入顺序。

import {
    extractPrologPredicate,
    normalizeClausePart,
} from '$libs/prolog/clauses.js';
import type {
    PrologClause,
    PrologClauseKind,
} from '$libs/prolog/types.js';
import { prologClauses, prologInstances } from '$libs/utils/db/schema/index.js';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import type { DrizzleDBType } from './type.js';

/** 一条 clause 的持久化行形态（从 SQLite 读出或写入前的中间结构）。 */
export interface PrologClauseRow {
    instanceId: string;
    head: string;
    predicate: string;
    kind: PrologClauseKind;
    body: string | null;
    description: string | null;
    rationale: string | null;
    meta: Record<string, unknown> | null;
    createdAt: string;
    updatedAt: string;
}

/**
 * 确保 instance 行存在（不存在则插入一条空 meta 记录）。
 *
 * 之所以每个写入口都调用：`prolog_instances` 承载 instance 级 meta；
 * clause 写入时若 instance 行不存在，后续 setMeta / 刷新 updatedAt
 * 需要走"是否已存在"的分支。直接 upsert-empty 保证单一写入路径。
 */
function ensureInstanceRow(db: DrizzleDBType, instanceId: string): void {
    if (!instanceId || !instanceId.trim()) {
        throw new Error('[PrologDB] instanceId 不能为空');
    }
    const now = new Date().toISOString();
    db.insert(prologInstances)
        .values({ instanceId, meta: {}, updatedAt: now })
        .onConflictDoNothing()
        .run();
}

/**
 * clause 查询的稳定顺序：写入顺序（rowid 升序）。
 *
 * 见文件头注释：不能依赖 createdAt（同批 insert 全部相同），也不能用
 * head 兜底（会打乱 Prolog 子句顺序语义）。
 */
const byWriteOrder = sql`rowid`;

/* ============================================================
 *   Clauses —— 写
 * ============================================================ */

export function upsertPrologClause(
    db: DrizzleDBType,
    instanceId: string,
    clause: PrologClause,
): PrologClauseRow {
    const head = normalizeClausePart(clause.head);
    if (!head) throw new Error('[PrologDB] clause.head 不能为空');

    const predicate = extractPrologPredicate(head);
    const now = new Date().toISOString();
    ensureInstanceRow(db, instanceId);

    const meta =
        clause.meta && typeof clause.meta === 'object'
            ? { ...clause.meta }
            : null;

    db.insert(prologClauses)
        .values({
            instanceId,
            head,
            predicate,
            kind: clause.kind,
            body: clause.body ?? null,
            description: clause.description ?? null,
            rationale: clause.rationale ?? null,
            meta,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: [prologClauses.instanceId, prologClauses.head],
            set: {
                predicate,
                kind: clause.kind,
                body: clause.body ?? null,
                description: clause.description ?? null,
                rationale: clause.rationale ?? null,
                meta,
                updatedAt: now,
            },
        })
        .run();

    return getPrologClause(db, instanceId, head) as PrologClauseRow;
}

export function deletePrologClause(
    db: DrizzleDBType,
    instanceId: string,
    head: string,
): boolean {
    const key = normalizeClausePart(head);
    if (!key) return false;

    const before = db
        .select({ head: prologClauses.head })
        .from(prologClauses)
        .where(
            and(
                eq(prologClauses.instanceId, instanceId),
                eq(prologClauses.head, key),
            ),
        )
        .get();
    if (!before) return false;

    db.delete(prologClauses)
        .where(
            and(
                eq(prologClauses.instanceId, instanceId),
                eq(prologClauses.head, key),
            ),
        )
        .run();

    return true;
}

/**
 * 全量替换一个 instance 的 clause 池。
 *
 * 语义：
 *   - 该 instance 下原有 clause 全部删除，替换为 `clauses`；
 *   - 重复 head 视为错误（调用方 bug）；
 *   - 同时刷新 instance.updatedAt（供同步状态检测使用）；
 *   - **顺序**：`clauses` 的数组顺序即最终 rowid 顺序（= 读出顺序 =
 *     Prolog 子句顺序），调用方需按期望的 Prolog 顺序传入。
 *
 * 事务包裹：清空 + 写入 + instance 更新作为一个原子块。
 */
export function replaceAllPrologClauses(
    db: DrizzleDBType,
    instanceId: string,
    clauses: readonly PrologClause[],
): void {
    if (!instanceId) throw new Error('[PrologDB] instanceId 不能为空');

    const now = new Date().toISOString();
    const seen = new Set<string>();
    const rows: Array<typeof prologClauses.$inferInsert> = [];

    for (const c of clauses) {
        const head = normalizeClausePart(c.head);
        if (!head) {
            throw new Error(
                '[PrologDB] replaceAllPrologClauses: clause.head 不能为空',
            );
        }
        if (seen.has(head)) {
            throw new Error(
                `[PrologDB] replaceAllPrologClauses: 重复 head: ${head}`,
            );
        }
        seen.add(head);

        rows.push({
            instanceId,
            head,
            predicate: extractPrologPredicate(head),
            kind: c.kind,
            body: c.body ?? null,
            description: c.description ?? null,
            rationale: c.rationale ?? null,
            meta:
                c.meta && typeof c.meta === 'object'
                    ? { ...c.meta }
                    : null,
            updatedAt: now,
        });
    }

    db.transaction((tx) => {
        ensureInstanceRow(tx as DrizzleDBType, instanceId);

        tx.delete(prologClauses)
            .where(eq(prologClauses.instanceId, instanceId))
            .run();

        if (rows.length > 0) {
            tx.insert(prologClauses).values(rows).run();
        }

        tx.update(prologInstances)
            .set({ updatedAt: now })
            .where(eq(prologInstances.instanceId, instanceId))
            .run();
    });
}

/* ============================================================
 *   Clauses —— 读
 * ============================================================ */

export function getPrologClause(
    db: DrizzleDBType,
    instanceId: string,
    head: string,
): PrologClauseRow | null {
    const key = normalizeClausePart(head);
    if (!key) return null;

    const row = db
        .select()
        .from(prologClauses)
        .where(
            and(
                eq(prologClauses.instanceId, instanceId),
                eq(prologClauses.head, key),
            ),
        )
        .get();
    return row ?? null;
}

/**
 * 列出某 instance 的全部 clause，**按写入顺序**（rowid 升序）。
 *
 * 这个顺序会被 `PrologStore.load` 用作 clause 池的插入序，进而决定
 * `toPrologSource` 的拼接序 —— 即 Prolog 的子句顺序（语义相关）。
 */
export function listPrologClauses(
    db: DrizzleDBType,
    instanceId: string,
): PrologClauseRow[] {
    return db
        .select()
        .from(prologClauses)
        .where(eq(prologClauses.instanceId, instanceId))
        .orderBy(byWriteOrder)
        .all();
}

/**
 * 枚举当前项目 DB 中所有 prolog instance id。
 *
 * 数据源是 `prolog_instances`（meta 表）：只有发生过 clause upsert /
 * replaceAll 或 setMeta 的 instance 才会在此表里出现。
 *
 * ⚠️ 若某个 instance 从未有过任何写入，它不会出现在这里；对"从未
 * 创建过的 instance"，上层 sync 也不需要做（SQLite 与 LanceDB 都空）。
 *
 * 排序保证稳定（便于日志 reproducibility）：按 instanceId 字典序。
 */
export function listPrologInstanceIds(db: DrizzleDBType): string[] {
    return db
        .select({ instanceId: prologInstances.instanceId })
        .from(prologInstances)
        .orderBy(asc(prologInstances.instanceId))
        .all()
        .map((row) => row.instanceId);
}

export function listPrologClausesByPredicate(
    db: DrizzleDBType,
    instanceId: string,
    predicate: string,
): PrologClauseRow[] {
    const name = predicate.trim();
    if (!name) return [];
    return db
        .select()
        .from(prologClauses)
        .where(
            and(
                eq(prologClauses.instanceId, instanceId),
                eq(prologClauses.predicate, name),
            ),
        )
        .orderBy(byWriteOrder)
        .all();
}

/** 按 head 前缀匹配（如 `parent(` 找所有 parent 关系）。 */
export function listPrologClausesByHeadPrefix(
    db: DrizzleDBType,
    instanceId: string,
    prefix: string,
): PrologClauseRow[] {
    const p = prefix.trim();
    if (!p) return listPrologClauses(db, instanceId);
    return db
        .select()
        .from(prologClauses)
        .where(
            and(
                eq(prologClauses.instanceId, instanceId),
                like(prologClauses.head, `${p}%`),
            ),
        )
        .orderBy(byWriteOrder)
        .all();
}

/**
 * 按 head 包含片段匹配（如检索"含 alice 的 head"）。
 *
 * 注意：`LIKE '%fragment%'` 无法走索引（前面是通配符），
 * 适合少量数据或辅助检索；对于大规模数据性能受限，考虑 LanceDB 的 FTS。
 */
export function searchPrologClausesByHeadContains(
    db: DrizzleDBType,
    instanceId: string,
    fragment: string,
): PrologClauseRow[] {
    const f = fragment.trim();
    if (!f) return [];
    return db
        .select()
        .from(prologClauses)
        .where(
            and(
                eq(prologClauses.instanceId, instanceId),
                like(prologClauses.head, `%${f}%`),
            ),
        )
        .orderBy(byWriteOrder)
        .all();
}

/* ============================================================
 *   Instance Meta
 * ============================================================ */

export function getPrologInstanceMeta(
    db: DrizzleDBType,
    instanceId: string,
): Record<string, unknown> {
    const row = db
        .select({ meta: prologInstances.meta })
        .from(prologInstances)
        .where(eq(prologInstances.instanceId, instanceId))
        .get();
    return row?.meta ?? {};
}

export function setPrologInstanceMeta(
    db: DrizzleDBType,
    instanceId: string,
    patch: Record<string, unknown>,
): Record<string, unknown> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('[PrologDB] meta 必须是 JSON 对象');
    }

    ensureInstanceRow(db, instanceId);

    const current = getPrologInstanceMeta(db, instanceId);
    const nextMeta = { ...current, ...patch };
    const now = new Date().toISOString();

    db.update(prologInstances)
        .set({ meta: nextMeta, updatedAt: now })
        .where(eq(prologInstances.instanceId, instanceId))
        .run();

    return nextMeta;
}