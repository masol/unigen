// packages/main/src/libs/searchsrv/tables/tool-table.ts
import type { Table } from "@lancedb/lancedb";
import type { Schema } from "apache-arrow";
import Logger from "electron-log/main.js";
import { withIndexActivity } from "../index-status.js";
import {
    getToolSchema,
    TOOL_NO_SERVER_ID,
    TOOL_SERVER_ID_FIELD,
    TOOL_TABLE,
} from "../schema.js";
import type { SearchDbBase } from "../search-db-base.js";
import { SearchTableBase } from "../search-table-base.js";
import type { SearchOptions, SearchRow } from "../types.js";

export interface ToolInput {
    id: string;
    name: string;
    description: string;
    text?: string;
    metadata?: Record<string, unknown>;
}

export interface ToolRow extends Record<string, unknown> {
    id: string;
    name: string;
    description: string;
    text: string;
    /**
     * 所属 MCP server id；非 MCP 工具（builtin 等）为空字符串
     * `TOOL_NO_SERVER_ID`。
     *
     * 该列由 ToolTable 在写入时从 `metadata.serverId` 派生，用途是让
     * `WHERE server_id = ?` 走 btree 索引；语义与 metadata 中一致。
     */
    server_id?: string;
    vector?: number[];
    metadata?: string;
    /** 启用 Rerank 时的精排分数；未启用时不出现。 */
    rerankScore?: number;
    created_at?: string;
    updated_at?: string;
}

/**
 * 过滤条件：
 *
 * - `serverId`：走 `server_id` 列 + btree 索引，命中该 MCP server 的工具。
 *   空串表示"非 MCP 工具"，但调用方应通过 `source` 过滤 builtin，
 *   避免和"调用方传空串表示无过滤"混淆。
 * - `source`：从 metadata JSON 解析，仍走内存二次过滤；
 *   区分 builtin / mcp 等来源。
 */
export interface ToolScope {
    source?: string;
    serverId?: string;
}

/** 列表类查询的公共分页参数。 */
export interface ToolListOptions {
    /**
     * 最多返回多少行。
     * - 缺省：不限制，返回全部匹配行；
     * - `<= 0` 或非有限数：返回空数组（与 listTools 的 limit 语义一致）。
     */
    limit?: number;
    /** 过滤之后跳过的行数，默认 0；负数按 0 处理。 */
    offset?: number;
}

/** 单条 SQL 中 IN 的最大 id 数量；过大容易触达解析限制。 */
const DELETE_CHUNK_SIZE = 100;

/**
 * 列表类接口统一读取的列。
 *
 * 不读 vector，避免大字段无谓 IO；metadata 保持 JSON 字符串原样返回，
 * 需要结构化字段时调用方使用 parseToolMetadata。
 * server_id 有意纳入：schema 迁移后该列有值，调用方可能直接使用。
 */
const LIST_COLUMNS = [
    "id",
    "name",
    "description",
    "text",
    "metadata",
    TOOL_SERVER_ID_FIELD,
    "created_at",
    "updated_at",
] as const;

/**
 * 解析 tool 的 metadata 字段。
 *
 * - 非字符串 / 空串 / 非法 JSON / JSON 非对象：返回空对象，绝不抛错；
 * - 已是对象（LanceDB 某些读取路径可能直接返回结构体）：原样返回。
 *
 * 导出供上层（tooldb / 业务侧）复用，避免各处重复实现一套易错解析。
 */
export function parseToolMetadata(raw: unknown): Record<string, unknown> {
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

/**
 * 从 metadata 中提取 MCP server id。
 *
 * 非 MCP 工具（builtin / 其它）返回 `TOOL_NO_SERVER_ID`（空串）。
 * 该值会写入 `server_id` 列并用于索引查询；空串表示"不属于任何 MCP server"，
 * 不与任何真实 serverId 冲突（serverId 必须非空）。
 */
export function extractServerId(metadata: unknown): string {
    const serverId = parseToolMetadata(metadata).serverId;
    if (typeof serverId !== "string") return TOOL_NO_SERVER_ID;
    return serverId.trim();
}

/**
 * 把 `table.query().toArray()` 读出的向量值规整成 `number[]`。
 *
 * 背景（v0.41 真实验证过）：
 * - `@lancedb/lancedb` v0.41 的 `query().toArray()` 对
 *   `FixedSizeList<Float32>` 字段返回 `Float32Array`（Arrow 内部表示），
 *   而非 JS `number[]`；
 * - `table.add()` 的类型校验 `assertSupportedValue` 只接受 `number[]`，
 *   `Float32Array` 会触发 `Unsupported object value for field vector`；
 * - 之前用 `as number[]` 断言绕过类型检查，运行时必崩（首次迁移已复现）。
 *
 * 返回值：
 * - 长度必须严格等于 `expectedSize`，否则视为不可复用（防止维度漂移）；
 * - 任一元素非有限数 → 返回 null（跳过该行，避免污染检索结果）；
 * - 结构无法识别（既非 typed array 也非 array）→ 返回 null。
 */
function toNumberVector(
    raw: unknown,
    expectedSize: number,
): number[] | null {
    let arr: number[];

    if (raw instanceof Float32Array || raw instanceof Float64Array) {
        arr = Array.from(raw);
    } else if (Array.isArray(raw)) {
        arr = raw.map((v) => Number(v));
    } else {
        return null;
    }

    if (arr.length !== expectedSize) return null;
    return arr.every((v) => Number.isFinite(v)) ? arr : null;
}

/** undefined 表示"不限制"；非法或非正数表示"返回空"。 */
function normalizeLimit(limit: number | undefined): number | undefined {
    if (limit === undefined) return undefined;
    if (!Number.isFinite(limit) || limit <= 0) return 0;
    return Math.trunc(limit);
}

function normalizeOffset(offset: number | undefined): number {
    if (offset === undefined || !Number.isFinite(offset) || offset <= 0) {
        return 0;
    }
    return Math.trunc(offset);
}

function escapeSqlLiteral(value: string): string {
    return value.replace(/'/g, "''");
}

/**
 * electron-log 级别的 debug 门控。
 *
 * 与 `search-table-base.ts` 的 `isDebugEnabled` 保持语义一致：
 * `"debug" | "silly"` 视为已开启。读 `Logger.level` 是同步属性访问，
 * 开销可忽略；参数中的高成本表达式必须在此门控之后构造。
 */
function isDebugLog(): boolean {
    const level = String(
        (Logger as unknown as { level?: unknown }).level ?? "",
    ).toLowerCase();
    return level === "debug" || level === "silly";
}

function toRecords(items: ToolInput[]): SearchRow[] {
    const now = new Date().toISOString();
    return items.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        // text 是 schema 必填字段，仅作占位；FTS 不索引它
        text: [item.name, item.description]
            .filter((part) => part.trim().length > 0)
            .join("\n"),
        metadata: JSON.stringify(item.metadata ?? {}),
        [TOOL_SERVER_ID_FIELD]: extractServerId(item.metadata),
        created_at: now,
        updated_at: now,
    }));
}

export class ToolTable extends SearchTableBase<ToolRow> {
    constructor(host: SearchDbBase, name = TOOL_TABLE) {
        super(host, name);
    }

    protected schema(vecSize: number): Schema {
        return getToolSchema(vecSize);
    }

    protected ftsColumns(): string[] {
        // tool 没有正文，只检索 name 和 description
        return ["name", "description"];
    }

    /**
     * 覆写 init：在基类"打开 / 建表"之后执行 server_id 列迁移。
     *
     * 迁移本身幂等：已存在该列时只做一次 schema 检查；不存在时按新 schema
     * 重建表并回填（详见 `#migrateServerIdColumn`）。
     */
    async init(): Promise<void> {
        await super.init();
        await this.#migrateServerIdColumn();
    }

    /**
     * 覆写 ensureIndexes：在基类建 id + FTS 索引后，为 server_id 建 btree。
     *
     * 该覆写保证：
     * - 新表首次创建（createTableNamed）时索引就绪；
     * - replaceAll 走 staging table 时索引就绪；
     * - schema 迁移重建表后索引就绪；
     * - 不需要在 add() 里额外建索引（避免每写必重建）。
     */
    protected async ensureIndexes(table?: Table): Promise<void> {
        await super.ensureIndexes(table);

        const target = table ?? this.ensureTable();
        if (!(await this.#hasServerIdColumn(target))) return;

        try {
            await target.createIndex(TOOL_SERVER_ID_FIELD, {
                config: this.host.lanceInst.Index.btree(),
                replace: true,
            });
        } catch (error) {
            Logger.warn(
                `[Search] 表 [${this.name}] 创建 ${TOOL_SERVER_ID_FIELD} 索引失败:`,
                error,
            );
        }
    }

    async #hasServerIdColumn(table: Table): Promise<boolean> {
        const schema = await table.schema();
        return schema.fields.some((f) => f.name === TOOL_SERVER_ID_FIELD);
    }

    /**
     * 旧表（schema 不含 server_id）的一次性迁移。
     *
     * 策略：drop + createTableNamed + 尝试原生回填（保留旧 vector）。
     *
     * 硬性约束（已用 v0.41 实测确认过）：
     * - `table.query().toArray()` 的 vector 是 `Float32Array`，
     *   **不能**直接喂 `table.add()`，必须先转 `number[]`（见 toNumberVector）；
     * - 本方法**永不向上抛异常**：单表迁移失败不能拖垮整个 Search DB
     *   （否则 onEmbeddingReady 中断，KbRegistry / SkillTable 都不会初始化，
     *   上层 syncSystemKC 会报"知识库注册表未就绪"连锁失败）。
     *
     * 数据可重建依据：
     * - 工具表是 `ToolMeta` 的检索派生数据，真源是 tooldb 的持久化 + MCP 配置；
     * - 每次启动 `syncToolsToSearchDB` / `bootMcpTools` 都会 upsert；
     * - 因此"保留旧行"是**可选的成本优化**，不是正确性依赖。
     *
     * 兜底决策：
     * - 所有行 vector 均可安全复用 → 原生 add 保留旧向量（零重算成本）；
     * - 任意行 vector 不可识别 → 不做"零向量占位"（会永久污染语义检索，
     *   且 alignVectorSize 在 vecSize 未变时不会重算，坑会留很久），
     *   直接让表保持为空，由上层 sync 重建；
     * - 迁移路径本身异常（查询 / drop / create / add 任意一步）→ 同样只 warn，
     *   表可能为空，上层 sync 会恢复。
     *
     * 状态通知：迁移期间发 `tool-migrate-server-id` 活动；完成后调用
     * `scheduleOptimize`，让新写入数据进入 FTS 索引（LanceDB 原生 add
     * 不会自动更新索引）。
     */
    async #migrateServerIdColumn(): Promise<void> {
        const table = this.ensureTable();
        if (await this.#hasServerIdColumn(table)) return;

        Logger.warn(
            `[Search] 表 [${this.name}] 缺少 ${TOOL_SERVER_ID_FIELD} 列（旧版本 schema），开始迁移。`,
        );

        await withIndexActivity(
            "tool-migrate-server-id",
            {
                phase: "rebuilding",
                message: "正在迁移 Tool 表 schema（添加 server_id 列）",
                detail:
                    "迁移期间 Tool 检索可能短暂不可用；完成后工具索引会重建，" +
                    "MCP / 内置工具的检索结果会在短暂窗口后恢复。",
            },
            async () => {
                try {
                    const vecSize = await this.readVectorSize(table);
                    const rows = (await table.query().toArray()) as ToolRow[];

                    await this.rebuildTableWithSchema(vecSize);

                    if (rows.length === 0) {
                        Logger.info(
                            `[Search] 表 [${this.name}] 迁移完成（空表），已按新 schema + 索引就绪。`,
                        );
                        return;
                    }

                    const now = new Date().toISOString();
                    const patched: Record<string, unknown>[] = [];

                    for (const row of rows) {
                        const vector = toNumberVector(row.vector, vecSize);
                        if (!vector) {
                            // 任意一行不可复用即整批放弃：混入"部分可复用 + 部分重算"
                            // 会让后续排障难以判断哪些是原始数据。
                            Logger.warn(
                                `[Search] 表 [${this.name}] 存在无法复用的向量（id=${String(row.id)}），` +
                                `放弃保留旧向量，改由上层 sync 重建。`,
                            );
                            return;
                        }

                        patched.push({
                            id: String(row.id),
                            name: String(row.name ?? ""),
                            description: String(row.description ?? ""),
                            text: String(row.text ?? ""),
                            metadata: String(row.metadata ?? "{}"),
                            vector,
                            created_at: String(row.created_at ?? now),
                            updated_at: String(row.updated_at ?? now),
                            [TOOL_SERVER_ID_FIELD]: extractServerId(row.metadata),
                        });
                    }

                    // 原生 table.add：绕过 embed 流程，保留已有 vector，零重算成本。
                    await this.ensureTable().add(patched);

                    // 原生 add 不经过基类 add，因此没有 scheduleOptimize；
                    // 手动补一次，让新写入数据进入 FTS 索引。
                    this.scheduleOptimize();

                    Logger.info(
                        `[Search] 表 [${this.name}] server_id 列迁移完成，回填 ${patched.length} 行（保留原向量）。`,
                    );
                } catch (error) {
                    // 关键：不向上抛。迁移失败不能阻断 Search DB 初始化。
                    // 表可能为空，由 syncToolsToSearchDB / bootMcpTools 重建；
                    // 若为空但上游没 sync，症状是"工具检索无结果"，可通过日志定位。
                    Logger.error(
                        `[Search] 表 [${this.name}] server_id 迁移失败，表保持为新 schema（可能为空），将依赖上层 sync 重建。`,
                        error,
                    );
                }
            },
        );
    }

    /**
     * 全量替换（旧接口，保留兼容）。
     *
     * 注意：这是 replaceAll 语义，会删除未提供的行。
     * 需要按来源 / 服务器增量更新时，请使用 upsertTools / deleteTools / listToolIds。
     *
     * 状态通知由 `replaceAll`（基类）负责，不需要在这里额外埋点。
     */
    async syncTools(items: ToolInput[]): Promise<void> {
        await this.replaceAll(toRecords(items));
    }

    /**
     * 按 id 增量写入：存在则替换，不存在则新增。
     * 不影响未在 items 中出现的行（其他工具保持原样）。
     *
     * 实现为 delete(ids) + add(records)：
     *   - 非原子，但在工具表这类小表上足够；
     *   - 失败时上层可重试，同步逻辑幂等。
     *
     * 状态通知由 `add`（基类）负责；这是 MCP 工具加载 / 变更的主要路径。
     */
    async upsertTools(items: ToolInput[]): Promise<void> {
        if (items.length === 0) return;

        const ids = items.map((item) => item.id);
        await this.deleteTools(ids);
        await this.add(toRecords(items));
    }

    /**
     * 按 id 批量删除。不存在的 id 静默忽略。
     * 分批执行，避免单条 SQL 过长；IN 语法失败时退化为逐条删除。
     *
     * 删除完成后调度一次 optimize：LanceDB 的 delete 写入删除标记，
     * FTS 索引不会立即更新；optimize 会合并删除标记并刷新索引。
     * 该调度与 add / upsert 的调度共享 debounce 计时器，不会重复触发。
     */
    async deleteTools(ids: string[]): Promise<void> {
        if (ids.length === 0) return;

        const unique = [
            ...new Set(ids.filter((id) => id.trim().length > 0)),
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
     * 按 scope 列出工具 id。
     *
     * - `serverId` 走 SQL 下推（server_id 有 btree 索引），
     *   相比原实现的全表扫描显著更快；
     * - `source` 仍从 metadata 解析，在 SQL 结果上做内存二次过滤；
     * - 都不传时返回全部 id；
     * - 用于增量同步前 diff，避免 replaceAll 误删其他 scope 的行。
     */
    async listToolIds(scope: ToolScope = {}): Promise<string[]> {
        const serverId = scope.serverId?.trim();
        const source = scope.source?.trim();
        const hasFilter = Boolean(serverId || source);

        let query = this.ensureTable()
            .query()
            .select(["id", TOOL_SERVER_ID_FIELD, "metadata"]);

        if (serverId) {
            query = query.where(
                `${TOOL_SERVER_ID_FIELD} = '${escapeSqlLiteral(serverId)}'`,
            );
        }

        const rows = (await query.toArray()) as Array<{
            id: string;
            server_id?: string;
            metadata?: string;
        }>;

        if (!hasFilter) {
            return rows.map((r) => String(r.id));
        }

        if (!source) {
            return rows.map((r) => String(r.id));
        }

        return rows
            .filter((r) => {
                const metadata = parseToolMetadata(r.metadata);
                return metadata.source === source;
            })
            .map((r) => String(r.id));
    }

    /**
     * 按全局 id 获取工具行。
     *
     * GlobalToolDB.getToolMeta 在检索命中后需要按 id 回表解析工具元数据；
     * MCP 工具不在内存 registry 中，必须通过这里从 LanceDB 取回持久化行。
     */
    async getById(id: string): Promise<ToolRow | null> {
        return this.findById(id);
    }

    /**
     * 按“可引用标识”查找工具行：全局 id、原始 name、metadata.llmName。
     *
     * 额外支持 `mcp:<name>` 这种仅按 MCP 工具函数名引用的简写。
     * 本方法只返回所有候选，不替调用方猜测重名结果；是否唯一、是否可用
     * 由 GlobalToolDB.getToolMeta 判定。重名时必须使用全局 id 或唯一 llmName。
     *
     * 无法用 SQL 下推（llmName 在 metadata JSON 里），保留全表扫描；
     * 读取通过 `#selectListRows` 统一收敛。
     */
    async findByIdentity(idOrName: string): Promise<ToolRow[]> {
        const raw = idOrName.trim();
        if (!raw) return [];

        const alias =
            raw.startsWith("mcp:") && !raw.startsWith("mcp::")
                ? raw.slice(4).trim()
                : "";

        const rows = await this.#selectListRows();

        const out: ToolRow[] = [];
        for (const row of rows) {
            const metadata = parseToolMetadata(row.metadata);
            const matches =
                String(row.id) === raw ||
                String(row.name) === raw ||
                String(metadata.llmName ?? "") === raw ||
                (!!alias &&
                    metadata.source === "mcp" &&
                    String(row.name) === alias);

            if (matches) out.push(row);
        }
        return out;
    }

    /**
     * 列出全部工具行，支持分页；不依赖 query（无 FTS / 向量）。
     *
     * - 只 select 必要字段，不读 vector，避免大字段无谓 IO；
     * - 先按 offset+limit 从表中取行，再在内存中切掉 offset
     *   （LanceDB Query 无 offset 原语），因此单页成本随 offset 线性增长；
     * - limit 必 > 0，否则返回空数组；
     * - 返回行不会带 rerankScore（未经过 rerank 阶段）；
     * - 不做 source / serverId 过滤：需要按来源取全量时用 listToolsByScope。
     *
     * 这是 `GlobalToolDB.searchTools("")` 的底层原语，也供其它需要
     * 枚举全部工具的场景直接使用。
     */
    async listTools(
        opts: { limit?: number; offset?: number } = {},
    ): Promise<ToolRow[]> {
        const limit = opts.limit ?? 100;
        const offset = opts.offset ?? 0;
        if (limit <= 0) return [];
        if (offset < 0) return [];

        const rows = (await this.ensureTable()
            .query()
            .select([...LIST_COLUMNS])
            .limit(offset + limit)
            .toArray()) as ToolRow[];

        return rows.slice(offset);
    }

    /**
     * 按 metadata / server_id scope 列出**完整**工具行。
     *
     * 过滤策略：
     * - `serverId`：SQL 下推走 btree 索引（server_id 列）；
     * - `source`：在 SQL 结果上做内存过滤（source 仍在 metadata JSON 里，
     *   没有独立列）。
     *
     * 分页语义：**先过滤再分页**（与"先分页再过滤"语义不同，后者会漏行）。
     *
     * @param scope 过滤条件；两者都不传等价于"全部工具"。
     * @param opts  limit 缺省不限制；offset 在过滤之后生效。
     */
    async listToolsByScope(
        scope: ToolScope = {},
        opts: ToolListOptions = {},
    ): Promise<ToolRow[]> {
        const limit = normalizeLimit(opts.limit);
        if (limit === 0) return [];

        const offset = normalizeOffset(opts.offset);
        const serverId = scope.serverId?.trim();
        const source = scope.source?.trim();

        let query = this.ensureTable()
            .query()
            .select([...LIST_COLUMNS]);

        if (serverId) {
            query = query.where(
                `${TOOL_SERVER_ID_FIELD} = '${escapeSqlLiteral(serverId)}'`,
            );
        }

        let rows = (await query.toArray()) as ToolRow[];

        if (source) {
            rows = rows.filter((row) => {
                const metadata = parseToolMetadata(row.metadata);
                return metadata.source === source;
            });
        }

        const sliced = offset > 0 ? rows.slice(offset) : rows;
        const final =
            limit === undefined ? sliced : sliced.slice(0, limit);

        if (isDebugLog()) {
            Logger.debug(
                `[Search] 工具 scope 查询: serverId=${serverId || "*"}, ` +
                `source=${source || "*"}, 全表命中=${rows.length}, 返回=${final.length}。`,
            );
        }

        return final;
    }

    /**
     * 列出某个 MCP server 名下的全部工具行。
     *
     * 这是"按 MCP id 查其所有 tool"的业务入口，等价于
     * `listToolsByScope({ serverId })`，刻意保留薄封装：
     * 调用点读起来就是业务问题本身，不必关心 metadata 结构。
     *
     * 数据源说明：查询的是持久化在 LanceDB 的 ToolMeta 行，而不是
     * `McpRoute.listServerTools()`。后者只反映内存中"当前已连接"的 server，
     * 而 MCP 连接是懒加载 + idle 超时的，重启后未连接时返回空，
     * 不能用它回答"这个 MCP 有哪些 tool"。
     *
     * 只按 serverId 过滤、不强制 source === "mcp"：serverId 由 MCP 配置唯一
     * 决定，builtin 工具不会带该字段；如需严格限定来源，直接调用
     * listToolsByScope({ source: "mcp", serverId })，避免这里两套语义。
     *
     * @param serverId MCP server id（对应 McpServerConfig.id）。
     * @param opts     可选分页；缺省返回该 server 的全部工具。
     */
    async listMcpServerTools(
        serverId: string,
        opts: ToolListOptions = {},
    ): Promise<ToolRow[]> {
        const id = serverId.trim();
        if (!id) return [];

        return this.listToolsByScope({ serverId: id }, opts);
    }

    /**
     * tool 检索只依赖 name + description。
     * tool 没有正文，无需聚合；直接返回完整工具条目。
     *
     * 若上层启用 Rerank，返回行会额外携带 `rerankScore`；
     * 断崖截断已在 `SearchTableBase.search` 内完成，本方法不重复截断。
     */
    async searchTools(
        queryText: string,
        opts: SearchOptions = {},
    ): Promise<ToolRow[]> {
        return this.search(queryText, {
            mode: "hybrid",
            ...opts,
        });
    }

    /**
     * 统一收敛"读取轻量列"的私有原语。
     *
     * `findByIdentity` / `listToolsByScope` / `listToolIds` 共享同一份
     * 列集合与读取口径；未来若要新增列（如下推 `source` 到独立列），
     * 只需改 LIST_COLUMNS 一处。
     */
    async #selectListRows(
        columns: readonly string[] = LIST_COLUMNS,
    ): Promise<ToolRow[]> {
        return (await this.ensureTable()
            .query()
            .select([...columns])
            .toArray()) as ToolRow[];
    }
}