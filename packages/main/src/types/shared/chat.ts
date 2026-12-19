// packages/main/src/types/shared/chat.ts
//
// 聊天领域的共享类型 —— 单一真源
//
// 用途:
//   - 主进程持久化层 (drizzle/chat.ts) 的记录形状
//   - 主进程 → 渲染进程 IPC 流式事件协议
//   - 渲染进程 UI 层的基础类型（叠加纯 UI 态如 streaming）
//
// 引用约定:
//   - 主进程: import type { ... } from "$types/shared/chat.js"
//   - 渲染端: import type { ... } from "$app/shared/chat"
//   - 渲染端只允许 `import type`，不得引入运行时符号
//
// 时间戳约定:
//   统一用 epoch milliseconds (number)。
//   SQLite INTEGER / IPC / dayjs(ms) 全链路兼容，避免字符串时区偏移。
//
// Trace 节点 id 编码约定（单一真源，见 libs/blueprint/capability/local/traceid.ts）:
//   agent       : "agent|<相对路径>"          例: agent|sub/foo
//   builtin工具 : "builtin:<工具id>"          例: builtin:web-search
//   search结果  : "search:<llmName>"          例: search:web_search
//   全局MCP     : "mcp:<serverId>:<工具名>"   例: mcp:brave:search
//   局部MCP     : "mcplocal:<alias>:<工具名>" 例: mcplocal:local:analyze
//   技能工具    : "skill:<工具名>"            例: skill:load_skill
//   通用步骤    : "step:<uuid>"               例: step:550e8400-e29b-41d4-a716-446655440000
//   子调用序号  : 基础id后追加 "#<n>"         例: agent|sub/foo#2（同一agent第2次调用）

/* ───────── Agent identity ───────── */

export type { MessageExtra, SessionPatch, TraceAgentNode, TraceInputNode, TraceNodeKind, TraceOutputNode, TraceReasoningNode, TraceSourceNode, TraceStepNode, TraceToolNode } from "./api/chat.js";

/* ───────── Trace tree ───────── */

import type { AgentIdentity, ModelUsage, TraceNode, TraceStatus } from './api/chat.js';

export type { AgentIdentity, ModelUsage, TraceNode, TraceStatus };

/**
 * Trace 字段增量更新 patch。
 * 不包含 id/kind/parentId/messageId —— 这些不可变。
 * children 不走 patch，由 (id, parentId) 关系天然决定。
 *
 * usage 由 agent 节点在 trace.end 时一次性下发（整体替换语义，
 * 与 Object.assign 合并方式一致）；历史回放时从 TraceNode.usage 读取。
 */
export type TracePatch = Partial<{
    status: TraceStatus;
    title: string;
    description: string;
    detail: string;
    startedAt: number;
    finishedAt: number;
    usage: ModelUsage;
}>;


/* ───────── 持久化记录 ───────── */

/**
 * 聊天会话 (sessions 表)
 */
export type { ChatSession } from "./api/chat.js";

/**
 * 持久化消息 (messages 表)
 *
 * 注意: `traces` 不是列，仅在 getMessage/listMessages 带 withTraces 时附带返回。
 */
export type { ChatMessage } from "./api/chat.js";


/**
 * 新建会话的输入
 */
export interface NewChatSession {
    id?: string;
    title?: string;
    /** 是否视为用户手动指定标题；默认 false */
    titleManual?: boolean;
    /** 不传则取 Date.now() */
    createdAt?: number;
}

/**
 * 新建/更新消息的输入
 * 以 id 幂等：若存在则覆盖主体字段
 */
export type { NewChatMessage } from "./api/chat.js";


/* ───────── 查询参数 ───────── */

export type { ListMessagesParams, ListSessionsParams } from "./api/chat.js";


export interface GetMessageOptions {
    withTraces?: boolean;
}

/* ───────── IPC 流式事件协议 ───────── */

export type MessageStreamEvent =
    | {
        type: "message.start";
        messageId: string;
        /** 所属会话 ID；渲染端可据此感知当前会话上下文 */
        sessionId: string;
        /** 由主进程时钟发出的 epoch ms */
        timestamp: number;
        agent: AgentIdentity;
        /**
         * 本轮消息的持久化 mode 快照。
         *
         * - `"cmd"`：当前运行是一次命令式触发，user 与 assistant 消息均落库为
         *   `mode=cmd`；
         * - `null`：普通对话；
         * - 不传：老客户端 / 老代码路径（等价 `null`，不携带 cmd 语义）。
         *
         * 客户端可据此在 `message.start` 到达时立即把 assistant 消息标记为
         * 「命令响应」，而不必等 `message.end` 后再从 DB 反查——后者在异常
         * 收尾（persist 时序冲突、进程被杀）时可能拿到 null，出现「客户端
         * 显示 user 是 cmd、服务端读到 assistant 不是 cmd」的错位。
         *
         * 该字段由 `PacAgent.run` 在入口基于 `ctx.mode` 计算快照后透传；
         * 详见 `local/agent/types.ts` 的 `RunOptions.persistMode`。
         */
        mode?: "cmd" | null;
    }
    | {
        type: "message.delta";
        messageId: string;
        delta: string;
    }
    | {
        type: "message.end";
        messageId: string;
        /** 可选：主进程最终规范化内容。渲染端优先沿用累积结果 */
        content?: string;
        meta?: Record<string, unknown>;
    }
    | {
        type: "message.error";
        messageId: string;
        error: string;
    }
    /**
     * 每步（一次 LanguageModel 调用结束）上报该步的 usage。
     *
     * - 触发时机：`onLanguageModelCallEnd` 回调内。
     * - 作用域：**所有 agent**（根 / 普通 subAgent / run_cap 独立 run）都会上报，
     *   不再有 `isRoot` 门控。
     *     - 普通 subAgent (`runSubAgent`)：与父 agent **共享** `state`，
     *       因此 `state.messageId` 与父 agent 相同 —— 所有上报的 `message.usage`
     *       都归属于同一条 assistant message，客户端按 `messageId` 累加，
     *       即可得到本轮对话 (含所有子 agent 消耗) 的**总** usage。
     *     - run_cap 独立 run：`state.messageId` 是独立生成的，客户端可能不认识
     *       该 messageId；此时按 messageId 匹配失败，客户端忽略即可（与此前
     *       trace.* 孤儿事件的降级策略一致）。
     *
     * - 客户端使用建议：
     *     - **累计总用量**：按 `messageId` 累加所有 `message.usage` 事件的
     *       `inputTokens` / `outputTokens` / `totalTokens`（及 details 字段），
     *       得到该 message 的全过程消耗。
     *     - **当前上下文占用率**：用**最近一条** `message.usage` 的
     *       `usage.totalTokens / contextLimit`。原因：每 step 的 `inputTokens`
     *       已经反映了**该 step 当下**的 prompt 长度（含历史），因此
     *       `totalTokens` 是"此刻占用多少上下文"的准确度量，而非"累计花费"。
     *       **不要**用"累计值 / contextLimit"来算占用率。
     *     - **逐 step 明细**：保留每次 `message.usage` 原始事件条目
     *       （按到达顺序展示），可用于调试或细粒度视图。
     *     - `stepNumber` 是 **per-agent** 独立计数（每个 executeAgent 实例
     *       从 1 开始），多 agent 场景下不同 agent 间会出现相同 `stepNumber`；
     *       **不可**用于跨 agent 全局编号，客户端按 `messageId` 归组即可。
     *
     * - 兼容性：老客户端忽略此事件即可，不影响此前行为。
     */
    | {
        type: "message.usage";
        messageId: string;
        /**
         * 本 step 所属 agent 的 trace 节点 id（UUID）。
         *
         * 为什么必须携带：
         *   - 同一条 assistant message 下会有多只 agent 各自上报 usage；
         *   - 尤其普通 subAgent 与父 agent **共享同一个 messageId**，仅凭
         *     messageId 客户端无法区分是哪个 agent 的这一 step；
         *   - 携带 traceId 后，客户端可按 agent 维度精准累加 / 展示当前上下文
         *     占用（circular-progress），不会把子的量误加到父身上。
         *
         * 兼容性：
         *   - 缺省（老版本服务端）：客户端跳过 agent 维度更新，只做 message 级
         *     总量（sumTraceUsage 递归求和即可自动得到）；
         *   - 新版本服务端始终携带该字段。
         */
        traceId?: string;
        /** 本步模型调用的 usage（结构对齐 Vercel AI SDK v7 LanguageModelUsage） */
        usage: ModelUsage;
        /**
         * step 序号（per-agent，1-based）。仅作展示辅助；跨 agent 时可能重复，
         * 不要用于全局编号。累积总用量请直接按 messageId 做字段相加。
         */
        stepNumber?: number;
        /**
         * 当前模型上下文窗口大小（tokens，来自 Provider/Model.inctx）。
         *
         * 服务端已查好并在此下发，客户端无需再反查模型配置：
         *   - **当前上下文占用率** = `usage.totalTokens / contextLimit`
         *   - 注意用**最近一条** `message.usage` 计算，而非累计值。
         *
         * 缺失场景：
         *   - 模型未在配置中登记 `inctx` → 服务端会以 1M 兜底并在日志中 warn；
         *   - 老客户端 / 老版本主进程 → 该字段可选，未下发时客户端可 deem 未知跳过 UI。
         */
        contextLimit?: number;
    };

export type TraceStreamEvent =
    | {
        type: "trace.start";
        messageId: string;
        /** 指定则插入到该父节点 children，否则插入消息根 */
        parentId?: string;
        node: TraceNode;
    }
    | {
        type: "trace.update";
        messageId: string;
        nodeId: string;
        /** 增量字段：status / description / finishedAt 等 */
        patch: TracePatch;
    }
    | {
        type: "trace.detail.delta";
        messageId: string;
        nodeId: string;
        delta: string;
    }
    | {
        type: "trace.end";
        messageId: string;
        nodeId: string;
        /** 可选：最终 detail 内容（渲染端优先沿用累积结果） */
        detail?: string;
        patch?: TracePatch;
    };

export type ChatStreamEvent = MessageStreamEvent | TraceStreamEvent;