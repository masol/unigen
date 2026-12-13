// packages/main/src/libs/searchsrv/tables/mcp-catalog-table.ts
import type { Schema } from "apache-arrow";
import Logger from "electron-log/main.js";
import { getMcpCatalogSchema, MCP_CATALOG_TABLE } from "../schema.js";
import type { SearchDbBase } from "../search-db-base.js";
import { SearchTableBase } from "../search-table-base.js";
import type { SearchOptions, SearchRow } from "../types.js";

/**
 * 写入 / upsert 一条 MCP catalog 的输入。
 *
 * - `payload` 是完整 CatalogEntry（对象），会序列化后写入 metadata 列；
 *   命中后 mcp 层通过 `JSON.parse(metadata)` 还原为 CatalogEntry。
 * - `name` / `description` 参与 embedding 与 FTS；`payload` 不参与检索。
 *
 * 这样设计的目的：
 *   - catalog 检索只需要人读的 name/description，向量成本最低；
 *   - 完整条目（transport / auth / install / argvTemplate 等）不被索引，
 *     但能随命中结果一并返回，无需再次扫盘。
 */
export interface McpCatalogInput {
    id: string;
    name: string;
    description: string;
    /** 完整 catalog entry（对象）；序列化后写入 metadata 列。 */
    payload: unknown;
}

/** catalog 检索返回行。 */
export interface McpCatalogRow extends Record<string, unknown> {
    id: string;
    name: string;
    description: string;
    /** 索引时 = name + "\n" + description；仅用于 embedding/FTS。 */
    text: string;
    /** 完整 CatalogEntry 的 JSON 字符串。 */
    metadata: string;
    vector?: number[];
    /** 启用 Rerank 时附带；未启用时不出现。 */
    rerankScore?: number;
    created_at?: string;
    updated_at?: string;
}

/** 增量同步读取的轻量行。 */
export interface McpCatalogSummary {
    id: string;
    name: string;
    description: string;
    metadata: string;
}

const DELETE_CHUNK_SIZE = 100;

const LIST_COLUMNS = [
    "id",
    "name",
    "description",
    "text",
    "metadata",
    "created_at",
    "updated_at",
] as const;

function escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
}

/**
 * MCP catalog 检索表。
 *
 * 与 KbCatalogTable / SkillTable 的设计一致：
 *   - `searchMcpCatalog` 用于“先选 MCP 服务，再决定是否加载其工具”；
 *   - `upsertEntries` / `deleteEntries` / `listSummaries` 供 mcp 层的
 *     `mcp/catalog/store.ts` 做增量同步，避免全量重算 embedding。
 */
export class McpCatalogTable extends SearchTableBase<McpCatalogRow> {
    constructor(host: SearchDbBase, name = MCP_CATALOG_TABLE) {
        super(host, name);
    }

    protected schema(vecSize: number): Schema {
        return getMcpCatalogSchema(vecSize);
    }

    protected ftsColumns(): string[] {
        return ["name", "description"];
    }

    /**
     * 按 id 增量写入：存在则替换，不存在则新增。不影响其它行。
     *
     * 实现为 delete(ids) + add(records)，非原子但在 catalog 这种小表上足够；
     * 失败时上层可重试，同步逻辑幂等。
     */
    async upsertEntries(items: McpCatalogInput[]): Promise<void> {
        if (items.length === 0) return;

        const ids = items.map((item) => item.id);
        await this.deleteEntries(ids);
        await this.add(items.map((item) => this.toRecord(item)));
    }

    /**
     * 按 id 批量删除；不存在的 id 静默忽略。
     *
     * 删除完成后调度一次 optimize：LanceDB 的 delete 写入删除标记，
     * FTS 索引不会立即更新。`upsertEntries` 的删除+add 会与后续 add
     * 共享 debounce 计时器，只 optimize 一次。
     */
    async deleteEntries(ids: string[]): Promise<void> {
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
                    `[Search] 表 [${this.name}] 批量删除失败，退化为逐条删除:`,
                    error,
                );
                for (const id of chunk) {
                    await table.delete(
                        `id = '${escapeSqlLiteral(id)}'`,
                    );
                }
            }
        }

        this.scheduleOptimize();
    }

    /**
     * 按 id 获取完整行。
     */
    async getById(id: string): Promise<McpCatalogRow | null> {
        return this.findById(id);
    }

    /**
     * 列出全部行的轻量摘要（id/name/description/metadata），用于增量 diff。
     */
    async listSummaries(): Promise<McpCatalogSummary[]> {
        return (await this.ensureTable()
            .query()
            .select(["id", "name", "description", "metadata"])
            .toArray()) as McpCatalogSummary[];
    }

    /**
     * 全量目录项，按 name/id 稳定排序；不读取 vector。
     *
     * 供 UI 展示 / `mcpRoute.listCatalog()` 使用。
     */
    async listEntries(): Promise<McpCatalogRow[]> {
        const rows = (await this.ensureTable()
            .query()
            .select([...LIST_COLUMNS])
            .toArray()) as McpCatalogRow[];

        return rows.sort(
            (a, b) =>
                a.name.localeCompare(b.name) ||
                a.id.localeCompare(b.id),
        );
    }

    /**
     * 按 name/description 检索 MCP catalog，返回候选条目。
     *
     * 命中后调用方（`search_mcp` 工具）应再通过 `getById` 取完整行，
     * 或从 `metadata` 反序列化调用 `load_mcp`。
     */
    async searchMcpCatalog(
        queryText: string,
        opts: SearchOptions = {},
    ): Promise<McpCatalogRow[]> {
        return this.search(queryText, {
            mode: "hybrid",
            ...opts,
        });
    }

    private toRecord(item: McpCatalogInput): SearchRow {
        const now = new Date().toISOString();
        const searchable = [item.name, item.description]
            .filter((part) => part.trim().length > 0)
            .join("\n");

        return {
            id: item.id,
            name: item.name,
            description: item.description,
            text: searchable,
            metadata: JSON.stringify(item.payload ?? {}),
            created_at: now,
            updated_at: now,
        };
    }
}