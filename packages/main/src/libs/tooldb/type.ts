// packages/main/src/libs/tooldb/type.ts
import type { McpToolDescriptor } from "$libs/mcp/index.js";
import type { Tool, ToolExecutionOptions } from "ai";
import type { z } from "zod";
import type { McpServerSummary, McpToolCatalog } from "./mcp-catalog.js";

export type { McpServerConfig } from "$types/shared/mcp.js";

/**
 * 工具来源：
 * - builtin: 启动期由 `init({ builtins })` 注入，或运行期 `register()` 的代码工具；
 * - mcp:     通过 MCP server 远端提供。
 *
 * 目录加载已移除，不再支持 directory 来源。
 */
export type ToolSource = "builtin" | "mcp";

/**
 * 工具元数据，全局工具库中的最小可寻址单元。
 *
 * 三个标识字段各自分工，不可合并：
 * - id:      稳定全局标识（builtin::name / mcp::serverId::name）。
 *            用于跨重启引用、外部持久化、元工具过滤、内部查找。
 * - name:    原始工具名，保持不动，可以是自然语言，直接给人/LLM 阅读。
 * - llmName: sanitize(name) 后的合法 ToolSet key（[a-zA-Z0-9_-]，<=64）。
 *            AI SDK tool name 对 `::` 等字符不安全，必须单独维护合法版本。
 */
export interface ToolMeta<TInput = unknown, TOutput = unknown> {
    /** 全局唯一且跨重启稳定：builtin::<name> | mcp::<serverId>::<name> */
    id: string;
    /** 原始工具名，LLM 可读；保持原始，不 sanitize */
    name: string;
    /** 唯一化且符合 tool-name 规范的名字，用作 ToolSet 的 key */
    llmName: string;
    description: string;
    source: ToolSource;
    /** 仅 mcp 来源有值 */
    serverId?: string;
    /** AI SDK Tool，直接可用于 generateText/streamText */
    tool: Tool;
    /** zod 入参 schema。builtin 工具必有；MCP 工具通常缺省 */
    inputSchema?: z.ZodType<TInput>;
    /** zod 出参 schema，可选 */
    outputSchema?: z.ZodType<TOutput>;
    /** 直接 execute（绕过 AI SDK）。MCP 工具通常缺省 */
    execute?: (input: TInput) => Promise<TOutput> | TOutput;
    /**
     * 检索时若启用 Rerank，会附带精排分数；未启用时不存在。
     *
     * 仅由 `GlobalToolDB.searchTools` 从检索结果回填，用于消费方判断相关度；
     * 不持久化、不写入 registry，也不应作为绝对阈值使用。
     * 该分数是排序信号，不具备跨查询可比性。
     */
    rerankScore?: number;
}

/**
 * 注册工具的 DSL：强类型、零样板。
 *
 * 关于第二参数 `opts`：
 * - 对齐 AI SDK `tool()` 的 execute 签名 `(input, options: ToolCallOptions)`；
 * - **可选**，现有工具实现无需改动（TS 函数参数协变允许实现忽略 opts）；
 * - 只有需要在 tool.execute 内部感知 toolCallId 的工具（典型是 run_cap）
 *   才需要用到；
 * - 透传依赖 `builder.ts` 的 `buildAiTool` 在装配 AI SDK Tool 时把第二参数
 *   原样送进 `def.execute`。若该透传未落地，opts 为 undefined，
 *   run_cap 走"独立 run + 屏蔽 trace IPC"的兜底路径（见 PacAgent.run）。
 */
export interface ToolDefinition<TInput = unknown, TOutput = unknown> {
    name: string;
    description: string;
    inputSchema: z.ZodType<TInput>;
    outputSchema?: z.ZodType<TOutput>;
    execute: (input: TInput, opts?: ToolExecutionOptions<unknown>) => Promise<TOutput> | TOutput;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    toModelOutput?: Tool<any, any>['toModelOutput'];
}

/**
 * 全局工具库初始化参数。
 */
export interface InitOptions {
    /** 启动期一次性注入的代码工具，source = "builtin" */
    builtins?: ToolDefinition<unknown, unknown>[];
}

/**
 * ToolDBService 暴露给内置/元工具的最小接口。
 *
 * 目的：切断 meta-tools -> globaltooldb 的静态反向依赖。
 * search_tools / invoke_tool 等工具通过工厂函数接收该接口实例，
 * 不再静态 import 单例，从而避免循环依赖。
 *
 * hasTool / registerMetaTool 仅供 builtins.ensureMetaTools 在
 * ToolDBService.init 内部使用；普通业务工具请勿依赖这两个方法。
 */
export interface ToolDBFacade {
    searchTools(
        query: string,
        opts?: {
            limit?: number;
            offset?: number;
            source?: ToolSource;
        },
    ): Promise<ToolMeta[]>;

    getToolMeta(idOrName: string): Promise<ToolMeta | null>;

    /** 按 id / name / llmName 检查工具是否已注册。 */
    hasTool(idOrName: string): boolean;

    /**
     * 同步注册内置/元工具，且不触发检索表同步。
     * 仅供 builtins.ensureMetaTools 在 init 内部调用。
     */
    registerMetaTool<TInput, TOutput>(
        def: ToolDefinition<TInput, TOutput>,
    ): ToolMeta<TInput, TOutput>;
}

/**
 * 全局工具库的完整公开服务契约。
 *
 * 用于依赖注入场景（例如 `appLife.globalToolDB`），让调用方只依赖
 * 稳定的服务接口，而不是具体实现类或模块级单例。
 *
 * 说明：
 * - `searchTools` / `getToolMeta` / `hasTool` / `registerMetaTool`
 *   由 `ToolDBFacade` 继承；
 * - `mcpCatalog` 当前直接暴露 `McpToolCatalog`，属于只读元数据目录，
 *   不会触发 MCP 连接。
 */
export interface ToolDBService extends ToolDBFacade {
    /** 是否已完成初始化。 */
    readonly opened: boolean;

    /** MCP 工具只读目录；只读元数据，不触发连接。 */
    readonly mcpCatalog: McpToolCatalog;

    /** 元工具：search_tools。 */
    readonly searchToolsTool: Tool;

    /** 元工具：invoke_tool。 */
    readonly invokeToolTool: Tool;

    init(options?: InitOptions): Promise<void>;

    close(): Promise<void>;

    /**
     * 等待 init 完成，且此刻已排队的变更（如 MCP 元数据替换）全部落定。
     * 超时返回 false，不抛错。
     */
    whenReady(timeoutMs?: number): Promise<boolean>;

    register<TInput, TOutput>(
        def: ToolDefinition<TInput, TOutput>,
    ): Promise<ToolMeta<TInput, TOutput>>;

    unregister(nameOrId: string): Promise<boolean>;

    replaceMcpServerTools(
        serverId: string,
        descriptors: readonly McpToolDescriptor[],
    ): Promise<void>;

    removeMcpServerTools(serverId: string): Promise<void>;

    listMcpServerIds(): Promise<string[]>;

    listMcpServerStates(): Promise<Map<string, string>>;

    listMcpServers(): Promise<McpServerSummary[]>;

    listMcpServerTools(serverId: string): Promise<ToolMeta[]>;

    getToolMetas(
        idOrName: string,
        opts?: { source?: ToolSource },
    ): Promise<ToolMeta[]>;

    toToolSet(
        items: Array<string | ToolMeta>,
        opts?: { includeSearchTool?: boolean },
    ): Record<string, Tool>;

    listBuiltinTools(): ToolMeta[];
}

/** MCP 服务器配置 */
export type { McpServerConfig as McpServerConfigType } from "$types/shared/mcp.js";
