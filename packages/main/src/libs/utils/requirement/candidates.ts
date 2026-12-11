// packages/main/src/libs/utils/requirement/candidates.ts
//
// 候选选择策略：只做“从快照中挑一个可行动项”的决策，不写任何配置。

import type { ModelTags } from "$types/shared/model.js";
import {
    findAllModels,
    findAnyByRef,
    findAvailableByRef,
    formatModelRef,
    parseModelRef,
    type ModelMatch,
} from "./provider.js";
import type { ConfigSnapshot } from "./snapshot.js";
import type {
    ModelCandidate,
    SimpleCandidate,
    SimpleSpec,
} from "./types.js";

function toSimpleCandidate(match: ModelMatch): SimpleCandidate {
    return {
        modelId: match.model.id,
        configValue: formatModelRef(match.provider.id, match.model.id),
        provider: match.provider,
        enableProviderId: match.provider.disabled
            ? match.provider.id
            : undefined,
    };
}

/**
 * 为 embedding / rerank 列出候选，按“优先沿用当前配置，其次已启用 provider”排序。
 *
 * `preferredName` 既可能是规范配置值 `::providerID::modelID`，也可能是旧版
 * 裸模型 id；解析后优先沿用。返回顺序即 ensure 的测试顺序：调用方应逐个做
 * 有效性测试，直到找到第一个可用候选。
 */
export function listSimpleCandidates(
    spec: SimpleSpec,
    snap: ConfigSnapshot,
    preferredName: string,
): SimpleCandidate[] {
    const out: SimpleCandidate[] = [];
    const seen = new Set<string>();

    const push = (match: ModelMatch) => {
        const key = `${match.provider.id}\u0000${match.model.id}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push(toSimpleCandidate(match));
    };

    if (preferredName) {
        const ref = parseModelRef(preferredName);
        if (ref) {
            const hit = ref.providerId
                ? findAnyByRef(snap.providers, ref, [spec.tag])
                : (findAvailableByRef(snap.providers, ref, [spec.tag]) ??
                    findAnyByRef(snap.providers, ref, [spec.tag]));
            if (hit) push(hit);
        }
    }

    const all = findAllModels(snap.providers, [spec.tag]);

    // 优先测试已启用的 provider，避免为了一个不可用模型先去改 disabled。
    const ordered = [...all].sort(
        (a, b) => Number(a.provider.disabled) - Number(b.provider.disabled),
    );
    for (const match of ordered) push(match);

    return out;
}

/**
 * 为 embedding / rerank 选择候选。
 *
 * 顺序：
 *   1. 沿用当前配置名（若能在任意 provider 中找到，必要时启用其 provider）；
 *   2. 否则挑第一个具备对应能力标签的模型（优先已启用的 provider）。
 *
 * 注意：本函数只负责“排序后的第一个候选”。需要做有效性测试时请使用
 * `listSimpleCandidates` 逐个尝试。
 */
export function selectSimpleCandidate(
    spec: SimpleSpec,
    snap: ConfigSnapshot,
    preferredName: string,
): SimpleCandidate | null {
    return listSimpleCandidates(spec, snap, preferredName)[0] ?? null;
}

/**
 * 为 `model` 类需求选择候选：启用第一个匹配项所属的 provider。
 *
 * 走到这里时 `checkModel` 已失败，说明所有匹配项都在被禁用的 provider 里；
 * 启用第一个即可让 check 通过。
 */
export function selectModelCandidate(
    snap: ConfigSnapshot,
    needed: readonly ModelTags[],
): ModelCandidate | null {
    const all = findAllModels(snap.providers, needed);
    if (all.length === 0) return null;
    return { enableProviderIds: [all[0].provider.id] };
}