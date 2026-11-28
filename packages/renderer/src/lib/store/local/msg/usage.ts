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
// 该模块被两个场景共用：
//   1. TraceNode.svelte —— 渲染 usage 徽章与 tooltip；
//   2. msg/transcript.ts —— 导出标准化的 usage 字段到 transcript 纯文本。
//
// 刻意不包含任何 UI 文案（如中文标签、tooltip 组装），保持纯数据层。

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