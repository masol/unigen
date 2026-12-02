// packages/main/src/libs/tooldb/search-sync.ts
import { getGlobalSearchDB } from "$libs/searchsrv/index.js";
import { throwPrecondition } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { globalToolDB } from "./globaltooldb.js";
import { isMetaToolId } from "./tools/meta-tools/registry.js";

interface BuiltinSyncRow {
    id: string;
    name: string;
    description: string;
    metadata: {
        llmName: string;
        source: "builtin";
        serverId?: string;
    };
}

function parseRowMetadata(raw: unknown): Record<string, unknown> {
    if (typeof raw === "string" && raw) {
        try {
            const parsed = JSON.parse(raw) as unknown;
            return parsed && typeof parsed === "object"
                ? (parsed as Record<string, unknown>)
                : {};
        } catch {
            return {};
        }
    }
    return raw && typeof raw === "object"
        ? (raw as Record<string, unknown>)
        : {};
}

function readMetadataString(
    metadata: Record<string, unknown>,
    key: string,
): string | undefined {
    const value = metadata[key];
    return typeof value === "string" ? value : undefined;
}

function isSameBuiltinRow(
    // `ToolRow.metadata` 在检索表类型中是可选字段，这里必须与之兼容；
    // parseRowMetadata 已能安全处理 undefined（返回 {}）。
    existing: {
        name: unknown;
        description: unknown;
        metadata?: unknown;
    },
    row: BuiltinSyncRow,
): boolean {
    if (String(existing.name ?? "") !== row.name) return false;
    if (String(existing.description ?? "") !== row.description) return false;

    const metadata = parseRowMetadata(existing.metadata);
    if (readMetadataString(metadata, "llmName") !== row.metadata.llmName) {
        return false;
    }
    if (readMetadataString(metadata, "source") !== row.metadata.source) {
        return false;
    }
    if (readMetadataString(metadata, "serverId") !== row.metadata.serverId) {
        return false;
    }

    return true;
}

/**
 * 将当前 GlobalToolDB 中的 builtin 工具元数据**增量**同步到 searchsrv 的 tool 表。
 *
 * 增量语义：
 *   - 只影响 metadata.source === "builtin" 的行；
 *   - 现存 builtin 行按 id diff：目标里没有的删除；
 *   - 目标里存在但检索表中缺失的 upsert；
 *   - 目标里存在且已存在，但 name / description / 关键 metadata 变化的 upsert；
 *   - 未变化的行不写表，避免重复生成 embedding；
 *   - MCP 行完全不受影响。
 *
 * 调用时机：
 * - 系统每次启动、检索库打开后调用一次；
 * - builtin 工具运行期 register/unregister 后，由 GlobalToolDB 自身做单条同步；
 * - 不再依赖 `search_inited` 门控，因为工具会随版本更新新增/变更。
 *
 * 注意：
 * - 不再使用 `syncTools`（全量 replaceAll），因为它会清空未提供的 MCP 行；
 * - 使用 `listBuiltinTools()` 而不是 `searchTools("")`：首次启动时 searchsrv 为空，
 *   必须能同步枚举内存 builtin；
 * - 所有 meta 工具都不入检索表，避免搜索结果自指。
 */
export async function syncToolsToSearchDB(): Promise<void> {
    const db = getGlobalSearchDB();
    if (!db.opened) {
        throwPrecondition("[ToolDB] 检索库未打开，无法同步工具。");
    }

    const targetRows: BuiltinSyncRow[] = globalToolDB
        .listBuiltinTools()
        .filter((meta) => !isMetaToolId(meta.id))
        .map((meta) => ({
            // tool 表的 id 列存全局唯一 id（builtin::xxx）
            id: meta.id,
            name: meta.name,
            description: meta.description,
            metadata: {
                llmName: meta.llmName,
                source: "builtin" as const,
                ...(meta.serverId ? { serverId: meta.serverId } : {}),
            },
        }));

    const targetIds = new Set(targetRows.map((r) => r.id));
    const existingIds = new Set(
        await db.tool.listToolIds({ source: "builtin" }),
    );
    const toDelete = [...existingIds].filter((id) => !targetIds.has(id));

    const toUpsert: BuiltinSyncRow[] = [];
    let newCount = 0;
    let updatedCount = 0;

    for (const row of targetRows) {
        if (!existingIds.has(row.id)) {
            toUpsert.push(row);
            newCount += 1;
            continue;
        }

        const existing = await db.tool.getById(row.id);
        if (!existing || !isSameBuiltinRow(existing, row)) {
            toUpsert.push(row);
            updatedCount += 1;
        }
    }

    // 先 upsert 目标，再删陈旧——中途失败至少有最新数据可用。
    if (toUpsert.length > 0) {
        await db.tool.upsertTools(toUpsert);
    }
    if (toDelete.length > 0) {
        await db.tool.deleteTools(toDelete);
    }

    const skipped = targetRows.length - toUpsert.length;

    if (newCount === 0 && updatedCount === 0 && toDelete.length === 0) {
        Logger.debug(
            `[ToolDB] builtin 工具无变化，跳过写表` +
            `（共 ${targetRows.length} 个；MCP 行未受影响）。`,
        );
        return;
    }

    Logger.debug(
        `[ToolDB] builtin 工具增量同步完成：` +
        `新增 ${newCount}，更新 ${updatedCount}，删除 ${toDelete.length}，` +
        `跳过未变化 ${skipped}（MCP 行未受影响）。`,
    );
}