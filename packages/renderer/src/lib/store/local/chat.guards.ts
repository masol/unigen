// 类型守卫 —— TraceNode discriminated union 的运行时类型收窄工具
//
// 用途：
//   - 在处理 TraceNode 时提供类型安全的属性访问
//   - 避免 `as` 断言的类型不安全
//   - 提供 IDE 自动补全支持

import type {
    TraceAgentNode,
    TraceInputNode,
    TraceNode,
    TraceOutputNode,
    TraceReasoningNode,
    TraceSourceNode,
    TraceStepNode,
    TraceToolNode
} from "./chat.types";

export function isTraceAgentNode(node: TraceNode): node is TraceAgentNode {
    return node.kind === "agent";
}

export function isTraceReasoningNode(
    node: TraceNode,
): node is TraceReasoningNode {
    return node.kind === "reasoning";
}

export function isTraceToolNode(node: TraceNode): node is TraceToolNode {
    return node.kind === "tool";
}

export function isTraceSourceNode(node: TraceNode): node is TraceSourceNode {
    return node.kind === "source";
}

export function isTraceStepNode(node: TraceNode): node is TraceStepNode {
    return node.kind === "step";
}

export function isTraceInputNode(node: TraceNode): node is TraceInputNode {
    return node.kind === "input";
}

export function isTraceOutputNode(node: TraceNode): node is TraceOutputNode {
    return node.kind === "output";
}

/**
 * 判断节点是否为可展开类型（拥有 children 属性）。
 *
 * agent 与 tool 都可能拥有 children：
 * - agent：其内部 input / reasoning / tool / output 等子节点；
 * - tool：当其内部触发了可独立展示的子能力（如 run_cap 启动的 PAC agent）时。
 *
 * 遍历类代码（transcript / recovery / helpers / stream）都通过本守卫判定，
 * 因此扩展 tool 后无需在这些调用点重复判断。
 */
export function hasTraceChildren(
    node: TraceNode,
): node is TraceAgentNode | TraceToolNode {
    return isTraceAgentNode(node) || isTraceToolNode(node);
}