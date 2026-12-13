import { configService } from "$libs/store/index.js";
import { searchToolsToolName } from "$libs/tooldb/tools/meta-tools/names.js";
import Logger from "electron-log";
import { ensureEmbedding } from "./embedding.js";
import { ensureRerank } from "./rerank.js";
import type { EnsureResult, LabeledEnsureResult } from "./types.js";
type EnsureFailureResult = Extract<EnsureResult, { ok: false }>;

/** 格式化单条失败，给 formatEnsureFailure 用。 */
function formatEnsureFailure(label: string, r: EnsureFailureResult): string {
    const parts = [
        `[${label}]`,
        `reason=${r.reason}`,
        `check.reason=${r.check.reason}`,
        `check.message=${r.check.message}`,
    ];

    if (r.check.hint) {
        parts.push(`check.hint=${r.check.hint}`);
    }
    if (r.errorMessage) {
        parts.push(`errorMessage=${r.errorMessage}`);
    }

    return parts.join("; ");
}

function isLabeledEntries(
    input: LabeledEnsureResult[] | EnsureResult,
): input is LabeledEnsureResult[] {
    return Array.isArray(input);
}

/**
 * 汇总 EnsureResult 的失败信息。
 *
 * - 传入 `[label, result]` 数组时：忽略 `ok: true` 的项，把失败项按 `" | "` 连接；
 * - 传入单个 `EnsureResult` 时：`ok: true` 返回 `""`，否则返回该条失败详情。
 *
 * 全部通过（或无可汇总项）时返回空字符串 `""`，调用方用 `if (msg)` 判断即可，
 * 不需要再逐个检查 `ok`。
 */
export function collectEnsureFailures(entries: LabeledEnsureResult[]): string;
export function collectEnsureFailures(result: EnsureResult, label?: string): string;
export function collectEnsureFailures(
    input: LabeledEnsureResult[] | EnsureResult,
    label = "ensure",
): string {
    if (isLabeledEntries(input)) {
        return input
            .filter(([, r]) => !r.ok)
            .map(([l, r]) => formatEnsureFailure(l, r as EnsureFailureResult))
            .join(" | ");
    }
    return input.ok ? "" : formatEnsureFailure(label, input);
}

let ensureSearchInFlight: Promise<boolean> | null = null;

/**
 * 确保搜索依赖就绪。
 *
 * 并发调用共用同一个 in-flight Promise，避免多个工具同时触发同一轮
 * embedding / rerank 自动配置与权限请求。
 */
export function ensureSearch(): Promise<boolean> {
    if (ensureSearchInFlight) return ensureSearchInFlight;

    const task: Promise<boolean> = ensureSearchInternal().finally(() => {
        if (ensureSearchInFlight === task) {
            ensureSearchInFlight = null;
        }
    });

    ensureSearchInFlight = task;
    return task;
}

async function ensureSearchInternal(): Promise<boolean> {
    if (configService().get("autoSearchCfg") === false) {
        return true;
    }

    const [embed, rerank] = await Promise.all([
        ensureEmbedding(),
        ensureRerank()
    ]);

    const msg = collectEnsureFailures([["embed", embed], ['rerank', rerank]]);
    if (msg) {
        Logger.warn(`[${searchToolsToolName}]:${msg}`);
        return false;
    }
    return true;
}