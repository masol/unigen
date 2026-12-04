// packages/main/src/libs/blueprint/capability/local/agent/transcript.ts
//
// 将单条 ChatMessage 及其 trace 树导出为结构清晰的纯文本 transcript。
// 与 packages/renderer/src/lib/store/local/msg/transcript.ts 同格式；
// 本文件用于 main 进程侧（fullHistory helper / run_agent 全信息返回）。
//
// 维护约定：
//   - 字符串常量、分节顺序、detail 标界（BEGIN/END）与 renderer 版保持一致；
//   - 若 renderer 版格式升级，请同步更新本文件。
//
// 与 renderer 版的差异：
//   - 不依赖 renderer 的 chat.guards / usage 模块，直接内联 hasTraceChildren
//     与 usage 读取逻辑；
//   - 保持纯函数、无副作用、无 store 依赖。
//

import type {
    AgentIdentity,
    ChatMessage,
    ModelUsage,
    TraceAgentNode,
    TraceNode,
    TraceToolNode,
} from "$types/shared/chat.js";

const RULE_HEAVY = "=".repeat(80);
const RULE_LIGHT = "-".repeat(80);
const DETAIL_BEGIN = "----- [detail begin] -----";
const DETAIL_END = "----- [detail end] -----";
const INDENT_UNIT = "  ";

/**
 * 生成完整 transcript 纯文本。
 *
 * 该函数的输出直接进入 LLM / 剪贴板；对外保证：
 * - 不含任何依赖运行时的动态值（除 message 自身状态）；
 * - 结构稳定，即使上游 trace 数组含空节点也能输出而非抛错。
 */
export function buildMessageTranscript(message: ChatMessage): string {
    const lines: string[] = [];

    lines.push(RULE_HEAVY);
    lines.push("AI MESSAGE TRANSCRIPT");
    lines.push(RULE_HEAVY);
    lines.push("");

    appendMessageHeader(lines, message);
    lines.push("");

    lines.push(RULE_LIGHT);
    lines.push("TRACE (execution order)");
    lines.push(RULE_LIGHT);
    lines.push("");

    const traces = message.traces;
    if (!Array.isArray(traces) || traces.length === 0) {
        lines.push("(no trace recorded)");
    } else {
        appendTraceTree(lines, traces, 0, "");
    }

    lines.push("");
    lines.push(RULE_LIGHT);
    lines.push("MESSAGE CONTENT");
    lines.push(RULE_LIGHT);
    lines.push("");
    lines.push(message.content ?? "");
    lines.push("");

    lines.push(RULE_HEAVY);
    lines.push("END OF TRANSCRIPT");
    lines.push(RULE_HEAVY);

    return lines.join("\n");
}

// ── Header ────────────────────────────────────────────────

function appendMessageHeader(lines: string[], message: ChatMessage): void {
    lines.push(`Session ID : ${message.sessionId ?? "—"}`);
    lines.push(`Message ID : ${message.id}`);
    lines.push(`Role       : ${message.role}`);
    lines.push(`Timestamp  : ${formatAbsoluteTime(message.timestamp)}`);
    lines.push(`Is Error   : ${message.isError ? "yes" : "no"}`);

    if (message.agent) {
        lines.push(`Agent      : ${formatAgent(message.agent)}`);
    }
    if (Array.isArray(message.files) && message.files.length > 0) {
        lines.push("Files      :");
        message.files.forEach((f, i) => {
            lines.push(`  [${i + 1}] ${f}`);
        });
    }
}

// ── Trace tree ────────────────────────────────────────────

/**
 * 递归输出一组同级节点。
 *
 * 空行策略：
 * - 顶层/同层相邻节点之间用一个空行分隔；
 * - 每个节点的第一行紧贴前一个节点的最后一行，由 appendTraceNode 自身
 *   的 `children:` 空行段落与 forEach 的 idx>0 分隔处理。
 */
function appendTraceTree(
    lines: string[],
    nodes: TraceNode[],
    depth: number,
    prefix: string,
): void {
    nodes.forEach((node, idx) => {
        if (!node) return; // 防御：极端场景下 traces 数组可能夹带 undefined
        if (idx > 0) lines.push("");
        const ordinal = prefix ? `${prefix}.${idx + 1}` : `${idx + 1}`;
        appendTraceNode(lines, node, depth, ordinal);
    });
}

function appendTraceNode(
    lines: string[],
    node: TraceNode,
    depth: number,
    ordinal: string,
): void {
    const indent = INDENT_UNIT.repeat(depth);

    // 标题与描述压缩空白，避免内部换行破坏"一个节点一段"的可读性；
    // 完整内容仍可从 detail 或原始 content 获得。
    const rawTitle = node.title ?? "";
    const title =
        rawTitle.replace(/\s+/g, " ").trim() || "(untitled)";

    lines.push(`${indent}[${ordinal}] (${node.kind}) ${title}`);
    lines.push(`${indent}  id        : ${node.id}`);
    lines.push(`${indent}  status    : ${node.status ?? "—"}`);

    if (node.description) {
        const desc = node.description.replace(/\s+/g, " ").trim();
        if (desc) lines.push(`${indent}  description: ${desc}`);
    }

    // agent 节点携带模型身份
    if (node.kind === "agent" && node.agent) {
        lines.push(`${indent}  agent     : ${formatAgent(node.agent)}`);
    }

    // step 节点可携带自定义 RuntimeIcon
    if (node.kind === "step" && node.icon) {
        lines.push(`${indent}  icon      : ${node.icon}`);
    }

    // source 节点可携带外链
    if (node.kind === "source" && node.url) {
        lines.push(`${indent}  url       : ${node.url}`);
    }

    // 时间：startedAt 未必在公开类型上，但历史/新数据常带；用探针读取，
    // 缺失时降级为 "—" 而不抛错。
    const startedAt = readNumberField(node, "startedAt");
    const finishedAt = readNumberField(node, "finishedAt");
    lines.push(`${indent}  started   : ${formatAbsoluteTime(startedAt)}`);
    lines.push(`${indent}  finished  : ${formatAbsoluteTime(finishedAt)}`);
    lines.push(
        `${indent}  duration  : ${formatDuration(startedAt, finishedAt)}`,
    );

    // usage：按现有 UI 惯例仅 agent 节点展示（其它节点即使携带亦不展示，
    // 避免历史数据出现"空 usage 行"）。
    if (node.kind === "agent") {
        const usageStr = formatUsage(node.usage);
        if (usageStr) {
            lines.push(`${indent}  usage     : ${usageStr}`);
        }
    }

    // detail：显式包裹标记，detail 内容按原始行逐行前置缩进，最终可由
    // AI 在 `[detail begin/end]` 之间按原样还原。
    const detail = node.detail;
    if (detail != null && detail.length > 0) {
        lines.push(`${indent}  detail:`);
        lines.push(`${indent}    ${DETAIL_BEGIN}`);
        for (const l of detail.split("\n")) {
            lines.push(`${indent}    ${l}`);
        }
        lines.push(`${indent}    ${DETAIL_END}`);
    }

    // children：递归展开（agent 与 tool 节点均可能持有 children）
    if (
        hasTraceChildren(node) &&
        Array.isArray(node.children) &&
        node.children.length > 0
    ) {
        lines.push(`${indent}  children:`);
        lines.push("");
        appendTraceTree(lines, node.children, depth + 1, ordinal);
    }
}

// ── Format helpers ────────────────────────────────────────

function formatAgent(agent: AgentIdentity): string {
    return agent.model ? `${agent.name} (${agent.model})` : agent.name;
}

function pad2(n: number): string {
    return n < 10 ? `0${n}` : String(n);
}

function pad3(n: number): string {
    if (n < 10) return `00${n}`;
    if (n < 100) return `0${n}`;
    return String(n);
}

/**
 * 将 epoch 毫秒格式化为本地可读时间，并附带原始 epoch 便于机器解析。
 * 缺失/非法时返回 "—"，不抛错。
 */
function formatAbsoluteTime(ts?: number | null): string {
    if (ts == null || !Number.isFinite(ts)) return "—";
    const d = new Date(ts);
    return (
        `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
        ` ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
        `.${pad3(d.getMilliseconds())} (epoch=${ts})`
    );
}

/**
 * 人类友好的时长：<1s 用 ms，<1min 用 s，否则 m+s。
 */
function formatDuration(start?: number, end?: number): string {
    if (start == null || end == null) return "—";
    const ms = Math.max(0, end - start);
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
    const min = Math.floor(ms / 60_000);
    const sec = ((ms % 60_000) / 1000).toFixed(1);
    return `${min}m${sec}s`;
}

/**
 * transcript 里 usage 的单行表达：只输出非空字段。
 * 格式对齐机器解析：`key=value, key=value`。
 *
 * main 侧 ModelUsage 结构直接对齐 Vercel AI SDK v7（嵌套 inputTokenDetails /
 * outputTokenDetails），与 renderer 端的 UsageView 抽象保持最终的字符串一致。
 */
function formatUsage(usage: ModelUsage | undefined): string | null {
    if (!usage || typeof usage !== "object") return null;

    const u = usage as Record<string, unknown>;
    const inputDetails = (u.inputTokenDetails ?? {}) as Record<string, unknown>;
    const outputDetails = (u.outputTokenDetails ?? {}) as Record<string, unknown>;

    const parts: string[] = [];
    if (typeof u.totalTokens === "number") parts.push(`total=${u.totalTokens}`);
    if (typeof u.inputTokens === "number") parts.push(`input=${u.inputTokens}`);
    if (typeof u.outputTokens === "number") parts.push(`output=${u.outputTokens}`);
    if (typeof inputDetails.noCacheTokens === "number") {
        parts.push(`no-cache=${inputDetails.noCacheTokens}`);
    }
    if (typeof inputDetails.cacheReadTokens === "number") {
        parts.push(`cache-read=${inputDetails.cacheReadTokens}`);
    }
    if (typeof inputDetails.cacheWriteTokens === "number") {
        parts.push(`cache-write=${inputDetails.cacheWriteTokens}`);
    }
    if (typeof outputDetails.textTokens === "number") {
        parts.push(`text=${outputDetails.textTokens}`);
    }
    if (typeof outputDetails.reasoningTokens === "number") {
        parts.push(`reasoning=${outputDetails.reasoningTokens}`);
    }
    return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * 从 TraceNode 上读取一个可能未在公开类型里声明的数字字段。
 *
 * 背景：`startedAt` 不同版本可能只保留 `finishedAt`（当前 UI 仅依赖
 * `finishedAt`），故用 readonly 探针防御性读取；缺失或非有限数字返回
 * undefined，由 formatAbsoluteTime / formatDuration 统一降级为 "—"。
 */
function readNumberField(obj: unknown, key: string): number | undefined {
    if (!obj || typeof obj !== "object") return undefined;
    const v = (obj as Record<string, unknown>)[key];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * 判断节点是否可以携带 children。
 *
 * 目前协议：
 *  - agent 节点必有 children；
 *  - tool 节点仅在 tool 内部触发子能力（run_cap 启动的 PAC agent）时才有 children。
 *
 * 其它节点即使携带 children，也不会被递归展示（避免脏数据）。
 *
 * 返回类型谓词而非 boolean：调用方需要据此安全访问 `node.children`。
 * `TraceToolNode.children` 类型上仍可选，调用处保留 `Array.isArray` 缩窄。
 */
function hasTraceChildren(
    node: TraceNode,
): node is TraceAgentNode | TraceToolNode {
    if (node.kind === "agent") return true;
    if (node.kind === "tool") return Array.isArray(node.children);
    return false;
}