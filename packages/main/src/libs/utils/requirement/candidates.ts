// packages/main/src/libs/utils/requirement/candidates.ts
//
// 候选选择策略：只做“从快照中挑一个可行动项”的决策，不写任何配置。
//
// 结构：
//   - `listLocalCandidates`：同步、无副作用。返回
//       · enabled      —— 已启用 provider 里满足 spec 的模型；
//       · enableDisabled —— 禁用 provider 里满足 spec 的模型。
//   - `listRemoteCandidates`：异步、无副作用。对每个 provider 调用 listModels，
//       按 classify 归类、排除已测项，形成远端候选；候选携带
//       `nextProviderList`（追加新 model、必要时启用 provider）。
//   - `selectModelCandidate`：能力检查路径用，不变。
//
// 落盘（写 models / 写 embed_model）全部由 `simple.ts` / `embedding.ts` 负责。

import { listModels } from "$libs/model/list.js";
import type {
    Model,
    ModelOption,
    ModelTags,
    Provider,
} from "$types/shared/model.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import { classifyModelId } from "./classify.js";
import {
    findAllModels,
    findAnyByRef,
    findAvailableByRef,
    formatModelRef,
    parseModelRef,
    withModelAppended,
    withProviderEnabled,
    type ModelMatch
} from "./provider.js";
import type { ConfigSnapshot } from "./snapshot.js";
import type {
    ModelCandidate,
    SimpleCandidate,
    SimpleSpec,
} from "./types.js";

/** 本地各阶段候选集合。 */
export interface LocalCandidates {
    /** 已启用 provider 中的匹配模型。 */
    enabled: SimpleCandidate[];
    /** 禁用 provider 中的匹配模型（需要启用）。 */
    enableDisabled: SimpleCandidate[];
}

function toEnabledCandidate(match: ModelMatch): SimpleCandidate {
    return {
        modelId: match.model.id,
        configValue: formatModelRef(match.provider.id, match.model.id),
        provider: match.provider,
        model: match.model,
    };
}

function toDisabledCandidate(match: ModelMatch): SimpleCandidate {
    return {
        modelId: match.model.id,
        configValue: formatModelRef(match.provider.id, match.model.id),
        provider: match.provider,
        model: match.model,
        enableProviderId: match.provider.id,
    };
}

/**
 * 生成“本地候选”：
 *   1. 若 `preferredName` 命中的模型在已启用 provider 中，放 enabled 首位；
 *      否则命中禁用 provider 的放 enableDisabled 首位；
 *   2. 再追加所有其它满足 `spec.tag` 的模型，enabled 优先。
 *
 * 返回的候选：
 *   - enabled：provider 已启用，无需改 models；
 *   - enableDisabled：`enableProviderId = provider.id`，落盘时启用该 provider。
 */
export function listLocalCandidates(
    spec: SimpleSpec,
    snap: ConfigSnapshot,
    preferredName: string,
): LocalCandidates {
    const enabled: SimpleCandidate[] = [];
    const enableDisabled: SimpleCandidate[] = [];
    const seen = new Set<string>();

    const push = (
        bucket: SimpleCandidate[],
        match: ModelMatch,
        factory: (m: ModelMatch) => SimpleCandidate,
    ): void => {
        const key = `${match.provider.id}\u0000${match.model.id}`;
        if (seen.has(key)) return;
        seen.add(key);
        bucket.push(factory(match));
    };

    // —— 优先沿用当前配置 —— //
    if (preferredName) {
        const ref = parseModelRef(preferredName);
        if (ref) {
            const preferredMatch =
                findAvailableByRef(snap.providers, ref, [spec.tag]) ??
                findAnyByRef(snap.providers, ref, [spec.tag]);
            if (preferredMatch) {
                if (preferredMatch.provider.disabled) {
                    push(enableDisabled, preferredMatch, toDisabledCandidate);
                } else {
                    push(enabled, preferredMatch, toEnabledCandidate);
                }
            }
        }
    }

    // —— 其余匹配项，enabled 优先 —— //
    const all = findAllModels(snap.providers, [spec.tag]);
    all.sort(
        (a, b) => Number(a.provider.disabled) - Number(b.provider.disabled),
    );
    for (const match of all) {
        if (match.provider.disabled) {
            push(enableDisabled, match, toDisabledCandidate);
        } else {
            push(enabled, match, toEnabledCandidate);
        }
    }

    return { enabled, enableDisabled };
}

/** 供 `listRemoteCandidates` 生成远端候选时的单 provider 结果。 */
interface RemoteProviderResult {
    providerId: string;
    candidates: SimpleCandidate[];
}

/**
 * 对每个 provider 调 listModels 并归类。
 *
 * 规则：
 *   - **允许空 apiKey**：本地 provider（llama.cpp 等）通常无鉴权，
 *     传空字符串直接请求即可；请求失败由本函数捕获并跳过该 provider；
 *   - 拉回的 model id 若经 classify 归类为 `spec.tag`，则成为候选；
 *   - 跳过 `excludedModelKeys` 已包含的项（本地阶段已测过）；
 *   - 跳过该 provider 已在 config 中存在的同 id model（避免与本地阶段重复）；
 *   - 候选携带 `nextProviderList`：追加新 model，必要时启用 provider。
 *
 * 全部 provider 并行发起，单个失败只影响自己。
 */
export async function listRemoteCandidates(
    spec: SimpleSpec,
    snap: ConfigSnapshot,
    excludedModelKeys: ReadonlySet<string>,
): Promise<SimpleCandidate[]> {
    const results = await Promise.allSettled(
        snap.providers.map(async (provider): Promise<RemoteProviderResult> => {
            // 空 apiKey 是合法的：本地 provider 一般无鉴权。
            // 若远端 provider 需要 key 且为空，listModels 会 401，由下方 catch 处理。
            const apiKey = (provider.apiKey ?? "").trim();

            let options: ModelOption[];
            try {
                options = await listModels(provider.baseUrl, apiKey);
            } catch (e) {
                Logger.debug(
                    `[requirement/ensure] listModels 失败（provider=${provider.id}）：${getErrorMessage(e)}`,
                );
                return { providerId: provider.id, candidates: [] };
            }

            const candidates: SimpleCandidate[] = [];
            for (const opt of options) {
                // 1. 能力归类
                if (classifyModelId(opt.id) !== spec.tag) continue;

                // 2. 已尝试过 → 跳过
                const key = `${provider.id}\u0000${opt.id}`;
                if (excludedModelKeys.has(key)) continue;

                // 3. 已在 config 里存在 → 跳过（本地阶段已覆盖）
                if (provider.models.some((m) => m.id === opt.id)) continue;

                const model: Model = {
                    id: opt.id,
                    abilities: [spec.tag],
                };

                // 落盘用的完整 provider 列表：
                //   - 追加 model；
                //   - 若原 provider 被禁用，则同时启用。
                let nextProviderList = withModelAppended(
                    snap.providers,
                    provider.id,
                    model,
                );
                if (provider.disabled) {
                    nextProviderList = withProviderEnabled(
                        nextProviderList,
                        provider.id,
                    );
                }

                // 供 validate 使用的 provider 快照：包含模型、状态已启用。
                const nextProvider: Provider = {
                    ...provider,
                    disabled: false,
                    models: [...provider.models, model],
                };

                candidates.push({
                    modelId: opt.id,
                    configValue: formatModelRef(provider.id, opt.id),
                    provider: nextProvider,
                    model,
                    // 列表本身已经包含启用状态，无需单开 enableProviderId
                    nextProviderList,
                });
            }

            return { providerId: provider.id, candidates };
        }),
    );

    const out: SimpleCandidate[] = [];
    for (const r of results) {
        if (r.status === "fulfilled") {
            out.push(...r.value.candidates);
        } else {
            Logger.debug(
                `[requirement/ensure] listModels 分支异常：${getErrorMessage(r.reason)}`,
            );
        }
    }
    return out;
}

/**
 * 为 `model` 类需求选择候选：启用第一个匹配项所属的 provider。
 *
 * 走到这里时 `checkModel` 已失败，说明所有匹配项都在被禁用的 provider 里。
 */
export function selectModelCandidate(
    snap: ConfigSnapshot,
    needed: readonly ModelTags[],
): ModelCandidate | null {
    const all = findAllModels(snap.providers, needed);
    if (all.length === 0) return null;
    return { enableProviderIds: [all[0].provider.id] };
}