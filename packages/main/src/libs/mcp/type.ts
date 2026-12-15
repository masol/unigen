// packages/main/src/libs/mcp/type.ts
import type { Tool } from "ai";

// ─────────────────────────────────────────────────────────────
// 配置 / 工具调用相关类型（模块内定义的）
// ─────────────────────────────────────────────────────────────
//
// 通过 re-export 集中暴露 shared 层的配置与运行时状态类型，
// 让 `route.ts` 等下游从 `./type.js` 一次性拿全 —— 避免下游为了
// 拿到 `McpServiceStats` / `McpProcessPoolStats` 等类型而被迫同时
// import 两个物理路径。

export type {
    McpProcessBroadcastPayload,
    McpProcessCommandInfo,
    McpProcessEventKind,
    McpProcessPoolStats,
    McpServerConfig,
    McpServiceBroadcastPayload,
    McpServiceEventKind,
    McpServiceInfo,
    McpServiceStats
} from "$types/shared/mcp.js";

export interface McpToolCallOptions {
    toolCallId?: string;
    messages?: unknown[];
    abortSignal?: AbortSignal;
}

/**
 * `McpRoute.discoverTools` / `McpConnectionPool.discoverTools` 的调用选项。
 *
 * 用途：
 *   - `ensure.ts` 的"先尝试 → 再收集凭证 → 再重试"循环需要
 *     "先尝试、后打扰"——首次尝试与重试都应在 silent 模式下进行；
 *   - 失败时**不**直接弹 warning toast，由 ensure 在最终失败点显式调用
 *     `notifyMcpWarning`，保证交互顺序是"先修复、填对了就成功；
 *     否则才报警"。
 */
export interface McpDiscoverToolsOptions {
    /**
     * 抑制连接失败时的 warning 提示（toast / 广播）。
     *
     * 语义：
     *   - `true`：首次尝试 / 重试失败时，**不**触发 warning toast；
     *     但连接失败仍会 throw（调用方感知真实结果）；
     *   - 成功时仍广播 `connected`（silent 不抑制成功广播）；
     *   - `autoHealOnConnectFailure` 自愈逻辑**不受影响**
     *     （自愈是后台异步，本身不产生用户可见干扰）；
     *   - 默认 `false`，与旧行为完全一致。
     */
    silent?: boolean;
}

/**
 * MCP 连接租约。
 *
 * - acquire 后连接引用计数 +1；
 * - 调用方必须在 finally 中 release()；
 * - tools 是原始 AI SDK Tool，调用期间连接不会被关闭；
 * - callTool 是带租约的便捷调用，不会重复 acquire。
 *
 * **注意**：这里的 "连接" 仅指 MCP 客户端连接；它所依赖的前置进程
 * 由 `PrerequisitePool` 独立管理，通过 `Entry.prerequisiteLease`
 * 与连接生命周期绑定 —— 租约 release 会触发前置进程池的引用计数
 * 递减，但前置进程实际关闭由它自己的 idle 计时器决定。
 */
export interface McpConnectionLease {
    readonly serverId: string;
    readonly generation: number;
    readonly tools: Readonly<Record<string, Tool>>;
    callTool(
        toolName: string,
        args: unknown,
        options?: McpToolCallOptions,
    ): Promise<unknown>;
    release(): void;
}

/**
 * 工具描述。tool 是稳定包装器：
 * execute 内部会向 McpConnectionPool acquire/release 连接。
 * tooldb 直接把它绑定为 ToolMeta.tool 即可。
 */
export interface McpToolDescriptor {
    serverId: string;
    name: string;
    description: string;
    /**
     * 产生该 descriptor 时对应 MCP server 配置的稳定指纹。
     *
     * 由 `stableStringify(cfg)` 生成，用于 tooldb 持久化后，
     * 启动期跨重启判断"停机期间配置是否变化"。
     */
    configFingerprint?: string;
    tool: Tool;
}

export interface McpServerToolSnapshot {
    serverId: string;
    connected: boolean;
    tools: readonly McpToolDescriptor[];
}

/**
 * 配置对齐结果。
 *
 * - changed：配置新增或变化，需要调用方 discoverTools 后更新 tooldb；
 * - removed：配置删除或从 enabled 变 disabled，需要调用方从 tooldb 移除；
 * - unchanged：配置无变化，无需任何操作。
 */
export interface SetServersResult {
    changed: string[];
    removed: string[];
    unchanged: string[];
}

// ─────────────────────────────────────────────────────────────
// ensure 相关（自动配置）
// ─────────────────────────────────────────────────────────────

/** `McpRoute.ensureTool` / `ensureServer` 的调用选项。 */
export interface McpEnsureOptions {
    /**
     * 触发原因；仅用于日志 / 诊断，不参与行为决策。
     * 约定值："pac.loadExternalTools" / "pac.loadExtraToolIds" /
     *         "pac.materializeTools"。
     */
    reason?: string;
    /** 调用方信号（当前不实际透传安装流程；保留作为未来扩展字段）。 */
    signal?: AbortSignal;
}

/**
 * `McpRoute.ensureTool` 的返回类型（**结构兼容** tooldb.ToolMeta）。
 *
 * 之所以不直接引用 tooldb 的 ToolMeta 类型：
 *   - 避免 mcp 静态依赖 tooldb，切断层间循环；
 *   - 字段与 tooldb 的 MCP 工具约定对齐（`source === "mcp"` / `serverId` /
 *     `tool`），由 local/ensure.ts 静态断言为 ToolMeta 使用。
 *
 * 契约稳定性：
 *   - `tool` 是走连接池的稳定包装器，可跨 idle 超时使用；
 *   - 该对象本身可缓存（不包含连接），但 `tool` 的第一次 `execute` 会触发
 *     一次 lazy connect。
 */
export interface McpToolBinding {
    /** `mcp::<serverId>::<toolName>`；与 tooldb 中 MCP 工具 id 一致。 */
    id: string;
    /** MCP server 暴露的原始工具名。 */
    name: string;
    /** LLM 侧使用的稳定名（用于 toolSet 注册 / 日志）。 */
    llmName: string;
    /** 工具描述；来自 server 上报，可能是空串。 */
    description: string;
    /** 固定为 "mcp"；用于 toolmeta.source 过滤。 */
    source: "mcp";
    /** 来源 serverId。 */
    serverId: string;
    /** 产生 descriptor 时的配置指纹（可透传给 tooldb 持久化）。 */
    configFingerprint?: string;
    /** 走连接池的稳定包装器。 */
    tool: Tool;
}