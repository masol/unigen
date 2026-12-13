// packages/main/src/libs/mcp/notify.ts
//
// MCP 通知层：所有「面向用户 / 面向 renderer」的广播与 toast 都从这里走。
//
// 设计原则：
//   - **不依赖 `McpRoute`**：连接池、前置进程池都可以直接 import 使用；
//   - 每个函数单一职责、无内部状态：调用方决定何时触发；
//   - 广播使用全量快照（与既有 `mcp-service` 约定一致），
//     丢失或乱序都能由客户端「覆盖刷新」自愈；
//   - 前置进程 / 连接分别使用独立 channel（`mcp-process` / `mcp-service`），
//     payload 不同、订阅方式一致；
//   - **模块求值期只允许出现轻量依赖**：project / UI / store 层一律在
//     `notifyMcpWarning` 内部动态 import。
//
// 为什么最后一条是硬约束：
//   `connection.ts` 静态依赖本文件；若本文件在模块求值期静态依赖
//   `$libs/project/*` / `$libs/utils/ui/toast.js`（其下游会触达
//   `$libs/store` → `$libs/mcp-sync` → `$libs/mcp/index` → `route.ts`），
//   就会形成 `connection → notify → ... → mcp/index → route → connection`
//   的跨层循环。在 ESM 单文件 bundle 中，`route.ts` 的构造函数会在
//   `McpConnectionPool` 类绑定仍为 `undefined` 时执行，表现为
//   `TypeError: McpConnectionPool is not a constructor`。
//
// 与业务层（`McpConnectionPool` / `PrerequisitePool`）的边界：
//   - 池子只负责「什么时候发」；
//   - 本文件只负责「怎么发」；
//   - 不需要 callback / EventEmitter：池子直接 `await notifyMcpWarning(...)`
//     或 `broadcastMcpService(...)`，同步 / 异步语义由调用点决定。

import { broadcast } from "$libs/utils/rpcevt.js";
import type {
    McpProcessBroadcastPayload,
    McpServiceBroadcastPayload,
} from "$types/shared/mcp.js";
import Logger from "electron-log/main.js";

/**
 * `toast` 的第一个参数类型（`IProjectContext`）。
 *
 * 通过 `typeof import(...)` 的**类型位置**推导：编译期会被完全擦除，
 * 不产生运行时 import —— 这正是本文件「求值期不拖入 project / UI 层」
 * 约束的实现方式。
 */
type ToastModule = typeof import("$libs/utils/ui/toast.js");
type ToastProject = Parameters<ToastModule["toast"]>[0];

const TOAST_FROM = "MCP中心";

/** 连接池广播 channel。 */
const SERVICE_BROADCAST_NAME = "mcp-service";
/** 前置进程池广播 channel。 */
const PROCESS_BROADCAST_NAME = "mcp-process";

/**
 * 向用户发送一条 MCP 警告（异步、best-effort）。
 *
 * 行为：
 *   1. 必定落主进程日志（便于离线排查，与是否有活动项目无关）；
 *   2. 尝试拿当前项目上下文；无项目 / 拿不到上下文 → 仅日志；
 *   3. 有活动项目 → 通过 toast 在状态条问题区提示；
 *   4. 全程不抛错：通知失败不得影响调用方的主流程。
 *
 * `source` 可以是 serverId（连接池）或前置命令字符串（进程池）——
 * 只作为日志前缀与 message 文案使用，不做语义解析。
 */
export async function notifyMcpWarning(
    source: string | undefined,
    message: string | undefined,
): Promise<void> {
    if (!message) return;

    const label = source && source.length > 0 ? source : "?";
    Logger.warn(`[MCP] [${label}] ${message}`);

    // warning 属于冷路径；动态 import，避免本模块的纯广播消费者
    // 被拖入 project 层（与 mcp 层"不静态依赖 project"的约定一致）。
    let prj: ToastProject | undefined;
    try {
        const { getRunnerContextWithNull } = await import(
            "$libs/project/controllers/runner.js"
        );
        prj = getRunnerContextWithNull()?.prj;
    } catch (e) {
        Logger.warn(`[MCP] 获取项目上下文失败，跳过 toast:`, e);
        return;
    }

    // 无活动项目 → 不打扰用户（与产品策略一致）。
    if (!prj) return;

    try {
        const { toast } = await import("$libs/utils/ui/toast.js");
        toast(prj, "warning", message, TOAST_FROM);
    } catch (e) {
        Logger.warn(`[MCP] 触发 toast 失败:`, e);
    }
}

/**
 * 广播连接池运行时状态（全量快照）。
 *
 * 渲染进程收到后直接覆盖，不维护增量 diff；
 * 主进程侧的最终状态由 `McpConnectionPool.getStats()` 决定。
 */
export function broadcastMcpService(
    payload: McpServiceBroadcastPayload,
): void {
    try {
        broadcast({ name: SERVICE_BROADCAST_NAME, srcId: -1, payload });
    } catch (e) {
        Logger.warn(`[MCP] 广播 ${SERVICE_BROADCAST_NAME} 失败:`, e);
    }
}

/**
 * 广播前置进程池运行时状态（全量快照）。
 *
 * 与 `broadcastMcpService` 结构对称，唯一差异是 channel 与 payload：
 *   - `mcp-service` → `McpServiceBroadcastPayload`（连接维度）
 *   - `mcp-process` → `McpProcessBroadcastPayload`（本机进程维度）
 *
 * 客户端可以复用同一套订阅逻辑；如需展示进程详情，监听 `mcp-process`。
 */
export function broadcastMcpProcess(
    payload: McpProcessBroadcastPayload,
): void {
    try {
        broadcast({ name: PROCESS_BROADCAST_NAME, srcId: -1, payload });
    } catch (e) {
        Logger.warn(`[MCP] 广播 ${PROCESS_BROADCAST_NAME} 失败:`, e);
    }
}