// packages/main/src/libs/mcp/catalog/store.ts
//
// catalog 的运行时查询与 searchsrv 同步。
//
// 数据源不再是硬编码 Map，而是：
//   1. data 目录下的 JSON 文件（`<res|data>/mcp-catalog/*.json`）；
//   2. 同步到 searchsrv 的 `mcp_catalog` 表。
//
// 运行时读取直接查 LanceDB，不再持有进程内 Map：
//   - catalog 数据量增长时不会占用常驻内存；
//   - ensure / UI 查询的都是“已同步”的权威数据。
//
// searchdb 尚未 open 的极端路径（启动早期）回退到直接扫描 data 目录，
// 这时不缓存结果，保证与“权威数据”语义一致。
//
// ── 日志策略 ─────────────────────────────────────────────────
//
// 本文件的查询路径（`getCatalogEntry` / `listCatalogEntries`）在
// 生产环境里会被高频调用（每次工具检索、每次 UI 打开 catalog 页），
// 因此**刻意保持低噪音**：
//   - warm / hit 分支：不打印（正常路径，日志没价值）；
//   - fallback 分支：DEBUG 一条（说明"当前走的是 data 目录而非 LanceDB"，
//     是排查"启动时序 / 同步失败"的关键信号，且该路径本来就有一次
//     data 目录扫描的 IO，日志成本可忽略）；
//   - miss 分支：只在 `syncMcpCatalogEntries` 里 warn（那才是真正的
//     "写了但查不到"，值得告警）；
//   - 校验失败 / 平台过滤：**在 loader.ts 打**（见 loader.ts 的日志），
//     store.ts 不重复打。
//
// 具体的加载诊断（每条 entry 是否被扫到 / 校验 / 过滤）在 `loader.ts`。

import {
    getGlobalSearchDB,
    withIndexActivity,
    type McpCatalogInput,
} from "$libs/searchsrv/index.js";
import Logger from "electron-log/main.js";
import { stableStringify } from "../stable.js";
import { loadCatalogEntriesFromDataCenter } from "./loader.js";
import type { CatalogEntry } from "./types.js";

export interface SyncMcpCatalogResult {
    updated: number;
    removed: number;
}

function parsePayload(metadata: unknown): CatalogEntry | undefined {
    if (typeof metadata !== "string" || !metadata) return undefined;
    try {
        const parsed = JSON.parse(metadata) as unknown;
        return parsed && typeof parsed === "object"
            ? (parsed as CatalogEntry)
            : undefined;
    } catch {
        return undefined;
    }
}

function tryParseJson(raw: unknown): unknown {
    if (typeof raw !== "string" || !raw) return {};
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

function toInput(entry: CatalogEntry): McpCatalogInput {
    return {
        id: entry.id,
        name: entry.name,
        description: entry.description ?? "",
        payload: entry,
    };
}

/**
 * 按 id 查找 catalog entry。
 *
 * searchdb 就绪时直接查 LanceDB（权威数据）；
 * 未就绪时回退到直接扫描 data 目录，保证 `ensure` 在极端启动顺序下
 * 仍可工作。
 *
 * **日志**：
 *   - fallback 路径（searchdb 未 open）：debug 一条，说明"正在走 data 目录"；
 *   - warm 路径（LanceDB 命中）：不打印；
 *   - warm 路径 miss：不打印——这是"用户没配过这个 id"的**正常路径**，
 *     打 warn 会刷屏。若确实需要诊断"catalog JSON 存在但 ensure 报
 *     unknown"，请检查 `loader.ts` 的加载汇总日志（那里有最终 ids 列表）。
 */
export async function getCatalogEntry(
    id: string,
): Promise<CatalogEntry | undefined> {
    const trimmed = id.trim();
    if (!trimmed) return undefined;

    const db = getGlobalSearchDB();
    if (!db.opened) {
        Logger.debug(
            `[MCP][catalog] searchdb 未就绪，回退扫描 data 目录: id="${trimmed}"`,
        );
        const all = await loadCatalogEntriesFromDataCenter();
        return all.find((entry) => entry.id === trimmed);
    }

    const row = await db.mcpCatalog.getById(trimmed);
    if (!row) return undefined;
    return parsePayload(row.metadata);
}

/**
 * 全量 catalog 列表（按 name/id 稳定排序）。
 *
 * 语义与 `mcpRoute.listCatalog()` 一致；searchdb 未就绪时回退到
 * 直接扫描 data 目录。
 *
 * **日志**：与 `getCatalogEntry` 相同——只打 fallback 路径；warm 路径
 * 完全不打印（`listCatalog` 可能被 UI 打开 catalog 页时高频调用）。
 */
export async function listCatalogEntries(): Promise<CatalogEntry[]> {
    const db = getGlobalSearchDB();
    if (!db.opened) {
        Logger.debug(
            `[MCP][catalog] searchdb 未就绪，回退扫描 data 目录（list）。`,
        );
        return loadCatalogEntriesFromDataCenter();
    }

    const rows = await db.mcpCatalog.listEntries();
    const out: CatalogEntry[] = [];

    for (const row of rows) {
        const entry = parsePayload(row.metadata);
        if (entry) {
            out.push(entry);
            continue;
        }
        Logger.warn(
            `[MCP][catalog] 无法解析 catalog 行: ${String(row.id)}`,
        );
    }

    return out;
}

/**
 * 扫描 data 目录并增量同步到 searchsrv。
 *
 * 增量策略（与 skill/tool 一致）：
 *   - 新增 entry：写入；
 *   - payload 变化（stableStringify 比较）：重写（重算向量）；
 *   - 持久化中存在但本次扫描不存在：删除；
 *   - 未变化：完全跳过，不产生 embedding 调用。
 */
export async function syncMcpCatalogFromDataCenter(): Promise<SyncMcpCatalogResult> {
    const entries = await loadCatalogEntriesFromDataCenter();
    return syncMcpCatalogEntries(entries);
}

/**
 * 以给定 entries 为准，增量同步 `mcp_catalog` 表。
 *
 * 调用方负责数据来源；本函数只做 diff + 写入。
 * searchdb 未打开时记录 warn 并跳过（不抛错，启动顺序更宽容）。
 *
 * **日志**：只在有变化时打一条 summary debug；无变化时打一条
 * `Logger.debug` 表示"同步已跳过"（方便排查"启动时到底同步没"），
 * 但**不打印每一条 id**（避免大规模 catalog 时刷屏）。
 */
export async function syncMcpCatalogEntries(
    entries: readonly CatalogEntry[],
): Promise<SyncMcpCatalogResult> {
    const db = getGlobalSearchDB();
    if (!db.opened) {
        Logger.warn("[MCP][catalog] 检索库未就绪，跳过 catalog 同步。");
        return { updated: 0, removed: 0 };
    }

    const existing = await db.mcpCatalog.listSummaries();
    const existingById = new Map(existing.map((row) => [row.id, row]));
    const incomingIds = new Set(entries.map((entry) => entry.id));

    const toDelete: string[] = [];
    for (const row of existing) {
        if (!incomingIds.has(row.id)) toDelete.push(row.id);
    }

    const toUpsert: McpCatalogInput[] = [];
    for (const entry of entries) {
        const current = existingById.get(entry.id);
        if (!current) {
            toUpsert.push(toInput(entry));
            continue;
        }

        const previous = tryParseJson(current.metadata);
        if (stableStringify(previous) !== stableStringify(entry)) {
            toUpsert.push(toInput(entry));
        }
    }

    if (toDelete.length === 0 && toUpsert.length === 0) {
        Logger.debug(
            `[MCP][catalog] 同步无变化（共 ${entries.length} 条）。`,
        );
        return { updated: 0, removed: 0 };
    }

    await withIndexActivity(
        "mcp-catalog-sync",
        {
            phase: "rebuilding",
            message: `正在同步 MCP catalog（更新 ${toUpsert.length}，删除 ${toDelete.length}）`,
            detail: "正在更新 MCP catalog 检索表；期间 catalog 检索结果可能不完整。",
        },
        async () => {
            if (toDelete.length > 0) {
                await db.mcpCatalog.deleteEntries(toDelete);
            }
            if (toUpsert.length > 0) {
                await db.mcpCatalog.upsertEntries(toUpsert);
            }
        },
    );

    Logger.debug(
        `[MCP][catalog] 同步完成: 共 ${entries.length}, ` +
        `更新 ${toUpsert.length}, 删除 ${toDelete.length}。`,
    );

    return { updated: toUpsert.length, removed: toDelete.length };
}