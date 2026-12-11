// packages/main/src/libs/utils/requirement/provider.ts
//
// Provider / Model 的纯查询函数：无副作用、不读 config，输入输出都是普通数据。

import type { Model, ModelTags, Provider } from "$types/shared/model.js";

export interface ModelMatch {
    provider: Provider;
    model: Model;
}

export interface ModelRef {
    /** 原始配置值（已 trim）。 */
    raw: string;
    /** 规范格式中的 provider id；旧版裸模型 id 时缺省。 */
    providerId?: string;
    /** 模型 id（不含 provider 前缀）。 */
    modelId: string;
}

/** 生成配置界面使用的规范模型引用：`::providerID::modelID`。 */
export function formatModelRef(providerId: string, modelId: string): string {
    return `::${providerId}::${modelId}`;
}

/**
 * 解析配置中的模型引用。
 *
 * 兼容两种历史：
 *   - 规范格式：`::providerID::modelID`；
 *   - 旧版自动写入的裸模型 id：`modelID`。
 *
 * 以 `::` 开头但结构不完整的值返回 null，避免误当成裸模型 id 去匹配。
 */
export function parseModelRef(value: string): ModelRef | null {
    const raw = value.trim();
    if (!raw) return null;

    if (!raw.startsWith("::")) {
        return { raw, modelId: raw };
    }

    const rest = raw.slice(2);
    const sep = rest.indexOf("::");
    if (sep <= 0) return null;

    const providerId = rest.slice(0, sep).trim();
    const modelId = rest.slice(sep + 2).trim();
    if (!providerId || !modelId) return null;

    return { raw, providerId, modelId };
}

/** 模型是否覆盖全部所需标签。`needed` 为空时恒为 true。 */
export function modelHasAllTags(model: Model, needed: readonly ModelTags[]): boolean {
    if (needed.length === 0) return true;
    const set = new Set(model.abilities ?? []);
    for (const t of needed) {
        if (!set.has(t)) return false;
    }
    return true;
}

/** 在所有 provider（含 disabled）中查找满足 `abilities` 的模型。 */
export function findAllModels(
    providers: readonly Provider[],
    abilities: readonly ModelTags[],
): ModelMatch[] {
    const out: ModelMatch[] = [];
    for (const p of providers) {
        for (const m of p.models ?? []) {
            if (modelHasAllTags(m, abilities)) out.push({ provider: p, model: m });
        }
    }
    return out;
}

/** 只保留 provider 未禁用的匹配项，供 check 使用。 */
export function findAvailableModels(
    providers: readonly Provider[],
    abilities: readonly ModelTags[],
): ModelMatch[] {
    return findAllModels(providers, abilities).filter((m) => !m.provider.disabled);
}

/** 按引用查找模型，**不限制** provider 是否禁用；供 ensure 的“沿用原配置”路径使用。 */
export function findAnyByRef(
    providers: readonly Provider[],
    ref: ModelRef,
    needed: readonly ModelTags[],
): ModelMatch | null {
    for (const p of providers) {
        if (ref.providerId && p.id !== ref.providerId) continue;
        for (const m of p.models ?? []) {
            if (m.id === ref.modelId && modelHasAllTags(m, needed)) {
                return { provider: p, model: m };
            }
        }
    }
    return null;
}

/** 按引用查找**可用**模型（provider 未禁用且能力匹配）。 */
export function findAvailableByRef(
    providers: readonly Provider[],
    ref: ModelRef,
    needed: readonly ModelTags[],
): ModelMatch | null {
    for (const p of providers) {
        if (p.disabled) continue;
        if (ref.providerId && p.id !== ref.providerId) continue;
        for (const m of p.models ?? []) {
            if (m.id === ref.modelId && modelHasAllTags(m, needed)) {
                return { provider: p, model: m };
            }
        }
    }
    return null;
}

/** 按 id 查找**可用**模型（provider 未禁用且能力匹配）。 */
export function findAvailableById(
    providers: readonly Provider[],
    id: string,
    needed: readonly ModelTags[],
): ModelMatch | null {
    for (const p of providers) {
        if (p.disabled) continue;
        for (const m of p.models ?? []) {
            if (m.id === id && modelHasAllTags(m, needed)) return { provider: p, model: m };
        }
    }
    return null;
}

/** 按 id 查找模型，**不限制** provider 是否禁用；供 ensure 的“沿用原名”路径使用。 */
export function findAnyById(
    providers: readonly Provider[],
    id: string,
    needed: readonly ModelTags[],
): ModelMatch | null {
    for (const p of providers) {
        for (const m of p.models ?? []) {
            if (m.id === id && modelHasAllTags(m, needed)) return { provider: p, model: m };
        }
    }
    return null;
}