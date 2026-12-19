// packages/renderer/src/lib/store/local/msg/usage.ts
//
// Trace 节点 usage 字段的通用解析工具。
//
// 服务端 usage 对齐 Vercel AI SDK 的 LanguageModelUsage：
//   { inputTokens, outputTokens, totalTokens,
//     inputTokenDetails:  { noCacheTokens, cacheReadTokens, cacheWriteTokens },
//     outputTokenDetails: { textTokens, reasoningTokens } }
// 旧历史数据可能残留顶层 reasoningTokens / cachedInputTokens，一并兼容。
//
// 通过 unknown 窄化读取，不依赖 ModelUsage 类型是否已同步。
//
// 该模块被多个场景共用：
//   1. TraceNode.svelte —— 渲染 usage 徽章与 tooltip；
//   2. msg/transcript.ts —— 导出标准化的 usage 字段到 transcript 纯文本；
//   3. AssistantMessage.svelte —— 汇总整条 AI 消息 trace 树上全部节点的
//      总 token 消耗（含 tool 内部发起的 LLM 调用）；
//   4. msg/stream.ts —— 把 message.usage（每个 step 的增量）累加到 agent 节点。
//
// 刻意不包含任何 UI 文案（如中文标签、tooltip 组装），保持纯数据层。

import { hasTraceChildren } from "../chat.guards";
import type { ModelUsage, TraceNode } from "../chat.types";

export type UsageView = {
    input?: number;
    output?: number;
    total?: number;
    noCache?: number;
    cacheRead?: number;
    cacheWrite?: number;
    text?: number;
    reasoning?: number;
};

export type TraceUsageSummary = {
    view: UsageView;
    /** 携带 usage 的节点数量（含 agent / tool / 其它 kind），仅用于 tooltip 描述。 */
    usageNodeCount: number;
};

type UsageBag = Record<string, unknown>;

function asBag(v: unknown): UsageBag | undefined {
    return v !== null && typeof v === "object" ? (v as UsageBag) : undefined;
}

function num(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * 将来自协议/数据库的任意 usage 载荷收敛为稳定结构。
 * 无可展示字段时返回 null，避免调用方渲染空徽章/空面板。
 */
export function readUsage(raw: unknown): UsageView | null {
    const u = asBag(raw);
    if (!u) return null;

    const input = num(u.inputTokens);
    const output = num(u.outputTokens);
    const total =
        num(u.totalTokens) ??
        (input != null && output != null ? input + output : (input ?? output));

    const inDet = asBag(u.inputTokenDetails);
    const outDet = asBag(u.outputTokenDetails);

    const view: UsageView = {
        input,
        output,
        total,
        noCache: num(inDet?.noCacheTokens),
        cacheRead: num(inDet?.cacheReadTokens) ?? num(u.cachedInputTokens),
        cacheWrite: num(inDet?.cacheWriteTokens),
        text: num(outDet?.textTokens),
        reasoning: num(outDet?.reasoningTokens) ?? num(u.reasoningTokens),
    };

    const hasAny =
        view.total != null ||
        view.input != null ||
        view.output != null ||
        view.noCache != null ||
        view.cacheRead != null ||
        view.cacheWrite != null ||
        view.text != null ||
        view.reasoning != null;
    return hasAny ? view : null;
}

/**
 * 将单份 usage 累加到 target。
 *
 * 字段按「存在才累加」处理，避免某个源只返回 total、另一个只返回
 * input/output 时被 0 覆盖或丢失。
 */
function mergeUsage(target: UsageView, source: UsageView): void {
    if (source.input != null) {
        target.input = (target.input ?? 0) + source.input;
    }
    if (source.output != null) {
        target.output = (target.output ?? 0) + source.output;
    }
    if (source.total != null) {
        target.total = (target.total ?? 0) + source.total;
    }
    if (source.noCache != null) {
        target.noCache = (target.noCache ?? 0) + source.noCache;
    }
    if (source.cacheRead != null) {
        target.cacheRead = (target.cacheRead ?? 0) + source.cacheRead;
    }
    if (source.cacheWrite != null) {
        target.cacheWrite = (target.cacheWrite ?? 0) + source.cacheWrite;
    }
    if (source.text != null) {
        target.text = (target.text ?? 0) + source.text;
    }
    if (source.reasoning != null) {
        target.reasoning = (target.reasoning ?? 0) + source.reasoning;
    }
}

/**
 * 将两份 ModelUsage 按字段相加，返回新的 ModelUsage。
 *
 * 用途：客户端把 message.usage 事件（每个 step 的增量）累加到 agent node.usage。
 * 若一方缺失/为空，直接返回另一方；双方都无有效字段时返回 undefined。
 *
 * 实现要点：
 * - 借助 readUsage 归一化后相加，覆盖嵌套 details 字段；
 * - 结果序列化回 ModelUsage 结构，保持与原协议对齐，避免下游 readUsage 读到
 *   非期望结构；
 * - 通过调用方的「end.patch.usage 整体替换」语义完成「增量累加 → 最终替换」的
 *   收敛（`trace.end` 里 Object.assign 直接覆盖 usage）。
 */
export function addModelUsage(
    a: ModelUsage | undefined,
    b: ModelUsage | undefined,
): ModelUsage | undefined {
    const va = readUsage(a);
    const vb = readUsage(b);
    if (!va && !vb) return undefined;
    if (!va) return b;
    if (!vb) return a;
    const merged: UsageView = { ...va };
    mergeUsage(merged, vb);
    return usageViewToModelUsage(merged);
}

/**
 * 将扁平化的 UsageView 还原为 ModelUsage（协议结构）。
 * 缺字段不写空值，避免下游 readUsage 兜底时被误认为「存在但为 0」。
 */
function usageViewToModelUsage(view: UsageView): ModelUsage {
    const out: ModelUsage = {};
    if (view.input != null) out.inputTokens = view.input;
    if (view.output != null) out.outputTokens = view.output;
    if (view.total != null) out.totalTokens = view.total;

    const inDet: Record<string, number> = {};
    if (view.noCache != null) inDet.noCacheTokens = view.noCache;
    if (view.cacheRead != null) inDet.cacheReadTokens = view.cacheRead;
    if (view.cacheWrite != null) inDet.cacheWriteTokens = view.cacheWrite;
    if (Object.keys(inDet).length > 0) out.inputTokenDetails = inDet;

    const outDet: Record<string, number> = {};
    if (view.text != null) outDet.textTokens = view.text;
    if (view.reasoning != null) outDet.reasoningTokens = view.reasoning;
    if (Object.keys(outDet).length > 0) out.outputTokenDetails = outDet;

    return out;
}

/**
 * 递归汇总一条消息 trace 树上 **所有** 携带 usage 的节点。
 *
 * 统计口径（重要）：
 * - 任意 `kind` 的节点，只要携带可解析的 usage 即计入 ——
 *   agent 是常规 LLM 调用；tool 内部若自行调用 LLM（典型如 run_cap、
 *   检索型工具）同样会返回 usage，必须纳入；其它 kind 同理，
 *   数据层给出什么就统计什么，UI 不做额外裁剪。
 * - 递归条件使用 `hasTraceChildren`，使得挂在 tool 下的子 agent 被覆盖。
 *   （若未来出现其它可容纳 children 的 kind，应扩展该守卫而非在此硬编码。）
 *
 * 返回 null 表示整棵树没有任何携带 usage 的节点，调用方不应渲染徽章。
 * 注意：返回非 null 不保证 `view.total != null`（极端情况下所有源都只
 * 携带了 cache 明细），是否渲染由调用方按 `total` 判断。
 */
export function sumTraceUsage(
    nodes: TraceNode[] | undefined,
): TraceUsageSummary | null {
    const totalUsage: UsageView = {};
    let usageNodeCount = 0;

    const walk = (list: TraceNode[] | undefined) => {
        if (!Array.isArray(list)) return;

        for (const node of list) {
            if (!node) continue;

            // 通过 asBag 读取原始 usage 字段：类型上 usage 仅声明在 agent
            // 节点，但真实数据里 tool 也可能携带；readUsage 会做运行时校验。
            const view = readUsage(asBag(node)?.usage);
            if (view) {
                mergeUsage(totalUsage, view);
                usageNodeCount += 1;
            }

            if (hasTraceChildren(node) && Array.isArray(node.children)) {
                walk(node.children);
            }
        }
    };

    walk(nodes);

    if (usageNodeCount === 0) return null;

    // 汇总阶段补全 total：若所有源都没有显式 totalTokens、但至少有一个
    // 源提供了 input/output，就用合并后的 input + output 作为总 token。
    // 该规则与 readUsage 对单节点的推导保持一致。
    if (
        totalUsage.total == null &&
        (totalUsage.input != null || totalUsage.output != null)
    ) {
        totalUsage.total = (totalUsage.input ?? 0) + (totalUsage.output ?? 0);
    }

    return { view: totalUsage, usageNodeCount };
}

/**
 * 将 token 数格式化为紧凑形式：1234 → 1.2k，1234567 → 1.2M。
 * 用于 UI 徽章；transcript 导出走原始数字（下游 AI 直接读取更稳）。
 */
export function formatTokens(n?: number): string {
    if (!n) return "0";
    return new Intl.NumberFormat("en-US", {
        notation: "compact",
        compactDisplay: "short",
        maximumFractionDigits: 1,
    }).format(n);
}