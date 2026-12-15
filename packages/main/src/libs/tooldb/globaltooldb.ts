// packages/main/src/libs/tooldb/globaltooldb.ts
import type { McpToolDescriptor } from "$libs/mcp/index.js";
import { getGlobalSearchDB, type ToolRow } from "$libs/searchsrv/index.js";
import { throwPrecondition } from "$libs/utils/err.js";
import type { Tool } from "ai";
import Logger from "electron-log/main.js";
import { buildAiTool } from "./builder.js";
import { ensureMetaTools } from "./builtins.js";
import {
    McpToolCatalog,
    type McpServerSummary,
} from "./mcp-catalog.js";
import { builtinId, mcpId, sanitizeToolName } from "./naming.js";
import { ToolRegistry } from "./registry.js";
import { diffToolRows, isToolRowUnchanged } from "./tool-row-diff.js";
import { createInvokeToolDef } from "./tools/meta-tools/invoke.js";
import {
    invokeToolName,
    searchToolsToolName,
} from "./tools/meta-tools/names.js";
import { isMetaToolId } from "./tools/meta-tools/registry.js";
import { normalizeToJsonSchema } from "./tools/meta-tools/schema.js";
import { createSearchToolDef } from "./tools/meta-tools/search.js";
import type {
    InitOptions,
    ToolDBService,
    ToolDefinition,
    ToolMeta,
    ToolSource,
} from "./type.js";

export type { InitOptions, ToolDBService };

const searchToolMetaId = builtinId(searchToolsToolName);
const invokeToolMetaId = builtinId(invokeToolName);

/** 单次分页拉取数量；builtin 工具通常几十个，500 足够一轮读完。 */
const BUILTIN_PAGE_SIZE = 500;

interface ToolSyncRow {
    id: string;
    name: string;
    description: string;
    metadata: {
        llmName: string;
        source: "mcp";
        serverId: string;
        configFingerprint?: string;
        inputSchema?: unknown;
        outputSchema?: unknown;
    };
}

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

/**
 * ToolMeta 中与泛型无关的标量字段子集。
 *
 * 用于跨泛型边界（ToolMeta<TInput, TOutput> → 检索表同步）时避免逆变冲突：
 * ToolMeta 的 `execute` 参数位置是逆变的，`ToolMeta<TInput, TOutput>` 不能
 * 直接赋给 `ToolMeta<unknown, unknown>`。而 id / name / description / llmName /
 * serverId 都是标量，不受 TInput/TOutput 影响，用 Pick 取出后类型完全兼容。
 */
type BuiltinMetaScalars = Pick<
    ToolMeta,
    "id" | "name" | "description" | "llmName" | "serverId"
>;

async function normalizeToolSchema(
    tool: Tool,
    key: "inputSchema" | "outputSchema",
): Promise<unknown | undefined> {
    const raw = (tool as unknown as Record<string, unknown>)[key];
    if (!raw) return undefined;
    return (await normalizeToJsonSchema(raw)) ?? undefined;
}

function builtinMetaToRow(meta: BuiltinMetaScalars): BuiltinSyncRow {
    return {
        id: meta.id,
        name: meta.name,
        description: meta.description,
        metadata: {
            llmName: meta.llmName,
            source: "builtin",
            ...(meta.serverId ? { serverId: meta.serverId } : {}),
        },
    };
}

/**
 * 全局工具库（应用级单例），实现 `ToolDBService` 契约。
 *
 * 职责边界：
 *   - builtin / meta 工具：常驻内存（ToolRegistry），由本模块全权管理；
 *   - MCP 工具：不在内存。本模块被动接收 mcp-sync 写入的元数据
 *     （replaceMcpServerTools / removeMcpServerTools），查询时基于
 *     LanceDB 持久化元数据 + mcpRoute 惰性包装器动态解析。
 *
 * tooldb 不持有 MCP 配置、不连接、不管理 MCP 生命周期；调用时通过
 * 包装器触发 mcpRoute.callTool。
 *
 * 检索表同步（**真正的增量**，避免每次启动全量 upsert）：
 *   - `register` / `unregister` / `init` 在数据库已打开时自动同步 builtin；
 *   - 单条同步先 `getById` 取回现存行，`isToolRowUnchanged`（只比
 *     name + description）判定未变则**跳过** upsert，避免
 *     `upsertTools` 内部无谓地重算 embedding；
 *   - init 结尾的批量同步同样走 `diffToolRows`，跳过未变行；
 *   - 外部 `syncToolsToSearchDB()` 保留为全量 diff 兜底（清理陈旧行），
 *     同样享受"内容未变跳过"。
 *
 * 查询入口：
 *   - searchTools：检索 / 全量枚举（含 MCP，按 id 回表构造惰性包装器）；
 *   - mcpCatalog：MCP 元数据的只读目录（listServers / listTools /
 *     findByReference），由本类聚合。这条路径不连接任何 MCP server。
 */
export class GlobalToolDB implements ToolDBService {
    #registry = new ToolRegistry();
    #opened = false;
    #readyResolve!: () => void;
    #ready = new Promise<void>((r) => {
        this.#readyResolve = r;
    });

    /** 懒构造的 MCP 只读目录；宿主函数每次调用时才解析 tool 表。 */
    #mcpCatalog: McpToolCatalog | null = null;

    // 串行化队列，统一保护 registry 状态
    #chain: Promise<unknown> = Promise.resolve();
    #enqueue<T>(job: () => Promise<T>): Promise<T> {
        const p = this.#chain.then(job, job);
        this.#chain = p.then(
            () => undefined,
            () => undefined,
        );
        return p;
    }

    get opened(): boolean {
        return this.#opened;
    }

    /**
     * MCP 工具目录（只读、不连接）。
     *
     * 放在 getter 上而不是 init 里提前构造：catalog 本身无状态，
     * 真正的依赖（tool 表）在每次调用时通过宿主函数解析，
     * 因此不存在"构造时检索库还没打开"的时序问题。
     */
    get mcpCatalog(): McpToolCatalog {
        return (this.#mcpCatalog ??= new McpToolCatalog({
            toolTable: () => {
                const db = getGlobalSearchDB();
                if (!db.opened) return null;
                try {
                    return db.tool;
                } catch {
                    // open() 成功但表尚未初始化（例如初始化失败后 close 的竞态）
                    return null;
                }
            },
        }));
    }

    // ---------- 初始化 ----------

    /**
     * 初始化：加载 builtins → 兜底注册元工具 → 同步到检索表（若已 open）。
     *
     * 本方法**不处理 MCP**：MCP 配置、连接、发现均由外部（mcp-sync）
     * 通过 `replaceMcpServerTools` / `removeMcpServerTools` 被动写入。
     *
     * 关于同步：若 `getGlobalSearchDB().opened === true`，会对全部 builtin
     * 做一次内容 diff 后 upsert（跳过未变行）；否则跳过，由外部
     * `syncToolsToSearchDB()` 在数据库打开后补一次。
     */
    async init(options: InitOptions = {}): Promise<void> {
        return this.#enqueue(async () => {
            if (this.#opened) return;

            for (const def of options.builtins ?? []) {
                this.#registerCodeTool(def);
            }
            ensureMetaTools(this);

            this.#opened = true;
            Logger.debug(
                `[ToolDB] 全局工具库已就绪，共 ${this.#registry.size} 个内建工具。`,
            );
            this.#readyResolve();

            await this.#syncAllBuiltinsToDbIfOpened();
        });
    }

    async close(): Promise<void> {
        return this.#enqueue(async () => {
            this.#registry.clear();
            this.#opened = false;
            this.#ready = new Promise<void>((r) => {
                this.#readyResolve = r;
            });
            Logger.log("[ToolDB] 全局工具库已关闭。");
        });
    }

    /**
     * 等待 init 完成，且此刻已排队的变更（如 MCP 元数据替换）全部落定。
     * 超时返回 false，不抛错。
     */
    async whenReady(timeoutMs = 15_000): Promise<boolean> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<false>((r) => {
            timer = setTimeout(() => r(false), timeoutMs);
        });
        const settled = this.#ready.then(() =>
            this.#enqueue(async () => true as const),
        );
        try {
            return await Promise.race([settled, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    // ---------- 注册面 ----------

    /**
     * 注册任意函数为工具（source = "builtin"）。
     *
     * 落内存后，若检索库已打开，**内容未变则跳过**单条同步——
     * `upsertTools` 内部会重算 embedding，无谓的写入既是 CPU 浪费，
     * 也消耗外部 embedding 服务配额。
     *
     * 同名重复注册等价于覆盖旧实现；只有 name / description 发生变化
     * 才会写入检索表。
     */
    async register<TInput, TOutput>(
        def: ToolDefinition<TInput, TOutput>,
    ): Promise<ToolMeta<TInput, TOutput>> {
        return this.#enqueue(async () => {
            const meta = this.#registerCodeTool(def);
            // 用 Pick 出的标量字段构造 row，避开 ToolMeta 逆变导致的
            // `ToolMeta<TInput, TOutput> → ToolMeta<unknown, unknown>` 类型错误。
            await this.#syncBuiltinToDbIfOpened(builtinMetaToRow(meta));
            return meta;
        });
    }

    /**
     * 注销一个 builtin 工具。
     * MCP 工具由 server 生命周期管理，不受此方法影响。
     * 检索表同步删除（若已打开）。
     */
    async unregister(nameOrId: string): Promise<boolean> {
        return this.#enqueue(async () => {
            const meta = this.#registry.get(nameOrId);
            if (!meta || meta.source === "mcp") return false;
            const removed = this.#registry.remove(meta.id);
            if (removed) {
                await this.#deleteFromDbIfOpened(meta.id);
            }
            return removed;
        });
    }

    /**
     * 按 id / name / llmName 检查工具是否已注册。
     * 仅供 builtins.ensureMetaTools 初始化时做幂等判断。
     *
     * **必须用 `!= null`**：
     *   - `ToolRegistry.get()` 找不到时返回 `null`，不是 `undefined`；
     *   - 旧实现写成 `!== undefined`，导致 `null !== undefined === true`，
     *     `hasTool` 恒为 true；
     *   - `ensureMetaTools` 里 `if (!toolDB.hasTool(id)) registerMetaTool(...)`
     *     因此永远不进入，13 个 meta 工具（search_tools / invoke_tool /
     *     search_skills / load_skill / search_knowledge_bases /
     *     query_knowledge / query_all_knowledge / data_store /
     *     create_code_cap / context_info / run_agent / install_agent /
     *     reload_agent）一个都注册不进去；
     *   - 表现就是启动日志 "全局工具库已就绪，共 N 个常驻工具" 里的 N
     *     永远只等于 builtin 数量，与旧版差异恒为 13。
     *
     * `!= null` 同时排除 `null` 与 `undefined`，对未来 `ToolRegistry.get()`
     * 返回类型的变化免疫。
     */
    hasTool(idOrName: string): boolean {
        return this.#registry.get(idOrName) != null;
    }

    /**
     * 同步注册内置/元工具，且不触发检索表同步。
     *
     * 注意：这是 init 内部专用入口，不能改造成 enqueue/async：
     * init 本身已持有串行队列，若这里再次入队会自锁。
     */
    registerMetaTool<TInput, TOutput>(
        def: ToolDefinition<TInput, TOutput>,
    ): ToolMeta<TInput, TOutput> {
        return this.#registerCodeTool(def);
    }

    // ---------- MCP 元数据维护（被动响应 mcp-sync） ----------

    /**
     * 以 descriptors 为准，替换 serverId 下的全部 MCP 工具元数据。
     * 只写 LanceDB / searchsrv tool 表，不写 registry。
     *
     * 增量语义：
     *   - 现存的同 serverId 行按 id diff：目标里有的 upsert，目标里没有的删除；
     *   - 其他 source / serverId 的行完全不受影响。
     *
     * 持久化内容包含：
     *   - configFingerprint：用于启动期跨重启配置变化检测；
     *   - inputSchema / outputSchema：用于检索命中后无需连接即可展示/校验。
     *
     * 调用方：mcp-sync 在 discover 后调用。
     *
     * 注意：MCP 路径不做内容内容判等。原因：
     *   - 该函数语义是"以 descriptors 为准替换"，配置指纹变了就说明需要
     *     重新 discover，此时应该整体刷新；
     *   - MCP 工具数量少，重新 embed 的成本可控；
     *   - 语义上保持"配置驱动"的纯替换，避免引入额外的隐藏状态。
     */
    async replaceMcpServerTools(
        serverId: string,
        descriptors: readonly McpToolDescriptor[],
    ): Promise<void> {
        return this.#enqueue(() =>
            this.#replaceMcpServerToolsNow(serverId, descriptors),
        );
    }

    /**
     * 移除 serverId 下的全部 MCP 工具元数据。
     * 调用方：mcp-sync 在配置删除 / 禁用后调用。
     */
    async removeMcpServerTools(serverId: string): Promise<void> {
        return this.#enqueue(() => this.#removeMcpServerToolsNow(serverId));
    }

    /**
     * 列出所有在持久化中**已登记 MCP 工具**的 serverId（去重）。
     * 供 mcp-sync 启动期判断"哪些 server 需要 discover"。
     * 不触发 MCP 连接；只读 LanceDB 的 tool 表。
     */
    async listMcpServerIds(): Promise<string[]> {
        return [...(await this.listMcpServerStates()).keys()];
    }

    /**
     * 列出持久化中每个 MCP server 的配置指纹。
     * 返回值：serverId -> configFingerprint。
     * 旧数据可能缺少指纹，此时值为空字符串，调用方应视为"需要 discover"。
     */
    async listMcpServerStates(): Promise<Map<string, string>> {
        return this.mcpCatalog.serverStates();
    }

    /**
     * 列出持久化中登记过的全部 MCP server（含被禁用的历史记录）。
     * 只读元数据，不连接、不触发 discover。
     */
    async listMcpServers(): Promise<McpServerSummary[]> {
        return this.mcpCatalog.listServers();
    }

    /**
     * 列出某个 MCP server 下的全部工具。
     *
     * 返回的 `ToolMeta.tool` 是惰性包装器：取列表不建立连接，
     * 真正调用时才经 mcpRoute 借还连接。
     */
    async listMcpServerTools(serverId: string): Promise<ToolMeta[]> {
        return this.mcpCatalog.listTools(serverId);
    }

    async #replaceMcpServerToolsNow(
        serverId: string,
        descriptors: readonly McpToolDescriptor[],
    ): Promise<void> {
        const db = getGlobalSearchDB();
        if (!db.opened) {
            throwPrecondition(
                "[ToolDB] 检索库未打开，无法替换 MCP 工具元数据。",
            );
        }

        if (descriptors.length === 0) {
            await this.#removeMcpServerToolsNow(serverId);
            return;
        }

        const configFingerprint = descriptors[0]?.configFingerprint;
        const targetRows: ToolSyncRow[] = await Promise.all(
            descriptors.map(async (d) => {
                const inputSchema = await normalizeToolSchema(
                    d.tool,
                    "inputSchema",
                );
                const outputSchema = await normalizeToolSchema(
                    d.tool,
                    "outputSchema",
                );

                return {
                    id: mcpId(serverId, d.name),
                    name: d.name,
                    description: d.description ?? "",
                    metadata: {
                        llmName: sanitizeToolName(`${serverId}_${d.name}`),
                        source: "mcp",
                        serverId,
                        ...(configFingerprint
                            ? { configFingerprint }
                            : {}),
                        ...(inputSchema ? { inputSchema } : {}),
                        ...(outputSchema ? { outputSchema } : {}),
                    },
                };
            }),
        );

        const targetIds = new Set(targetRows.map((r) => r.id));
        const existingIds = await db.tool.listToolIds({ serverId });
        const toDelete = existingIds.filter((id) => !targetIds.has(id));

        // 先 upsert 目标，再删陈旧——中途失败至少有最新数据可用。
        if (targetRows.length > 0) {
            await db.tool.upsertTools(targetRows);
        }
        if (toDelete.length > 0) {
            await db.tool.deleteTools(toDelete);
        }

        Logger.debug(
            `[ToolDB] MCP [${serverId}] 已替换元数据：` +
            `upsert ${targetRows.length}，删除 ${toDelete.length}。`,
        );
    }

    async #removeMcpServerToolsNow(serverId: string): Promise<void> {
        const db = getGlobalSearchDB();
        if (!db.opened) {
            throwPrecondition(
                "[ToolDB] 检索库未打开，无法移除 MCP 工具元数据。",
            );
        }

        const existingIds = await db.tool.listToolIds({ serverId });
        if (existingIds.length > 0) {
            await db.tool.deleteTools(existingIds);
        }

        Logger.debug(
            `[ToolDB] MCP [${serverId}] 已移除 ${existingIds.length} 个工具元数据。`,
        );
    }

    // ---------- 内部：注册代码类工具 ----------

    #registerCodeTool<TInput, TOutput>(
        def: ToolDefinition<TInput, TOutput>,
    ): ToolMeta<TInput, TOutput> {
        const id = builtinId(def.name);
        const t = buildAiTool(def);
        return this.#registry.add({
            id,
            name: def.name,
            description: def.description,
            source: "builtin",
            tool: t,
            inputSchema: def.inputSchema,
            outputSchema: def.outputSchema,
            // 通过 lambda 调用 def.execute，保留 def 作为 this：
            // class 形式的 ToolDefinition（如 UserClarifyTool）依赖 this 访问内部方法；
            // 直接存 def.execute 并在 invoke_tool 路径下裸调用会丢失 this。
            execute: (input: unknown) => def.execute(input as TInput),
        }) as ToolMeta<TInput, TOutput>;
    }

    // ---------- 内部：builtin 工具与检索表的同步 ----------

    /**
     * 单条 builtin 同步（幂等，带内容判等）。
     *
     * 核心：`upsertTools` 会重新计算 embedding；先 `getById` 取回现存行，
     * 若 name / description 完全一致则**直接跳过**——本次不写库、不复算
     * 向量。register() 在"重复注册同一工具"场景下退化为纯内存 noop。
     *
     * 诊断日志：把三种分支（跳过 / 新增 / 内容变化）翻译成不同 debug 行，
     * 便于确认 diff 是否生效：
     *   - "内容未变，跳过"           → 增量生效；
     *   - "首次写入检索表"           → getById 返回 null，是首次写入或数据缺失；
     *   - "内容变更，重写检索表"      → description 真的有变化。
     *
     * 检索库未打开则跳过（由外部 syncToolsToSearchDB 在 open 后补做）。
     * meta 工具不同步：不属于检索面。
     */
    async #syncBuiltinToDbIfOpened(row: BuiltinSyncRow): Promise<void> {
        if (isMetaToolId(row.id)) return;

        const db = getGlobalSearchDB();
        if (!db.opened) return;

        try {
            const existing = await db.tool.getById(row.id);
            if (isToolRowUnchanged(existing, row)) {
                Logger.debug(
                    `[ToolDB] 工具 ${row.id} 内容未变，跳过 upsert（不重算 embedding）。`,
                );
                return;
            }

            if (!existing) {
                Logger.debug(
                    `[ToolDB] 工具 ${row.id} 首次写入检索表，触发 embedding。`,
                );
            } else {
                const prevDesc = String(existing.description ?? "");
                Logger.debug(
                    `[ToolDB] 工具 ${row.id} 内容变更（descLen ${prevDesc.length} → ${row.description.length}），重写检索表并复算 embedding。`,
                );
            }

            await db.tool.upsertTools([row]);
        } catch (error) {
            Logger.warn(
                `[ToolDB] 同步工具 ${row.id} 到检索表失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    async #deleteFromDbIfOpened(id: string): Promise<void> {
        const db = getGlobalSearchDB();
        if (!db.opened) return;
        try {
            await db.tool.deleteTools([id]);
        } catch (error) {
            Logger.warn(
                `[ToolDB] 从检索表删除工具 ${id} 失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    /**
     * init 结束时把全部 builtin（跳过 meta）**增量**并入检索表：
     *   - 内容未变的行跳过（避免每次启动都全量复算 embedding）；
     *   - 只有新增 / 变化的行才 upsert；
     *   - 陈旧行不在此处删除（清理由 `syncToolsToSearchDB` 兜底）。
     *
     * 检索库未打开则跳过，由外部 `syncToolsToSearchDB()` 在打开后补齐。
     */
    async #syncAllBuiltinsToDbIfOpened(): Promise<void> {
        const db = getGlobalSearchDB();
        if (!db.opened) return;

        const targetRows = this.#registry
            .list("builtin")
            .filter((meta) => !isMetaToolId(meta.id))
            .map(builtinMetaToRow);
        if (targetRows.length === 0) return;

        try {
            // 分页枚举现存 builtin 行；MCP 行已在 syncToolsToSearchDB 中
            // 明确隔离，这里用 id 前缀过滤，双重保险。
            const existingRows: ToolRow[] = [];
            for (
                let offset = 0;
                ;
                offset += BUILTIN_PAGE_SIZE
            ) {
                const chunk = await db.tool.listTools({
                    limit: BUILTIN_PAGE_SIZE,
                    offset,
                });
                for (const row of chunk) {
                    if (String(row.id).startsWith("builtin::")) {
                        existingRows.push(row);
                    }
                }
                if (chunk.length < BUILTIN_PAGE_SIZE) break;
            }

            const { upserts, skipped } = diffToolRows(
                existingRows,
                targetRows,
            );

            if (upserts.length === 0) {
                Logger.debug(
                    `[ToolDB] init 同步 builtin 工具：全部内容未变（${targetRows.length} 个），跳过 upsert。`,
                );
                return;
            }

            await db.tool.upsertTools(upserts);
            Logger.debug(
                `[ToolDB] init 已同步 ${upserts.length} / ${targetRows.length} 个 builtin 工具到检索表` +
                `（内容未变跳过 ${skipped}）。`,
            );
        } catch (error) {
            Logger.warn(
                `[ToolDB] init 同步 builtin 工具到检索表失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    // ---------- 查询面 ----------

    /** 元工具，挂到 LLM 可让其自行发现其它工具 */
    get searchToolsTool(): Tool {
        return (
            this.#registry.get(searchToolMetaId)?.tool ??
            buildAiTool(createSearchToolDef(this))
        );
    }

    /** 元工具：执行 search_tools 返回的具体工具 */
    get invokeToolTool(): Tool {
        return (
            this.#registry.get(invokeToolMetaId)?.tool ??
            buildAiTool(createInvokeToolDef(this))
        );
    }

    /**
     * 统一的工具查询入口。
     *
     * - query 非空：searchsrv hybrid 检索（相关度排序）；
     * - query 为空字符串：走 `ToolTable.listTools` 全量枚举（分页）；
     * - 结果按 id 回表：内存命中 builtin；未命中查 LanceDB 并
     *   用持久化 schema 构造 MCP 惰性包装器；
     * - 跳过 meta 工具（isMetaToolId）；按 opts.source 二次过滤；
     * - 启用 Rerank 时，检索阶段产生的 rerankScore 会附加到返回的 ToolMeta 上；
     *   空 query 路径无 rerank，返回行不带 rerankScore。
     *
     * 分页：
     *   - offset / limit 控制；
     *   - 返回结果 `< limit` 表示已到末尾（无下一页）；
     *   - source 过滤时 fetchLimit 已放大，减少分页边界丢失。
     */
    async searchTools(
        query: string,
        opts: {
            limit?: number;
            offset?: number;
            source?: ToolSource;
        } = {},
    ): Promise<ToolMeta[]> {
        const q = (query ?? "").trim();
        const limit = opts.limit ?? 8;
        const offset = opts.offset ?? 0;

        if (limit <= 0) {
            throwPrecondition("searchTools: limit 必须大于 0");
        }
        if (offset < 0) {
            throwPrecondition("searchTools: offset 不能为负");
        }

        const db = getGlobalSearchDB();
        if (!db.opened) {
            Logger.warn(
                "[ToolDB] 检索库未打开，searchTools 返回空结果。",
            );
            return [];
        }

        const target = offset + limit;
        const fetchLimit = opts.source
            ? Math.max(target, target * 3)
            : target;

        try {
            const rows = q
                ? await db.tool.searchTools(q, { limit: fetchLimit })
                : await db.tool.listTools({ limit: fetchLimit });

            const metas: ToolMeta[] = [];
            for (const row of rows) {
                if (metas.length >= target) break;
                const meta = await this.getToolMeta(String(row.id));
                if (!meta || isMetaToolId(meta.id)) continue;
                if (opts.source && meta.source !== opts.source) continue;

                // 把检索阶段的 rerankScore 附加到返回对象上。
                // 必须是新对象，不能改 registry 里的引用。
                const score = row.rerankScore;
                metas.push(
                    typeof score === "number" && Number.isFinite(score)
                        ? { ...meta, rerankScore: score }
                        : meta,
                );
            }
            return metas.slice(offset);
        } catch (error) {
            Logger.warn(
                "[ToolDB] searchTools 检索失败，返回空结果。",
                error,
            );
            return [];
        }
    }

    /**
     * 解析单个工具元数据（歧义即 null）。
     *
     * 用于 `invoke_tool` 这类必须拿到唯一 ToolMeta 的场景。
     * 引用规则见 `getToolMetas`：优先精确 id，其次唯一 llmName / name /
     * `mcp:<name>` 简写；多个候选无法唯一确定时返回 null 并告警。
     */
    async getToolMeta(idOrName: string): Promise<ToolMeta | null> {
        const raw = idOrName.trim();
        if (!raw) return null;

        const metas = await this.getToolMetas(raw);
        if (metas.length === 0) return null;
        if (metas.length === 1) return metas[0];

        const exact = metas.find((m) => m.id === raw);
        if (exact) return exact;

        Logger.warn(
            `[ToolDB] 工具引用存在歧义: ${raw}。` +
            `请使用全局 id（例如 mcp::<serverId>::<name>）或唯一 llmName。`,
        );
        return null;
    }

    /**
     * 按可引用标识查找工具，返回全部匹配项。
     *
     * 支持（按优先级）：
     *   - 全局 id：builtin::xxx / mcp::<serverId>::<name>（精确）
     *   - metadata.llmName
     *   - 原始 name（ToolTable.name，即 MCP 协议函数名）
     *   - mcp:<name>：仅匹配 source === "mcp" 且 name 相同的工具
     *
     * `opts.source` 可限定来源（"builtin" / "mcp"）；不传时返回两边匹配项。
     * 结果为数组，允许重名场景（例如两个 MCP server 都暴露了 search），
     * 由调用方决定如何使用（agent 配置可全部挂载；invoke_tool 必须用
     * getToolMeta 保证唯一）。
     */
    async getToolMetas(
        idOrName: string,
        opts: { source?: ToolSource } = {},
    ): Promise<ToolMeta[]> {
        const raw = idOrName.trim();
        if (!raw) return [];

        const result: ToolMeta[] = [];

        // 1. 内存 registry（builtin / meta）
        if (!opts.source || opts.source === "builtin") {
            const local = this.#registry.get(raw);
            if (local) result.push(local);
        }

        // 2. LanceDB 中的 MCP 元数据（解析逻辑统一收敛在 McpToolCatalog）
        if (!opts.source || opts.source === "mcp") {
            result.push(...(await this.mcpCatalog.findByReference(raw)));
        }

        // 3. 按 id 去重
        const seen = new Set<string>();
        return result.filter((m) => {
            if (seen.has(m.id)) return false;
            seen.add(m.id);
            return true;
        });
    }

    /**
     * 把检索结果或 meta 列表转为可直接挂给 LLM 的 ToolSet。
     * key 使用 llmName，保证唯一且合法；失效的项静默跳过。
     *
     * 同步方法：传入 string 时只查内存（builtin/meta）。
     * MCP 工具请先 `await getToolMeta(id)` 得到 ToolMeta 再传入。
     */
    toToolSet(
        items: Array<string | ToolMeta>,
        opts: { includeSearchTool?: boolean } = {},
    ): Record<string, Tool> {
        const set: Record<string, Tool> = {};
        if (opts.includeSearchTool) {
            const meta = this.#registry.get(searchToolMetaId);
            if (meta) set[meta.llmName] = meta.tool;
        }
        for (const item of items) {
            const meta =
                typeof item === "string"
                    ? this.#registry.get(item)
                    : item;
            if (!meta) continue;
            set[meta.llmName] = meta.tool;
        }
        return set;
    }

    /**
     * 列出**内存中**的常驻工具（builtin + meta）。
     *
     * - 同步、不查 LanceDB、不触发 MCP 连接；
     * - 仅用于内部枚举（如 syncToolsToSearchDB 首次全量写入 searchsrv）；
     * - **不**包含 MCP 工具；全量枚举（含 MCP）请用 `searchTools("")`。
     */
    listBuiltinTools(): ToolMeta[] {
        return this.#registry.list();
    }
}

// const KEY = Symbol.for("unigen.singleton.globalToolDB");

// /**
//  * 应用级单例。Electron 主进程模块图唯一，模块级实例即天然单例。
//  *
//  * 对外以 `ToolDBService` 类型暴露，调用方应依赖接口而不是实现类；
//  * 后续可通过 `appLife.setGlobalToolDB(...)` 平滑替换为其它实现。
//  */
// // eslint-disable-next-line @typescript-eslint/no-explicit-any
// export const globalToolDB: ToolDBService = ((globalThis as any)[KEY] ??=
//     new GlobalToolDB());