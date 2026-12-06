// packages/main/src/libs/blueprint/capability/local/loader.ts
import type { ToolRow } from "$libs/searchsrv/index.js";
import { GlobalSearchDB } from "$libs/searchsrv/index.js";
import { globalToolDB, type ToolMeta } from "$libs/tooldb/index.js";
import { throwNotfound } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { probeMcpMetadata } from "./mcp.js";
import type { LocalMcpConfig, LocalMcpToolInfo, PacToolConfig } from "./type.js";

/**
 * 外部工具加载结果,以 kind 区分:
 * - meta:      全局工具库中的工具（builtin / search；若 id 指向 MCP，由 tooldb 负责解析，本层不区分）
 * - mcp_local: 局部 MCP,编译期只拿元数据,运行期再连接
 */
export type LoadResult =
    | { kind: "meta"; tools: Record<string, ToolMeta> }
    | { kind: "mcp_local"; config: LocalMcpConfig; tools: LocalMcpToolInfo[] };

/**
 * MCP 批量引用模式。
 *
 * 支持语法（在 `builtin` 类型的 `id` 字段内书写）：
 *   - `mcp:<serverId>:*`        → 该 server 下全部工具
 *   - `mcpq:<serverId>:<regex>` → 该 server 下 name 匹配 regex 的工具
 *   - `mcp:*:*`                 → 跨全部 MCP server 的全部工具
 *   - `mcpq:*:<regex>`          → 跨全部 MCP server 中 name 匹配 regex 的工具
 *
 * 与既有 `mcp:<name>`（单个 MCP 工具名简写）互不冲突：
 *   - `mcp:<name>`       段数 = 2，`<name>` 是工具名；
 *   - `mcp:<serverId>:*` 段数 = 3，`*` 显式标记批量；
 *   - `mcpq:` 前缀代替 `mcp:`，语义上明确要求 pattern。
 * 因此不会与任何合法 MCP 工具名（`[a-z0-9_]` 字符集）混淆。
 *
 * 局部 MCP（`type: "mcp_local"`）不需要此语法：其 `include` 字段
 * 未声明时即加载全部工具；声明时只加载列出的工具。
 */
interface McpBulkPattern {
    /** `"*"` 表示跨全部 MCP server */
    serverId: string;
    /** 工具 name 匹配模式；`undefined` 表示全部 */
    namePattern?: RegExp;
}

/**
 * 识别 MCP 批量引用语法。无法识别时返回 null。
 *
 * 只接受严格合法的形式；`mcpq:` 的正则解析失败会兜底为 null，
 * 由调用方回落到既有单 id 解析路径（可能触发 notfound）。
 *
 * 不做大小写归一：语法前缀按小写匹配，与既有 `mcp:` 简写保持一致。
 */
function parseMcpBulkPattern(raw: string): McpBulkPattern | null {
    const id = raw.trim();
    if (!id) return null;

    // mcp:<serverId>:*  — 该 server 下全部
    const all = /^mcp:([^:]+):\*$/.exec(id);
    if (all) {
        return { serverId: all[1] };
    }

    // mcpq:<serverId>:<regex>  — 该 server 下 name 匹配
    const queried = /^mcpq:([^:]+):(.+)$/.exec(id);
    if (queried) {
        const pattern = queried[2].trim();
        if (!pattern) return null;
        try {
            return { serverId: queried[1], namePattern: new RegExp(pattern) };
        } catch (e) {
            Logger.warn(
                `[PAC] mcpq 正则非法，已忽略: ${id} ` +
                `(${e instanceof Error ? e.message : String(e)})`,
            );
            return null;
        }
    }

    return null;
}

/**
 * 按 `McpBulkPattern` 从 LanceDB 读取工具元数据。
 *
 * 数据源选择：
 * - `serverId !== "*"`：走 `ToolTable.listMcpServerTools`，SQL 下推
 *   `WHERE server_id = ?`，命中 btree 索引；
 * - `serverId === "*"`：走 `ToolTable.listToolsByScope({ source: "mcp" })`，
 *   内存按 `metadata.source === "mcp"` 过滤。
 *
 * 每个 `ToolRow` 通过 `globalToolDB.getToolMeta` 规范化为 `ToolMeta`：
 * 复用 tooldb 对 MCP / builtin 的统一解析路径（含 `llmName` 推导、
 * `inputSchema` 反序列化等），避免本层重复实现一套易错逻辑。
 *
 * 失败策略：
 * - 表未就绪 / LanceDB 异常 → 返回空 map 并告警，**不阻断**编译
 *   （与既有 `search` 未命中分支一致）；
 * - 行命中但 `getToolMeta` 全部返回 null（极端情况：schema 漂移）→ 同样返回空。
 *
 * 不做分页：MCP 单 server 工具数量级通常 ≤ 50，一次性读全量再内存过滤
 * 比 SQL LIKE 更可控（`server_id` 已建 btree 索引，过滤成本可忽略）。
 */
async function loadMcpServerToolsBulk(
    pattern: McpBulkPattern,
    alias: string | undefined,
): Promise<LoadResult> {
    const toolTable = GlobalSearchDB.instance.tool;

    let rows: ToolRow[];
    try {
        rows = pattern.serverId === "*"
            ? await toolTable.listToolsByScope({ source: "mcp" })
            : await toolTable.listMcpServerTools(pattern.serverId);
    } catch (e) {
        Logger.warn(
            `[PAC] 批量加载 MCP 工具失败: serverId=${pattern.serverId}`,
            e,
        );
        return { kind: "meta", tools: {} };
    }

    const namePattern = pattern.namePattern;
    const filtered = namePattern
        ? rows.filter((row) => namePattern.test(row.name))
        : rows;

    if (filtered.length === 0) {
        Logger.warn(
            `[PAC] 未找到匹配的 MCP 工具: serverId=${pattern.serverId}` +
            (namePattern ? `, pattern=/${namePattern.source}/` : ""),
        );
        return { kind: "meta", tools: {} };
    }

    const metas = await Promise.all(
        filtered.map((row) => globalToolDB.getToolMeta(String(row.id))),
    );
    const validMetas = metas.filter((m): m is ToolMeta => !!m);

    if (validMetas.length === 0) {
        Logger.warn(
            `[PAC] MCP 工具元数据解析失败: serverId=${pattern.serverId}`,
        );
        return { kind: "meta", tools: {} };
    }

    const out: Record<string, ToolMeta> = {};
    const prefix = alias ? `${alias}_` : "";
    for (const meta of validMetas) {
        const baseName = meta.llmName || meta.name || meta.id;
        // 与既有 builtin 分支保持一致：单个工具时 alias 直接作为 key
        // （不加下划线），多个工具时 alias 作为前缀。
        let key = validMetas.length === 1 && alias
            ? alias
            : `${prefix}${baseName}`;
        if (key in out) {
            let n = 2;
            while (`${key}_${n}` in out) n++;
            key = `${key}_${n}`;
        }
        out[key] = meta;
    }

    Logger.debug(
        `[PAC] 批量加载 MCP 工具: serverId=${pattern.serverId}` +
        `${namePattern ? `, pattern=/${namePattern.source}/` : ""}` +
        `, 命中=${validMetas.length} (原始=${rows.length})`,
    );

    return { kind: "meta", tools: out };
}

/**
 * 外部工具加载:builtin / search / mcp_local。
 * agent 类型由 compiler 递归处理,不在此处。
 *
 * 全局 MCP 不再作为独立配置类型：agent 侧统一通过 builtin 的全局 id 引用，
 * builtin / mcp 的来源差异由 tooldb 隔离。
 *
 * builtin.id 支持多种可引用标识（按优先级）：
 * - 全局 id（推荐，最稳定）：builtin::xxx / mcp::<serverId>::<name>
 * - 唯一 llmName
 * - 唯一原始 name
 * - 唯一 MCP 简写：mcp:<name>（<name> 即 tool_table.name，MCP 原始函数名）
 * - **MCP 批量**：
 *     - mcp:<serverId>:*        该 server 下全部工具
 *     - mcpq:<serverId>:<regex> 该 server 下 name 匹配 regex 的工具
 *     - mcp:*:*                 全部 MCP server 的全部工具
 *     - mcpq:*:<regex>          全部 MCP server 中 name 匹配 regex 的工具
 *   （详见 `parseMcpBulkPattern`）
 *
 * 匹配到多个工具时全部挂载；重名场景建议使用全局 id 或唯一 llmName。
 */
export async function loadExternalTools(
    cfg: Exclude<PacToolConfig, { type: "agent" }>,
): Promise<LoadResult> {
    switch (cfg.type) {
        case "search": {
            await waitToolDB();
            const hits = await globalToolDB.searchTools(cfg.query, { limit: cfg.limit ?? 5 });
            if (hits.length === 0) {
                Logger.warn(`[PAC] search 未命中任何工具: "${cfg.query}"`);
                return { kind: "meta", tools: {} };
            }
            const out: Record<string, ToolMeta> = {};
            for (const hit of hits) out[hit.llmName] = hit;
            return { kind: "meta", tools: out };
        }
        case "mcp_local": {
            // 局部 MCP:不依赖全局工具库,编译期探测元数据
            const config: LocalMcpConfig = {
                transport: cfg.transport,
                include: cfg.include,
                alias: cfg.alias,
            };
            const tools = await probeMcpMetadata(config);
            return { kind: "mcp_local", config, tools };
        }
        case 'builtin':
        default: { // 默认做为builtin处理，以兼容可能的mcp等LLM自己给的错误类型。
            await waitToolDB();

            // 优先识别 MCP 批量语法；未命中再走既有单 id 解析路径。
            // 两者语义由语法严格区分：
            //   - `mcp:<name>`        → 单工具 name 简写（既有）
            //   - `mcp:<serverId>:*`  → server 全量（新增）
            //   - `mcpq:<serverId>:<regex>` → server 子集（新增）
            //   - `mcp:*:*`           → 跨 server 全量（新增）
            const bulk = parseMcpBulkPattern(cfg.id);
            if (bulk) {
                return loadMcpServerToolsBulk(bulk, cfg.alias);
            }

            const metas = await globalToolDB.getToolMetas(cfg.id);
            if (metas.length === 0) {
                throwNotfound(
                    `[PAC] 全局工具不存在或引用有歧义: ${cfg.id}。` +
                    `MCP 工具可写唯一函数名或 mcp:<函数名>；` +
                    `重名时请使用全局 id（mcp::<serverId>::<name>）或唯一 llmName。` +
                    `批量引用可用 mcp:<serverId>:* / mcpq:<serverId>:<regex> / ` +
                    `mcp:*:* / mcpq:*:<regex>。`,
                );
            }
            const out: Record<string, ToolMeta> = {};
            const prefix = cfg.alias ? `${cfg.alias}_` : "";
            for (const meta of metas) {
                let key =
                    metas.length === 1
                        ? (cfg.alias ?? meta.llmName)
                        : `${prefix}${meta.llmName}`;
                if (key in out) {
                    let n = 2;
                    while (`${key}_${n}` in out) n++;
                    key = `${key}_${n}`;
                }
                out[key] = meta;
            }
            return { kind: "meta", tools: out };
        }
    }
}

/** 任务加载期编译可能早于工具库 init / 全局 MCP 连接完成 */
async function waitToolDB(): Promise<void> {
    if (!(await globalToolDB.whenReady())) {
        Logger.warn("[PAC] 工具库未在超时内就绪,按当前已注册的工具继续编译");
    }
}

/**
 * 运行期追加工具加载结果。
 *
 * - `tools`  ：成功解析的工具，key 为对外调用名（`llmName` 优先）；
 * - `failed` ：加载失败的原始 id 列表（未找到、批量展开为空、异常）。
 *              由调用方决定日志 / toast 策略；本函数只分类，不向上抛错。
 */
export interface ExtraToolLoadResult {
    tools: Record<string, ToolMeta>;
    failed: string[];
}

/**
 * 加载运行期显式追加的工具 id 列表（典型来自 `ctx.tools`）。
 *
 * 行为与 `loadExternalTools` 的 builtin 分支保持一致（单一真相源）：
 *   - 单个 id：`globalToolDB.getToolMeta`（tooldb 内部已支持 builtin::xxx /
 *     mcp::<sid>::<name> / llmName / mcp:<name> 简写等多种形态）；
 *   - MCP 批量：复用 `parseMcpBulkPattern` + `loadMcpServerToolsBulk`，支持：
 *       mcp:<serverId>:*        → 该 server 全量
 *       mcpq:<serverId>:<regex> → 该 server 内 name 匹配
 *       mcp:*:*                 → 所有 MCP server 全量
 *       mcpq:*:<regex>          → 所有 MCP server 内 name 匹配
 *
 * 设计取舍：
 *   - **不在此处 toast**：`extraToolIds` 会被不同的 agent / 不同调用方共享，
 *     若在 loader 层 toast 容易重复；由 `materializeTools` 汇总一次上报，
 *     语义与 `loadToolRefs` 的编译期 toast 对齐。
 *   - **不调用 waitToolDB**：运行期工具库已就绪（编译期已等待过）；
 *     若真异常由 `getToolMeta` / `loadMcpServerToolsBulk` 吞后进入 failed，
 *     走 "警告 + toast" 路径，无需再引入一次 "编译就绪" 的误导性日志。
 *   - **串行处理**：多个 id 之间保持串行，保证 key 冲突（同名工具）时
 *     后项被跳过的行为确定；批量展开内部（`loadMcpServerToolsBulk`）
 *     使用 `Promise.all` 并发读元数据，不受影响。
 */
export async function loadExtraToolIds(
    rawIds: readonly string[],
): Promise<ExtraToolLoadResult> {
    const tools: Record<string, ToolMeta> = {};
    const failed: string[] = [];
    const seen = new Set<string>();

    for (const rawId of rawIds) {
        if (typeof rawId !== "string") continue;

        const id = rawId.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        try {
            const bulk = parseMcpBulkPattern(id);
            if (bulk) {
                const loaded = await loadMcpServerToolsBulk(bulk, undefined);
                if (loaded.kind !== "meta" || Object.keys(loaded.tools).length === 0) {
                    // loadMcpServerToolsBulk 内部已对空结果 / 解析失败做过 warn，
                    // 这里仅在 failed 列表里记录，避免日志重复。
                    failed.push(id);
                    continue;
                }
                for (const [fallbackKey, meta] of Object.entries(loaded.tools)) {
                    // 批量展开时的 key 计算：优先 llmName，其次 name / id；
                    // 与 loadMcpServerToolsBulk 内部的 baseName 推导一致，
                    // 且不会把批量 id（如 mcp:xxx:*）当作单工具 key 使用。
                    const key = meta.llmName || meta.name || meta.id || fallbackKey;
                    if (key in tools) {
                        Logger.warn(
                            `[PAC] 运行期追加工具 key 冲突，已跳过: ${key} (来自 ${id})`,
                        );
                        continue;
                    }
                    tools[key] = meta;
                }
                continue;
            }

            const live = await globalToolDB.getToolMeta(id);
            if (!live) {
                failed.push(id);
                continue;
            }
            // 单工具路径沿用既有 key 策略（llmName || 原始 id），保证
            // 与历史行为兼容；批量路径的 key 已在上面单独计算。
            const key = live.llmName || id;
            if (key in tools) {
                Logger.warn(
                    `[PAC] 运行期追加工具 key 冲突，已跳过: ${key} (来自 ${id})`,
                );
                continue;
            }
            tools[key] = live;
        } catch (e) {
            failed.push(id);
            Logger.warn(`[PAC] 运行期追加工具加载失败: ${id}`, e);
        }
    }

    return { tools, failed };
}