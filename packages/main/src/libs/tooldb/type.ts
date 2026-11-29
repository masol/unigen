// packages/main/src/libs/tooldb/type.ts
import type { Tool, ToolExecutionOptions } from "ai";
import type { z } from "zod";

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

/** MCP 服务器配置 */
export type { McpServerConfig as McpServerConfigType } from "$types/shared/mcp.js";
