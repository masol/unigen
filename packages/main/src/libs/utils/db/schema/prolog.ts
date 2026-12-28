// packages/main/src/libs/utils/db/schema/prolog.ts
//
// Prolog 真相源表 (SQLite)
//
// 原则：
//   - 只承载"真相"（clause 数据 + 元信息），不承载派生查询数据。
//   - 向量检索 / 全文检索在 LanceDB；可读快照在 main.pl；
//     三者同步状态可由 kv-store 记录（见 dbkeys.ts 的 prologSyncState）。
//   - 两表都带 meta 列（instance 级与 clause 级），便于未来扩展，不影响主键。
//
// 索引策略：
//   - prolog_clauses 复合主键 (instance_id, head)：唯一性 + 按 (instance, head) 点查。
//   - idx_prolog_clauses_instance：按 instance 全量拉取（load()）。
//   - idx_prolog_clauses_instance_predicate：按谓词名（functor）查询（"符号查询"）。

import { sql } from 'drizzle-orm';
import {
    index,
    integer,
    primaryKey,
    sqliteTable,
    text,
} from 'drizzle-orm/sqlite-core';

/**
 * Prolog 实例元数据表。
 *
 * 一个 instance 对应一个"逻辑思维空间"（同一项目下多份独立知识库）。
 * 主键是 instance_id 本身——没有 head 概念，纯 instance 级元信息。
 *
 * instance_id 不限字符集（SQLite text 本身允许任意字符）；
 * 是否接受特定符号由上层业务决定，DB 不做约束。
 */
export const prologInstances = sqliteTable(
    'prolog_instances',
    {
        instanceId: text('instance_id').primaryKey(),

        /**
         * instance 级扩展元信息（JSON 对象，自由结构）。
         * 不参与 clause 语义、不参与 query，仅作记录 / 协议扩展位。
         */
        meta: text('meta', { mode: 'json' })
            .$type<Record<string, unknown>>()
            .notNull()
            .default(sql`'{}'`),

        /** schema 演进位（当前 = 1）。非向后兼容用途。 */
        version: integer('version').notNull().default(1),

        createdAt: text('created_at')
            .notNull()
            .default(sql`CURRENT_TIMESTAMP`)
            .$defaultFn(() => new Date().toISOString()),
        updatedAt: text('updated_at')
            .notNull()
            .default(sql`CURRENT_TIMESTAMP`)
            .$defaultFn(() => new Date().toISOString())
            .$onUpdate(() => new Date().toISOString()),
    },
    (table) => [index('idx_prolog_instances_updated_at').on(table.updatedAt)],
);

/**
 * Prolog clause 表。
 *
 * 身份键 = 规范化后的 head（去首尾空白、去尾部句点）。
 * 复合主键 = (instance_id, head)。
 *
 * `predicate` 是从 head 中提取的 functor 名（如 `ancestor`），
 * 支持"按谓词查询"——查某个 functor 名下的所有 clause；
 * 对 head 本身可用 LIKE 前缀 / 包含匹配（见 drizzle/prolog.ts 提供的
 * listPrologClausesByHeadPrefix / searchPrologClausesByHeadContains）。
 *
 * `kind` 决定 body 是否合法（fact 无 body、rule 必须有 body），
 * 由应用层 `toPrologSource()` 校验，SQLite 不做 check constraint——
 * 校验失败体现在 flush 时，不阻塞真相入库（持久化即真相）。
 */
export const prologClauses = sqliteTable(
    'prolog_clauses',
    {
        instanceId: text('instance_id').notNull(),
        head: text('head').notNull(),
        /** 从 head 提取的 functor 名（如 `ancestor`），用于谓词查询 */
        predicate: text('predicate').notNull().default(''),
        kind: text('kind', { enum: ['fact', 'rule'] }).notNull(),
        body: text('body'),
        description: text('description'),
        rationale: text('rationale'),
        meta: text('meta', { mode: 'json' })
            .$type<Record<string, unknown> | null>(),

        createdAt: text('created_at')
            .notNull()
            .default(sql`CURRENT_TIMESTAMP`)
            .$defaultFn(() => new Date().toISOString()),
        updatedAt: text('updated_at')
            .notNull()
            .default(sql`CURRENT_TIMESTAMP`)
            .$defaultFn(() => new Date().toISOString())
            .$onUpdate(() => new Date().toISOString()),
    },
    (table) => [
        primaryKey({ columns: [table.instanceId, table.head] }),
        index('idx_prolog_clauses_instance').on(table.instanceId),
        index('idx_prolog_clauses_instance_predicate').on(
            table.instanceId,
            table.predicate,
        ),
        index('idx_prolog_clauses_updated').on(table.updatedAt),
    ],
);