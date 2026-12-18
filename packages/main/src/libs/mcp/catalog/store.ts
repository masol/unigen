// packages/main/src/libs/mcp/catalog/store.ts
//
// catalog 的运行时查询与 searchsrv 同步。
//
// ── 本轮修改 ────────────────────────────────────────────────
//
//   ✨ 修复"catalog 配置文件被删除后 LanceDB 中对应条目无法自动清理"的问题：
//
//       - toDelete 候选集不再依赖 `existingById.keys()`（只有 parsePayload
//         成功的行才会进）。改用 `db.mcpCatalog.listAllIds()` —— id 列走
//         btree 索引，`select(["id"])` 无任何 metadata 解析，是 LanceDB
//         中的**权威 id 全集**；
//       - 与 fg 加载结果（`incoming`）做差集，即可做到：
//           · metadata 损坏的孤儿行能被清理；
//           · listSummaries 若因任何原因（截断 / filter / 部分返回）漏
//             掉整行，也不会导致删不干净；
//       - `syncMcpCatalogEntries`（全量重建入口）存在同一漏洞，一并修复，
//         保持两条路径行为一致。
//
//   （其它既有行为：parsePayload / metadata-only / touch 场景 / source 比较
//     逻辑、bucket 互斥与执行顺序 delete → upsert → metadataOnly，均未变。）

import {
    getGlobalSearchDB,
    withIndexActivity,
    type McpCatalogInput,
} from "$libs/searchsrv/index.js";
import Logger from "electron-log/main.js";
import { stableStringify } from "../stable.js";
import {
    loadCatalogEntriesFromDataCenter,
    loadCatalogEntriesFromDataCenterIncremental,
    stripCatalogSource,
    type CatalogEntryWithSource,
    type CatalogSourceMeta,
} from "./loader.js";
import type { CatalogEntry } from "./types.js";

export interface SyncMcpCatalogResult {
    updated: number;
    removed: number;
}

interface ParsedPayload {
    entry: CatalogEntry;
    source?: CatalogSourceMeta;
}

/**
 * 从 LanceDB 行的 metadata（JSON 字符串）解析出 `{ entry, source }`。
 *
 * - 返回的 `entry` 是**已剥掉 `_catalogSource` 的纯业务 entry**（不泄漏给 UI）；
 * - `source` 单独返回，供增量决策使用。
 */
function parsePayload(metadata: unknown): ParsedPayload | undefined {
    if (typeof metadata !== "string" || !metadata) return undefined;
    try {
        const parsed = JSON.parse(metadata) as unknown;
        if (!parsed || typeof parsed !== "object") return undefined;

        const record = parsed as Record<string, unknown>;
        const source = record["_catalogSource"] as
            | CatalogSourceMeta
            | undefined;

        // 浅拷贝后 delete —— 不改原对象，且避免 destructure 产生未使用变量。
        const rest: Record<string, unknown> = { ...record };
        delete rest["_catalogSource"];

        return {
            // 双重断言：metadata 是我们自己写的结构（loader 的 CatalogEntry
            // + 可选 _catalogSource），运行时形态可信；但 Record 的 index
            // signature 与 CatalogEntry 重叠不足，需经 unknown 中转。
            entry: rest as unknown as CatalogEntry,
            source,
        };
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

function stripCatalogSourceFromUnknown(obj: unknown): unknown {
    if (!obj || typeof obj !== "object") return obj;
    const { _catalogSource, ...rest } = obj as { _catalogSource?: unknown };
    return rest;
}

function toInput(
    entry: CatalogEntry | CatalogEntryWithSource,
): McpCatalogInput {
    return {
        id: entry.id,
        name: entry.name,
        description: entry.description ?? "",
        // payload 里可能携带 `_catalogSource`（来自 CatalogEntryWithSource）；
        // LanceDB 存的是序列化 JSON，无严格 schema，附加 meta 无害。
        payload: entry as CatalogEntry,
    };
}

/**
 * 构造 metadata-only 更新项。
 *
 * `updateMetadataOnly` 需要"已序列化好的 JSON 字符串"写进 metadata 列。
 * 我们写的正是 `CatalogEntryWithSource` 的完整 JSON（含 `_catalogSource`），
 * 与 `toInput(entry)` 走 upsert 时最终写入 metadata 的形态完全一致
 * （`McpCatalogTable.upsertEntries` 内部就是 `JSON.stringify(payload)`，
 * 而 `payload === entry` 同一引用，`_catalogSource` 会被一并序列化）。
 *
 * 好处：无论走 upsert 还是 metadata-only，下次 `parsePayload` 都能解析
 * 出相同的 `entry` + `source` 结构。
 */
function buildMetadataUpdate(entry: CatalogEntryWithSource): {
    id: string;
    metadata: string;
} {
    return {
        id: entry.id,
        metadata: JSON.stringify(entry),
    };
}

// ── 查询（保持原样） ──────────────────────────────────────────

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
    return parsePayload(row.metadata)?.entry;
}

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
        const parsed = parsePayload(row.metadata);
        if (parsed) {
            out.push(parsed.entry);
            continue;
        }
        Logger.warn(`[MCP][catalog] 无法解析 catalog 行: ${String(row.id)}`);
    }

    return out;
}

// ── 增量同步（主入口） ────────────────────────────────────────

/**
 * 扫描 data 目录并**增量**同步到 searchsrv。
 *
 * 三层优化：
 *   1. 读盘：fast-glob (stats) 拿 { mtime, size } 三元组，命中则跳过读 +
 *      parse + zod 校验；
 *   2. 向量：`name` / `description` 未变、只 payload 变了的行走
 *      `updateMetadataOnly`，**完全跳过 doEmbedding**；
 *   3. 执行顺序：delete → upsert → metadataOnly（互斥保证
 *      `updateMetadataOnly` 的"全部 id 存在"契约成立）。
 *
 * ✨ 删除判定：
 *   - 候选集来源为 `db.mcpCatalog.listAllIds()` —— id 列走 btree 索引、
 *     只 `select(["id"])`、不依赖任何 metadata 解析，得到 LanceDB 中的
 *     **权威 id 全集**；
 *   - 与 fg 加载结果（`incoming`）做差集，`toDelete = allIds - incomingIds`；
 *   - 这样能覆盖两类原本无法清理的孤儿行：
 *       · `parsePayload` 失败的行（旧逻辑 `continue` 跳过，永不进
 *         `existingById`）；
 *       · `listSummaries` 因任何原因（截断 / filter / 部分返回）漏掉整行。
 */
export async function syncMcpCatalogFromDataCenter(): Promise<SyncMcpCatalogResult> {
    const db = getGlobalSearchDB();
    if (!db.opened) {
        Logger.warn("[MCP][catalog] 检索库未就绪，跳过 catalog 同步。");
        return { updated: 0, removed: 0 };
    }

    // 1) 读 LanceDB 现有行 → 两份索引
    //    - existingById : 供 diff（需要完整的 entry + source 才能做内容比较）
    //    - knownByPath  : 供 loader 增量跳过读盘
    const existingRows = await db.mcpCatalog.listSummaries();
    const existingById = new Map<string, CatalogEntryWithSource>();
    const knownByPath = new Map<
        string,
        { mtimeMs: number; size: number; entry: CatalogEntryWithSource }
    >();

    for (const row of existingRows) {
        const parsed = parsePayload(row.metadata);
        if (!parsed) {
            Logger.warn(
                `[MCP][catalog] 无法解析 catalog 行，将在本次同步中重试: ${String(row.id)}`,
            );
            continue;
        }
        const entryWithSource: CatalogEntryWithSource = parsed.source
            ? { ...parsed.entry, _catalogSource: parsed.source }
            : { ...parsed.entry };
        existingById.set(row.id, entryWithSource);

        if (parsed.source?.path) {
            knownByPath.set(parsed.source.path, {
                mtimeMs: parsed.source.mtimeMs,
                size: parsed.source.size,
                entry: entryWithSource,
            });
        }
    }

    // ✨ 用 listAllIds 拉取 LanceDB 中**全部** id：
    //    - 不依赖 metadata 解析成功（parsePayload 失败的行不进 existingById，
    //      原逻辑会漏清理，文件删除后永久残留）；
    //    - 若 listSummaries 存在任何形式的截断 / 过滤，也能兜底；
    //    - 返回值可能重复（理论上 id 列是 unique 索引，但历史脏数据兜底），
    //      下面会去重后过滤一次。
    const allIds = await db.mcpCatalog.listAllIds();

    // 2) 增量加载（未变文件不读盘）
    const loaded = await loadCatalogEntriesFromDataCenterIncremental({
        knownByPath,
    });
    const incoming = loaded.entries;

    // 3) 三类 diff
    const incomingIds = new Set(incoming.map((e) => e.id));
    // ✨ toDelete 基于 listAllIds（权威 id 全集）而非 existingById.keys()
    //    —— 语义是"LanceDB 中存在、而当前目录扫描未加载到的 id"。
    //    文件被删除 / 内容损坏都会落入这个差集，从而被清理。
    const allIdSet = new Set(allIds);
    const toDelete: string[] = [];
    for (const id of allIdSet) {
        if (!incomingIds.has(id)) toDelete.push(id);
    }

    const toUpsert: McpCatalogInput[] = [];
    const metadataOnlyUpdates: Array<{ id: string; metadata: string }> = [];

    for (const entry of incoming) {
        const previous = existingById.get(entry.id);

        // (a) 全新 id → 必须 upsert（算 embedding / 建 FTS）
        if (!previous) {
            toUpsert.push(toInput(entry));
            continue;
        }

        // (b) 比较业务内容（剥 `_catalogSource` 后）
        const prevContent = stripCatalogSource(previous);
        const nextContent = stripCatalogSource(entry);
        const contentChanged =
            stableStringify(prevContent) !== stableStringify(nextContent);

        if (!contentChanged) {
            // 内容没变。是否需要更新 `_catalogSource` 指纹？
            // 场景：文件被 touch / rename；或升级前老行（无 source）首次 sync。
            // 两者都只写 metadata、零 embedding。
            const prevSrc = previous._catalogSource;
            const nextSrc = entry._catalogSource;

            let sourceChanged = true;
            if (prevSrc && nextSrc) {
                sourceChanged =
                    prevSrc.path !== nextSrc.path ||
                    prevSrc.mtimeMs !== nextSrc.mtimeMs ||
                    prevSrc.size !== nextSrc.size;
            }

            if (sourceChanged) {
                metadataOnlyUpdates.push(buildMetadataUpdate(entry));
            }
            continue;
        }

        // (c) 内容变了。只需看 name/description 是否变
        //     ——它们是 embedding / FTS 输入（`text` 列通常由二者拼接）。
        const nameDescUnchanged =
            previous.name === entry.name &&
            (previous.description ?? "") === (entry.description ?? "");

        if (nameDescUnchanged) {
            // payload 变了、embed 输入没变 → metadata-only（零 embedding）
            metadataOnlyUpdates.push(buildMetadataUpdate(entry));
        } else {
            // embedding / FTS 输入变了 → 必须 upsert
            toUpsert.push(toInput(entry));
        }
    }

    if (
        toDelete.length === 0 &&
        toUpsert.length === 0 &&
        metadataOnlyUpdates.length === 0
    ) {
        Logger.debug(
            `[MCP][catalog] 同步无变化（共 ${incoming.length} 条，` +
            `跳过 ${loaded.stats.filesSkipped}/${loaded.stats.filesScanned} 文件）。`,
        );
        return { updated: 0, removed: 0 };
    }

    let metadataUpdated = 0;

    await withIndexActivity(
        "mcp-catalog-sync",
        {
            phase: "rebuilding",
            message:
                `正在同步 MCP catalog（embed 更新 ${toUpsert.length}` +
                `${metadataOnlyUpdates.length > 0
                    ? `，metadata-only ${metadataOnlyUpdates.length}`
                    : ""
                }` +
                `，删除 ${toDelete.length}）`,
            detail:
                "正在更新 MCP catalog 检索表；期间 catalog 检索结果可能不完整。",
        },
        async () => {
            // 顺序执行：delete → upsert → metadataOnly。
            // 互斥保证：同一 id 只在一个 bucket；`updateMetadataOnly`
            // 的全部 id 都在表里（属于已有行，未被 delete/upsert 动到）。
            if (toDelete.length > 0) {
                await db.mcpCatalog.deleteEntries(toDelete);
            }
            if (toUpsert.length > 0) {
                await db.mcpCatalog.upsertEntries(toUpsert);
            }
            if (metadataOnlyUpdates.length > 0) {
                metadataUpdated = await db.mcpCatalog.updateMetadataOnly(
                    metadataOnlyUpdates,
                );
            }
        },
    );

    Logger.debug(
        `[MCP][catalog] 同步完成: 共 ${incoming.length}, ` +
        `embed=${toUpsert.length}, metadata-only=${metadataUpdated}, ` +
        `删除=${toDelete.length} ` +
        `（跳过 ${loaded.stats.filesSkipped}/${loaded.stats.filesScanned} 文件）。`,
    );

    return {
        updated: toUpsert.length + metadataUpdated,
        removed: toDelete.length,
    };
}

// ── 全量重建 API（保留给外部调用者） ──────────────────────────

/**
 * 以给定 entries 为准，全量 diff 后同步 `mcp_catalog` 表。
 *
 * 与增量入口的区别：
 * - **不做增量判断**，只做 diff；
 * - 比较前剥掉 `_catalogSource` 避免被 source 差异误判为"内容变化"。
 *
 * ✨ 删除判定同样基于 `listAllIds()`（权威 id 全集）：
 *   与 `syncMcpCatalogFromDataCenter` 保持同一口径——`toDelete = allIds
 *   - incomingIds`。避免此入口因 `listSummaries` 遗漏 / metadata 解析失败
 *   而在表上留下孤儿行。
 *
 * 注意：这是**全量重建**入口（不读 `_catalogSource` 做跳过读盘），
 * 保留给外部调用者（比如测试 / 显式重建场景）。日常同步请走
 * `syncMcpCatalogFromDataCenter`。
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

    // ✨ 使用 listAllIds 拿全集 id（不依赖 metadata 解析 / 摘要是否完整）
    //    —— 覆盖 metadata 损坏行 & listSummaries 可能漏掉的行。
    const allIds = await db.mcpCatalog.listAllIds();
    const allIdSet = new Set(allIds);
    const toDelete: string[] = [];
    for (const id of allIdSet) {
        if (!incomingIds.has(id)) toDelete.push(id);
    }

    const toUpsert: McpCatalogInput[] = [];
    for (const entry of entries) {
        const current = existingById.get(entry.id);
        if (!current) {
            toUpsert.push(toInput(entry));
            continue;
        }

        const previous = stripCatalogSourceFromUnknown(
            tryParseJson(current.metadata),
        );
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
            detail:
                "正在更新 MCP catalog 检索表；期间 catalog 检索结果可能不完整。",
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