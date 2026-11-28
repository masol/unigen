// packages/renderer/src/lib/store/local/msg/transcript.ts
//
// 将单条 ChatMessage 及其 trace 树导出为结构清晰的纯文本 transcript。
// 用途：让其它 AI 或用户离线审查本条消息从思考到最终正文的完整执行过程。
//
// 设计原则：
//   1. 顺序优先：trace 数组原本就是执行顺序，直接顺序输出；层级用
//      序号 (1, 1.1, 1.2) + 缩进双重表达，便于人眼与 LLM 双读。
//   2. 完整时序与用量：startedAt / finishedAt / duration / usage 等
//      界面未必直接呈现的字段全部落出；时间同时给出本地可读格式与
//      epoch，便于下游重建精确时序。
//   3. 分节清晰：头部 / TRACE 区 / MESSAGE CONTENT 区以固定分隔线划分，
//      便于 LLM 做 section 定位与按需裁剪。
//   4. detail 用 `----- [detail begin/end] -----` 标界，不用 code fence
//      （detail 内容本身可能是 Markdown，包含 ``` 会导致反解析歧义）。
//   5. 纯函数、无副作用：不读写 store，易于单测与复用。
//
// 不在此处引入任何 UI / store 运行时依赖；只依赖 chat.types 类型守卫与
// msg/usage 的纯解析工具。

import { hasTraceChildren } from "../chat.guards";
import type { ChatMessage, TraceNode } from "../chat.types";
import { readUsage, type UsageView } from "./usage";

const RULE_HEAVY = "=".repeat(80);
const RULE_LIGHT = "-".repeat(80);
const DETAIL_BEGIN = "----- [detail begin] -----";
const DETAIL_END = "----- [detail end] -----";
const INDENT_UNIT = "  ";

/**
 * 生成完整 transcript 纯文本。
 *
 * 该函数的输出直接进入剪贴板；对外保证：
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
    lines.push(`Streaming  : ${message.streaming ? "yes" : "no"}`);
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
        const usage = readUsage(node.usage);
        if (usage) {
            const usageStr = formatUsage(usage);
            if (usageStr) {
                lines.push(`${indent}  usage     : ${usageStr}`);
            }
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

    // children：递归展开（当前协议只有 agent 节点持有 children）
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

function formatAgent(agent: { name: string; model?: string }): string {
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
 */
function formatUsage(view: UsageView): string | null {
    const parts: string[] = [];
    if (view.total != null) parts.push(`total=${view.total}`);
    if (view.input != null) parts.push(`input=${view.input}`);
    if (view.output != null) parts.push(`output=${view.output}`);
    if (view.noCache != null) parts.push(`no-cache=${view.noCache}`);
    if (view.cacheRead != null) parts.push(`cache-read=${view.cacheRead}`);
    if (view.cacheWrite != null) parts.push(`cache-write=${view.cacheWrite}`);
    if (view.text != null) parts.push(`text=${view.text}`);
    if (view.reasoning != null) parts.push(`reasoning=${view.reasoning}`);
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