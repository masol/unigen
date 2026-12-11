// packages/main/src/libs/utils/requirement/model.ts
//
// “具备某些能力标签的模型可用”这一需求的 check / ensure。
// 与 embedding / rerank 的差异：本类型不写 configService，只负责启用 provider。

import { configService } from "$libs/store/index.js";
import type { ModelTags } from "$types/shared/model.js";
import Logger from "electron-log/main.js";
import { selectModelCandidate } from "./candidates.js";
import { REQUIRED_PERMISSION } from "./constants.js";
import { ensureWritePermission } from "./permission.js";
import { findAvailableModels } from "./provider.js";
import { snapshotConfig, type ConfigSnapshot } from "./snapshot.js";
import type { CheckResult, EnsureOptions, EnsureResult } from "./types.js";

function checkModelWithSnapshot(
    abilities: readonly ModelTags[],
    snap: ConfigSnapshot,
): CheckResult {
    if (abilities.length === 0) {
        throw new Error("checkModel 需要至少一个能力标签。");
    }

    const hits = findAvailableModels(snap.providers, abilities);
    if (hits.length === 0) {
        return {
            ok: false,
            reason: "missing",
            message: `没有可用的模型同时支持能力：${abilities.join(", ")}。`,
            hint: "添加或启用至少一个具备所需能力标签的模型。",
        };
    }

    return { ok: true };
}

/** 检查是否存在启用且具备全部所需能力的模型。 */
export function checkModel(abilities: readonly ModelTags[]): CheckResult {
    return checkModelWithSnapshot(abilities, snapshotConfig());
}

/**
 * 自动启用具备所需能力的服务商；写入后立即复查。
 *
 * 只在“所有匹配模型都在被禁用的 provider 里”时才会实际写入。
 */
export async function ensureModel(
    abilities: readonly ModelTags[],
    opts: EnsureOptions = {},
): Promise<EnsureResult> {
    const snap = snapshotConfig();
    const first = checkModelWithSnapshot(abilities, snap);
    if (first.ok) return { ok: true };

    const candidate = selectModelCandidate(snap, abilities);
    if (!candidate) {
        Logger.info(
            `[requirement/ensure] 找不到具备能力 [${abilities.join(", ")}] 的模型，留待后续处理。`,
        );
        return { ok: false, reason: "no-candidate", check: first };
    }

    const reason = `自动启用具备能力 [${abilities.join(", ")}] 的服务商：${candidate.enableProviderIds.join(", ")}。`;
    const allowed = await ensureWritePermission(
        opts.permission ?? REQUIRED_PERMISSION,
        reason,
    );
    if (!allowed) {
        return { ok: false, reason: "denied", check: first };
    }

    const svc = configService();
    const ids = new Set(candidate.enableProviderIds);
    const next = svc.get("models").map((p) =>
        ids.has(p.id) ? { ...p, disabled: false } : p,
    );
    svc.set("models", next);
    Logger.info(
        `[requirement/ensure] 启用 provider: ${candidate.enableProviderIds.join(", ")}`,
    );

    const after = checkModel(abilities);
    if (after.ok) return { ok: true };

    return {
        ok: false,
        reason: "error",
        check: after,
        errorMessage: "启用 provider 之后检查仍未通过。",
    };
}