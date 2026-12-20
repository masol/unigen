// packages/main/src/libs/utils/requirement/helper.ts
//
// 搜索依赖（embedding / rerank）的编排入口。
//
// 顺序要求（由产品约束）：
//   - embedding 优先，且必须在检索并设置成功之后，才允许设置 rerank；
//   - 因此这里**串行**执行两个 ensure，不使用 `Promise.all`：
//       1) 两者都已就绪 → 直接返回 true；
//       2) 有未就绪 → 先取项目上下文；
//       3) 上下文为 null → 报警并放弃；
//       4) 先 ensureEmbedding，失败则直接返回 false（不再触发 rerank 的弹窗）；
//       5) embedding 成功 → ensureRerank。
//
// 并发调用共用 in-flight Promise，避免同一轮发起两次自动配置。in-flight 状态
// **必须挂在 globalThis**（而非模块级 let / const）：
//   - 跨 chunk 的模块级状态是「每个 chunk 一份」：并发调用来自不同 chunk 时
//     各查各的 in-flight，各弹一次确认、各走一遍流程；
//   - globalThis + Symbol.for 在整条进程内是真正单例。

import { acquireProjectWithNull } from "$libs/project/acquire.js";
import { configService } from "$libs/store/index.js";
import { searchToolsToolName } from "$libs/tooldb/tools/meta-tools/names.js";
import Logger from "electron-log";
import { checkEmbedding, ensureEmbedding } from "./embedding.js";
import { checkRerank, ensureRerank } from "./rerank.js";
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

/* ============================================================================
 * in-flight 状态（globalThis 单例）
 * ========================================================================== */

const GLOBAL_ENSURE_SEARCH_KEY = Symbol.for(
    "unigen.requirement.ensureSearch",
);

interface EnsureSearchState {
    inFlight: Promise<boolean> | null;
}

function ensureSearchState(): EnsureSearchState {
    const g = globalThis as unknown as Record<
        symbol,
        EnsureSearchState | undefined
    >;
    return (g[GLOBAL_ENSURE_SEARCH_KEY] ??= { inFlight: null });
}

/**
 * 确保搜索依赖就绪。
 *
 * 并发调用共用同一个 in-flight Promise，避免多个工具同时触发同一轮
 * embedding / rerank 自动配置与权限请求。
 *
 * 顺序（与产品约束对齐，不使用 `Promise.all`）：
 *   1) 两者都已就绪 → 直接返回 true，无需任何 UI 交互；
 *   2) 需补齐 → 请求项目上下文；
 *   3) **embedding 优先**：先 `ensureEmbedding`，失败则直接返回 false，
 *      不再推进 rerank——避免“embedding 权限弹窗尚在等待，rerank 已
 *      弹出千问 API Key 表单”的并发叠加；
 *   4) embedding 成功 → 再 `ensureRerank`；
 *   5) 两者皆成功 → true。
 */
export function ensureSearch(): Promise<boolean> {
    const state = ensureSearchState();
    if (state.inFlight) return state.inFlight;

    const task: Promise<boolean> = ensureSearchInternal().finally(() => {
        if (state.inFlight === task) state.inFlight = null;
    });

    state.inFlight = task;
    return task;
}

async function ensureSearchInternal(): Promise<boolean> {
    if (configService().get("autoSearchCfg") === false) {
        return true;
    }

    // —— 阶段 0：只读 check —— //
    // 若两者已就绪，无需项目上下文即可返回，不阻塞无 prj 场景。
    const embedCheck = checkEmbedding();
    const rerankCheck = checkRerank();
    if (embedCheck.ok && rerankCheck.ok) {
        return true;
    }

    // —— 阶段 1：需要自动补齐，先获取项目上下文 —— //
    const prj = acquireProjectWithNull();
    if (!prj) {
        Logger.warn(
            `[${searchToolsToolName}] 无项目上下文，跳过 embedding/rerank 自动补齐。` +
            `embed.ok=${embedCheck.ok}；rerank.ok=${rerankCheck.ok}。`,
        );
        return false;
    }

    // —— 阶段 2：串行 ensure（embedding 先行） —— //
    // embedding 是检索主链；失败即终止，不再触发 rerank 的权限/表单。
    const embed = await ensureEmbedding({ prj });
    if (!embed.ok) {
        Logger.warn(
            `[${searchToolsToolName}]:${collectEnsureFailures([["embed", embed]])}`,
        );
        return false;
    }

    // embedding 已落盘并刷新 → 才允许补齐 rerank。
    const rerank = await ensureRerank({ prj });
    if (!rerank.ok) {
        Logger.warn(
            `[${searchToolsToolName}]:${collectEnsureFailures([["rerank", rerank]])}`,
        );
        // embedding 已就绪时向量检索仍可用，rerank 缺失只降低质量分，
        // 不阻断搜索 —— 返回 true。
        return true;
    }

    return true;
}