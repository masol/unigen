// packages/main/src/libs/blueprint/capability/local/agent/types.ts

import type { TraceContext } from "$libs/blueprint/trace-context.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { ChatStreamEvent } from "$types/shared/chat.js";
import type { ModelMessage } from "ai";
import { randomUUID } from "node:crypto";
import type { LocalMcpClient } from "../mcp.js";
import type { CompiledPacAgent, JsonValue, LocalMcpConfig } from "../type.js";

/**
 * 运行期 MCP 客户端缓存。
 *
 * 值使用 Promise 而不是已连接 client：同一 run 内多个子 agent 并行物化工具时，
 * 对同一 LocalMcpConfig 只会发起一次 connectLocalMcp，其余等待同一个 Promise。
 * Map 本身由每次根 run 在堆栈上创建，不跨 run 共享。
 */
export type McpClientCache = Map<LocalMcpConfig, Promise<LocalMcpClient>>;

/**
 * Trace 节点 ID 注册表：内部语义键 ↔ 对外 UUID。
 *
 * 背景：早期实现把 `agent|${agentId}#${seq}` 这类确定性字符串直接当作 trace 节点 ID
 * 写入数据库。相同 agent 在不同 message 中被调用时，后写入的行会按主键覆盖先写入的行,
 * 导致历史消息的 trace 信息丢失。
 *
 * 做法：
 * - 对外（前端事件、数据库 upsert）一律使用 crypto.randomUUID 生成的 UUID；
 * - 代码内部保留确定性 "内部键"（如 `agent:${agentId}:${seq}`）用于在同一次 run 中
 *   把流式阶段的多次事件（start / delta / end）稳定关联到同一个节点；
 * - 每次 run 持有独立的注册表实例，不同 run 对同一内部键会得到不同 UUID，天然避免冲突。
 *
 * 内部键永远不要暴露给客户端，也不要写入数据库。
 */
export class TraceIdRegistry {
    private readonly keyToId = new Map<string, string>();
    private readonly idToKey = new Map<string, string>();

    /**
     * 为内部键分配（或返回已分配的）UUID。幂等。
     */
    getOrCreate(internalKey: string): string {
        let id = this.keyToId.get(internalKey);
        if (!id) {
            id = randomUUID();
            this.keyToId.set(internalKey, id);
            this.idToKey.set(id, internalKey);
        }
        return id;
    }

    /** 仅查询，不创建 */
    get(internalKey: string): string | undefined {
        return this.keyToId.get(internalKey);
    }

    /** 根据 UUID 反查其内部键，用于派生子节点的内部键 */
    internalKeyOf(id: string): string | undefined {
        return this.idToKey.get(id);
    }
}

/**
 * Agent 的 thinking 状态（per-agent，存储在 PacRunState 中）
 */
export interface AgentThinkingState {
    /** 是否已收到 text-start（正文开始） */
    textStarted: boolean;
    /** reasoning 轮次计数（用于生成唯一节点 ID） */
    reasoningCount: number;
    /** 当前活跃的 reasoning 节点 ID（UUID） */
    currentReasoningNodeId?: string;
    /** 当前活跃 reasoning 节点的开始时间（epoch ms），用于结束时报耗时 */
    currentReasoningStartedAt?: number;
}

export interface PacRunState {
    messageId: string;
    counters: Map<string, number>;
    modelInfo?: { providerId: string; modelId: string };
    /** 每个 agent 的 thinking 状态（按 agentTraceNodeId / UUID 索引） */
    thinkingStates: Map<string, AgentThinkingState>;
    /** 内部语义键 → UUID 的注册表（每次 run 独立 instance） */
    idRegistry: TraceIdRegistry;
    /**
     * 子 agent 的内存级历史，按 compiled.id 索引。
     *
     * 仅子 agent 使用；根 agent 的历史真源仍是 PrjDB.messages。
     * 生命周期与当前 PacRunState 一致，不跨根 run 持久化。
     */
    subAgentHistories: Map<string, ModelMessage[]>;
    /**
     * 是否持久化消息与 trace 到数据库。
     * false 时：不写 messages 表，也不写 trace 表；
     * 但 ctx.report 实时事件照常发送，前端仍能看到完整过程。
     */
    persist: boolean;
}

export interface ToolCallTraceInfo {
    traceId: string;
    isAgent: boolean;
}

export interface RunOptions {
    validateInputs?: boolean;
    isRoot?: boolean;
    stepPath?: string;
    parentTraceId?: string;
    /**
     * `_BI_input` 是否允许使用 ctx.cmd.body 作为回退。
     *
     * 未提供时默认取 `isRoot`（root 读 body；sub-agent 只读 inputs 以避免幽灵上下文）。
     * 提供时以本字段为准，典型用途见 CapaRunInput.allowBodyFallback。
     */
    allowBodyFallback?: boolean;
    /**
     * 是否将 `ctx.files` 中非 "::" 开头的附件转换为 user message 的多模态
     * content（TextPart / FilePart）。
     *
     * 语义分类（**关键** —— 不能只看 isRoot 判断）：
     *   - 根 agent：`ctx.files` 是用户上传的附件，必须注入；
     *   - run_agent 子 agent：`ctx.files` 来自 `CapaRunInput.files`（经
     *     `scopeRunnerContext` 覆盖），是 LLM 显式传给的"这次运行的附件"，
     *     也要注入（它的 `isRoot` 恒为 false，只看 isRoot 会漏掉）；
     *   - buildAgentTool 子 agent：`ctx` 是父 agent 的 ctx（`runSubAgent` 直
     *     接透传，路径不经过 scope），`ctx.files` 是父的附件，注入会重复并
     *     浪费上下文 —— **不该注入**（它的输入是结构化 JSON inputs，通过
     *     JSON 与 user 模板表达）。
     *
     * 默认：`options.allowAttachment ?? isRoot`（root → true，子 agent → false）。
     * 调用方：
     *   - `PACFunctor.run`（承载 root 与 run_agent）→ 显式传 true；
     *   - `buildAgentTool → runSubAgent → runWithInputs` → 不传，走默认 false。
     */
    allowAttachment?: boolean;
    /**
     * 由 tool.execute 内部拉起的能力（典型是 run_cap）复用父 trace 树所需的上下文。
     *
     * 提供时 PacAgent.run 会：
     *   - 使用 traceCtx.messageId 作为 state.messageId（不再开独立 message）；
     *   - 使用 traceCtx.persist 作为 state.persist（与父 subAgent 一致地落库/不落库）；
     *   - 使用 traceCtx.parentTraceId 作为本次 agent 节点的 parent（挂在 tool 节点下）。
     *
     * 未提供时退化为独立 run：PacAgent.run 会用 withoutTraceReport 屏蔽
     * trace.* IPC，避免客户端收到孤立 messageId 的 trace 事件。
     */
    traceCtx?: TraceContext;
    /**
     * 可选的事件收集钩子（`returnFullInfo` 场景使用）。
     *
     * 在 ctx.report 的基础上额外捕获本次运行会产生的事件，用于：
     *  - run_agent 返回全运行信息（transcript 格式）；
     *  - 与 withoutTraceReport 组合时，trace.* 事件仍能被本地收集，
     *    而不会被"屏蔽 trace.* IPC"兜底一并吞掉。
     *
     * 语义：
     *  - 提供时，原 ctx.report 会被包一层：先调用 sink，再按原有路径处理
     *    （有 traceCtx / isRoot 时照常转发；无 traceCtx 且 isRoot=false 时屏蔽 trace.* IPC）。
     *  - 未提供时全部走既有行为，零侵入。
     */
    traceSink?: (evt: ChatStreamEvent) => void;
    /**
     * 本轮消息的持久化 mode 快照（`"cmd" | null`）。
     *
     * 由 `PacAgent.run` 在**入口处一次计算**（`ctx.mode === "cmd" ? "cmd" : null`），
     * 通过本字段透传到 `executeAgent`，确保下列所有持久化点使用同一个快照：
     *   1. `createAssistantMessageId`——占位 assistant 首次落库；
     *   2. `execution.ts` 中 user save / assistant upsert；
     *   3. `finishRootMessage`——收尾时再次落库；
     *   4. `startRootMessage` 的 `message.start.mode` 事件字段。
     *
     * 之所以需要快照：`ctx` 在经过 `scopeRunnerContext` 包装后，某些实现会对
     * `mode` 字段返回与原始 ctx 不同的值（或中途被改写），若每一步都重新读
     * `ctx.mode` 计算，就会出现「占位阶段写 cmd，收尾阶段覆盖成 null」的
     * 典型事故——正是「通过 message.start 回应的 AI message 没有设置为 cmd」
     * 的根因。
     *
     * 未提供时（如 `runSubAgent` 复用父 state、或外部直接调用 `runWithInputs`
     * 且未传 state），`executeAgent` 会按 `ctx.mode === "cmd"` 现算一次，
     * 保持与旧版一致的行为。
     */
    persistMode?: "cmd" | null;
}

export interface StreamResult {
    text: string;
    usage: unknown;
}

export interface GenerateCallArgs {
    messages: ModelMessage[];
    abortSignal: AbortSignal;
    timeout?: unknown;
    temperature?: number;
    maxOutputTokens?: number;
    toolCallConcurrency?: number;
    strict?: boolean;
}

export interface ToolExecStartEvent {
    toolCall: {
        toolName: string;
        toolCallId: string;
        input: unknown;
    };
}

export interface ToolExecEndEvent {
    toolCall: {
        toolName: string;
        toolCallId: string;
    };
    toolExecutionMs: number;
    toolOutput:
    | { type: "tool-result"; output: unknown }
    | { type: "tool-error"; error: unknown };
}

/**
 * Agent 执行器接口 - 用于打破循环依赖
 *
 * tools.ts 需要调用子 agent，但不应依赖完整的 PacAgent 类型
 */
export interface IAgentExecutor {
    runSubAgent(
        compiled: CompiledPacAgent,
        ctx: IRunnerContext,
        inputs: Record<string, unknown>,
        inheritedDefaults: Record<string, JsonValue>,
        options: RunOptions,
        mcpClients: McpClientCache,
        state: PacRunState,
    ): Promise<string>;
}

/**
 * `executeAgent` 的返回值。
 *
 * 独立于 execution.ts 定义放到本文件，避免：
 *   - `execution.ts ↔ core.ts` 之间因类型 import 造成不必要的互相拖拽
 *     （core.ts 只需按返回类型使用结果，不必连带 import execution.ts 的实现）；
 *   - 未来其它模块（例如 collector / 上层封装）只要类型而不要实现时，
 *     有稳定落点。
 *
 * 当前形状只含 `text` 与 `usage`：
 *   - `text`  —— 最终回复正文（子 agent 会作为工具返回值传递；根 agent 仅
 *                用作 message.end 的 content / finishMessage 的正文）；
 *   - `usage` —— AI SDK v7 原生的 `LanguageModelUsage`，未做内部扁平化，
 *                透传后由 `finishAgentTrace` 写入 trace 节点的 `usage`。
 */
export interface ExecutionResult {
    text: string;
    usage: unknown;
}