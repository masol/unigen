// packages/main/src/libs/utils/requirement/simple.ts
//
// 简单能力的通用逻辑：
//   - check 只读；
//   - ensure 按四个阶段尝试候选，并在两处申请 config 权限：
//       ① 阶段 1/2 的“意图确认”（写入 configKey + 必要时启用 provider）；
//       ② 阶段 3 的“追加模型并设为默认”确认（在 validate 之后，避免为明显
//          不可用的模型弹确认）。
//   - 落盘后只做 `checkSimple` 复查；派生状态刷新（embedding 的索引重建 /
//     rerank 的 op 缓存替换）由 `embedding.ts` / `rerank.ts` 在收到 ensureSimple
//     的 ok 后各自 `await refresh()`，本文件不触发 refresh。
//
// 阶段：
//   1. 已启用 provider 中满足能力的模型（validate 通过即 apply）
//   2. 禁用 provider 中满足能力的模型（仅启用 provider，仍走 validate）
//   3. 对每个 provider 调 listModels 补充新模型（validate 通过 → 再申请权限）
//   4. 默认推荐 Provider（百炼）
//
// 并发保护：in-flight Map 必须挂在 globalThis（而非模块级 const）：
//   - 模块级 `new Map()` 在跨 chunk 场景会被复制成多份，embed / rerank 的并发
//     各并入各自的那一份，各自 validate、各自弹窗；
//   - globalThis + Symbol.for 才是进程级单例。

import { configService } from "$libs/store/index.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import {
    listLocalCandidates,
    listRemoteCandidates,
} from "./candidates.js";
import { REQUIRED_PERMISSION } from "./constants.js";
import {
    DEFAULT_PROVIDER_LABEL,
    tryBuildDefaultCandidate,
} from "./default-provider.js";
import { ensureWritePermission } from "./permission.js";
import {
    findAvailableByRef,
    parseModelRef,
} from "./provider.js";
import {
    readSimpleModel,
    snapshotConfig,
    type ConfigSnapshot,
} from "./snapshot.js";
import type {
    CheckFailure,
    CheckResult,
    EnsureOptions,
    EnsureResult,
    SimpleAction,
    SimpleCandidate,
    SimpleSpec,
} from "./types.js";
import { validateSimpleCandidate } from "./validate.js";

/* ============================================================================
 * check
 * ========================================================================== */

function checkSimpleWithSnapshot(
    spec: SimpleSpec,
    snap: ConfigSnapshot,
): CheckResult {
    const configured = readSimpleModel(snap, spec.action);
    if (!configured) {
        return {
            ok: false,
            reason: "missing",
            message: `尚未配置${spec.label}（${spec.configKey} 为空）。`,
            // 搜索模型在「设置 → 搜索配置」页里，不是「设置 → 模型」。
            hint: `在 设置 → 搜索配置 中配置${spec.label}，或通过 ensure 自动补齐。`,
        };
    }

    const ref = parseModelRef(configured);
    if (!ref) {
        return {
            ok: false,
            reason: "not-found",
            message: `${spec.label}配置值「${configured}」格式无效，应为「::providerID::modelID」或旧版模型 ID。`,
            hint: `重新选择一个可用的${spec.label}。`,
        };
    }

    const hit = findAvailableByRef(snap.providers, ref, [spec.tag]);
    if (!hit) {
        return {
            ok: false,
            reason: "not-found",
            message: `${spec.label}「${configured}」在可用的 Provider 中找不到（可能已被删除、所属服务商被禁用，或缺少 ${spec.action} 能力标签）。`,
            hint: `重新选择一个可用的${spec.label}，或启用其所属服务商。`,
        };
    }

    return { ok: true };
}

/** 同步、只读地检查某个简单能力是否就绪。 */
export function checkSimple(spec: SimpleSpec): CheckResult {
    return checkSimpleWithSnapshot(spec, snapshotConfig());
}

/* ============================================================================
 * in-flight 状态（globalThis 单例）
 * ========================================================================== */

const GLOBAL_SIMPLE_ENSURE_KEY = Symbol.for(
    "unigen.requirement.simpleEnsure",
);

interface SimpleEnsureState {
    inFlight: Map<SimpleAction, Promise<EnsureResult>>;
}

function simpleEnsureState(): SimpleEnsureState {
    const g = globalThis as unknown as Record<
        symbol,
        SimpleEnsureState | undefined
    >;
    return (g[GLOBAL_SIMPLE_ENSURE_KEY] ??= { inFlight: new Map() });
}

/**
 * 自动补齐某个简单能力。
 *
 * 并发调用会合并到同一个 in-flight Promise：首个调用负责完整流程，
 * 其余调用只等待结果，避免重复 validate（以及多次弹问）。
 */
export function ensureSimple(
    spec: SimpleSpec,
    opts: EnsureOptions = {},
): Promise<EnsureResult> {
    const state = simpleEnsureState();
    const existing = state.inFlight.get(spec.action);
    if (existing) return existing;

    const task: Promise<EnsureResult> = ensureSimpleInternal(spec, opts).finally(
        () => {
            if (state.inFlight.get(spec.action) === task) {
                state.inFlight.delete(spec.action);
            }
        },
    );

    state.inFlight.set(spec.action, task);
    return task;
}

async function ensureSimpleInternal(
    spec: SimpleSpec,
    opts: EnsureOptions,
): Promise<EnsureResult> {
    const snap = snapshotConfig();
    const first = checkSimpleWithSnapshot(spec, snap);
    if (first.ok) return { ok: true };

    const preferred = readSimpleModel(snap, spec.action);

    // —— 阶段 1 + 2：本地候选 —— //
    // 这两阶段的测试不涉及网络（模型已在 config 中存在），validate 之后再向用户
    // 确认一次即可。
    const local = listLocalCandidates(spec, snap, preferred);
    const testedKeys = new Set<string>();

    // 阶段 1：已启用 provider → validate，通过则申请一次“写入配置”的权限。
    const enabledCandidate = await firstValidated(
        spec,
        local.enabled,
        testedKeys,
    );
    if (enabledCandidate) {
        return applyWithIntentConfirm(spec, enabledCandidate, first, opts);
    }

    // 阶段 2：只启用被禁用的 provider。
    const enableOnly = await firstValidated(
        spec,
        local.enableDisabled.filter((c) => !!c.enableProviderId),
        testedKeys,
    );
    if (enableOnly) {
        return applyWithIntentConfirm(spec, enableOnly, first, opts);
    }

    // —— 阶段 3：listModels 补充新模型 —— //
    // 顺序：先 validate 再申请权限 —— 避免为不可用的模型向用户弹确认。
    const remote = await listRemoteCandidates(spec, snap, testedKeys);
    for (const candidate of remote) {
        testedKeys.add(`${candidate.provider.id}\u0000${candidate.modelId}`);
        if (!(await validateSimpleCandidate(spec, candidate))) continue;

        const ok = await requestIntentPermission(spec, candidate, opts);
        if (!ok) {
            return { ok: false, reason: "denied", check: first };
        }
        // validate 通过后又通过一次权限确认，直接进入落盘。
        return applyWriteConfig(spec, candidate, first);
    }

    // —— 阶段 4：默认推荐 Provider —— //
    if (opts.allowDefaultProvider === false) {
        return { ok: false, reason: "no-candidate", check: first };
    }
    if (!opts.prj) {
        Logger.warn(
            `[requirement/ensure] 找到本地候选失败，将进入「默认推荐 Provider」引导阶段，` +
            `但调用方未提供项目上下文（prj），跳过此阶段并放弃自动补齐。`,
        );
        return {
            ok: false,
            reason: "auth-failed",
            check: first,
            errorMessage: `无项目上下文（prj=null），无法引导用户配置「${DEFAULT_PROVIDER_LABEL}」。`,
        };
    }

    const built = await tryBuildDefaultCandidate(
        spec,
        snap.providers,
        opts.prj,
    );
    if (!built.ok) {
        Logger.info(
            `[requirement/ensure] 默认推荐 Provider 阶段失败：${built.reason} — ${built.message}`,
        );
        if (built.reason === "auth-failed") {
            return {
                ok: false,
                reason: "auth-failed",
                check: first,
                errorMessage: built.message,
            };
        }
        if (built.reason === "list-failed") {
            return {
                ok: false,
                reason: "list-failed",
                check: first,
                errorMessage: built.message,
            };
        }
        return { ok: false, reason: "no-candidate", check: first };
    }

    if (!(await validateSimpleCandidate(spec, built.candidate))) {
        Logger.info(
            `[requirement/ensure] 默认 provider 候选「${built.candidate.modelId}」未通过有效性测试。`,
        );
        return {
            ok: false,
            reason: "no-candidate",
            check: first,
            errorMessage: `「${built.candidate.provider.id}」候选「${built.candidate.modelId}」通过 listModels 但有效性测试未通过。`,
        };
    }
    // 阶段 4 用户已经通过 askSecrets 主动同意，直接落盘。
    return applyWriteConfig(spec, built.candidate, first);
}

/**
 * 逐个 validate 候选，返回第一个通过者；测试过程中把尝试过的 key 加入
 * `testedKeys`，供后续阶段排除重复测试。
 */
async function firstValidated(
    spec: SimpleSpec,
    candidates: readonly SimpleCandidate[],
    testedKeys: Set<string>,
): Promise<SimpleCandidate | null> {
    for (const c of candidates) {
        testedKeys.add(`${c.provider.id}\u0000${c.modelId}`);
        if (await validateSimpleCandidate(spec, c)) {
            return c;
        }
    }
    return null;
}

/* ============================================================================
 * 权限确认
 * ========================================================================== */

/**
 * 阶段 1 / 2：单次权限确认，文案说明具体动作（设置 configKey / 启用 provider）。
 */
async function applyWithIntentConfirm(
    spec: SimpleSpec,
    candidate: SimpleCandidate,
    first: CheckFailure,
    opts: EnsureOptions,
): Promise<EnsureResult> {
    const reason = describeIntentReason(spec, candidate);
    const allowed = await ensureWritePermission(
        opts.permission ?? REQUIRED_PERMISSION,
        reason,
    );
    if (!allowed) {
        Logger.info(
            `[requirement/ensure] 用户拒绝${spec.label}的自动补齐。`,
        );
        return { ok: false, reason: "denied", check: first };
    }
    return applyWriteConfig(spec, candidate, first);
}

/**
 * 阶段 3：为远端候选申请权限。
 *
 * 必须显式告知用户「给哪个服务商、追加哪个模型、设为默认」，否则确认信息
 * 只写「追加候选模型」这种泛泛文案时，用户无法判断这是要动谁。
 */
async function requestIntentPermission(
    spec: SimpleSpec,
    candidate: SimpleCandidate,
    opts: EnsureOptions,
): Promise<boolean> {
    const providerId = candidate.provider.id;
    const modelId = candidate.modelId;
    const reason =
        `自动补齐搜索所需的${spec.label}：` +
        `为服务商「${providerId}」添加模型「${modelId}」，` +
        `并设为默认${spec.label}。` +
        `如需修改，可到「设置 → 搜索配置」中重新选择。`;
    return ensureWritePermission(
        opts.permission ?? REQUIRED_PERMISSION,
        reason,
    );
}

/* ============================================================================
 * 落盘
 * ========================================================================== */

/**
 * 通过 `configService` 便捷方法落盘：
 *   1. 若携带 `nextProviderList` → `replaceProviders`（追加模型 / 追默认 provider）；
 *   2. 否则若携带 `enableProviderId` → `enableProvider`（仅启用）；
 *   3. 去重防抖写 `spec.configKey`；
 *   4. 复查 —— **不触发 refresh**；refresh 由 embedding.ts / rerank.ts 负责。
 */
function applyWriteConfig(
    spec: SimpleSpec,
    candidate: SimpleCandidate,
    first: CheckFailure,
): EnsureResult {
    const svc = configService();

    try {
        if (candidate.nextProviderList) {
            svc.replaceProviders(candidate.nextProviderList);
            Logger.info(
                `[requirement/ensure] 更新 models（候选：${candidate.provider.id}::${candidate.modelId}）`,
            );
        } else if (candidate.enableProviderId) {
            svc.enableProvider(candidate.enableProviderId);
            Logger.info(
                `[requirement/ensure] 启用 provider: ${candidate.enableProviderId}`,
            );
        }

        const current = (svc.get(spec.configKey) ?? "").trim();
        if (current !== candidate.configValue) {
            svc.set(spec.configKey, candidate.configValue);
            Logger.info(
                `[requirement/ensure] 写入 ${spec.configKey} = ${candidate.configValue}`,
            );
        }
    } catch (e) {
        return {
            ok: false,
            reason: "error",
            check: first,
            errorMessage: `写入配置失败：${getErrorMessage(e)}`,
        };
    }

    const after = checkSimple(spec);
    if (after.ok) return { ok: true };

    return {
        ok: false,
        reason: "error",
        check: after,
        errorMessage: "写入配置后检查仍未通过（可能存在并发修改）。",
    };
}

/**
 * 描述即将发生的动作（用于阶段 1 / 2 的权限确认）。
 *
 * 显式点出「哪个服务商」「哪个模型」，避免只写「设为默认嵌入模型」这类
 * 不带主语、不带宾语场景的泛泛确认。
 */
function describeIntentReason(
    spec: SimpleSpec,
    candidate: SimpleCandidate,
): string {
    const providerId = candidate.provider.id;
    const modelId = candidate.modelId;
    const tail = `如需修改，可到「设置 → 搜索配置」中重新选择。`;

    if (candidate.enableProviderId && !candidate.nextProviderList) {
        return (
            `自动补齐搜索所需的${spec.label}：` +
            `启用服务商「${providerId}」，` +
            `并把其中的模型「${modelId}」设为默认${spec.label}。` +
            tail
        );
    }
    return (
        `自动补齐搜索所需的${spec.label}：` +
        `将服务商「${providerId}」的模型「${modelId}」设为默认${spec.label}。` +
        tail
    );
}