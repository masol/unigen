// packages/main/src/libs/blueprint/trace-context.ts
//
// 运行期活跃 tool trace 上下文注册表。
//
// 背景：
//   - 普通 subAgent 通过 buildAgentTool → runSubAgent 共享父 state，
//     trace 事件直接挂在父 agentTraceNodeId 下，无需任何注册表；
//   - run_cap 是 tooldb 的普通工具，与父 executeAgent 无调用继承关系，
//     tool.execute 内部调用 PACFunctor.run 启动一个"独立 run"。
//     这会造成两个问题：
//       1) 独立 run 使用 randomUUID() 作为 state.messageId，客户端
//          从未收到 message.start，trace.* 事件按 messageId 查找一律失败；
//       2) 即使客户端能渲染，这些节点也会散落在根层级，看不到
//          "它是被某个 tool 调用触发的"结构关系。
//
// 设计：
//   - 用 toolCallId 作为双方共知的稳定关联键。AI SDK 生成的 toolCallId
//     同时交给 onToolExecutionStart（写在 callbacks.ts）与 tool.execute
//     （由 buildAiTool 透传），双方看到的是同一个值；
//   - 本模块不含任何业务 import，纯数据结构，避免 tooldb 反向依赖 agent/；
//   - 谁注册谁清理：agent/callbacks.ts 在 onToolExecutionStart 中 set，
//     在 onToolExecutionEnd 中 clear。Map 的生命周期与单次 tool 调用一致。
//
// 降级语义（重要）：
//   若 AI SDK / buildAiTool 未把 toolCallId 送进 tool.execute（老版本 SDK、
//   未经 buildAiTool 透传的实现、或第三方 tool 包装器丢弃 opts），
//   lookupActiveToolTrace 返回 undefined。此时 run_cap 走原 run 路径，
//   配合 PacAgent.run 中的 withoutTraceReport 屏蔽 trace.* IPC，
//   保证客户端不再收到"孤立 messageId 的 trace 事件"导致的 node not found 噪音。

export interface TraceContext {
    /** 父 assistant message 的 id；客户端据此定位 message 树 */
    messageId: string;
    /**
     * 父 tool 节点 id（UUID）。子能力内部发出的 trace 事件以它为 parentId，
     * 会挂在 tool 节点下方（客户端 trace.start 支持 tool 作为 parent）。
     */
    parentTraceId: string;
    /**
     * 父 run 是否落库。子能力沿用父值：
     * - true：子 agent 的 trace 与父 subAgent 一致地写入 traces 表，reload 后能恢复；
     * - false：只发实时事件不落库，符合"临时试跑"语义。
     */
    persist: boolean;
}

const registry = new Map<string, TraceContext>();

/** 注册本次 tool 调用的 trace 上下文；重复注册以最后一次为准。 */
export function setActiveToolTrace(toolCallId: string, ctx: TraceContext): void {
    if (!toolCallId) return;
    registry.set(toolCallId, ctx);
}

/** 查询本次 tool 调用的 trace 上下文；未注册时返回 undefined。 */
export function lookupActiveToolTrace(
    toolCallId: string | undefined,
): TraceContext | undefined {
    if (!toolCallId) return undefined;
    return registry.get(toolCallId);
}

/** tool 调用结束后清理，避免 map 无限增长。 */
export function clearActiveToolTrace(toolCallId: string): void {
    if (!toolCallId) return;
    registry.delete(toolCallId);
}