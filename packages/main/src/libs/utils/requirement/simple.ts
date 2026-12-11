// packages/main/src/libs/utils/requirement/simple.ts
//
// 简单能力的通用逻辑：check 只读；ensure 写配置后立即复查。
// 通过 `SimpleSpec` 参数化，新增同类能力时只需在 constants 里加一条规格。
//
// 注意：embedding 需要等待索引重建，因此 `ensureEmbedding` 不走本函数；
// 本函数当前服务于 rerank 这类“配置完成即可用”的能力。

import { configService } from "$libs/store/index.js";
import Logger from "electron-log/main.js";
import { listSimpleCandidates } from "./candidates.js";
import { REQUIRED_PERMISSION } from "./constants.js";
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
    CheckResult,
    EnsureOptions,
    EnsureResult,
    SimpleAction,
    SimpleCandidate,
    SimpleSpec,
} from "./types.js";
import { validateSimpleCandidate } from "./validate.js";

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
            hint: `在 设置 → 模型 中配置${spec.label}，或通过 ensure 自动补齐。`,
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

const simpleEnsureInFlight = new Map<SimpleAction, Promise<EnsureResult>>();

/**
 * 自动补齐某个简单能力。
 *
 * 并发调用会合并到同一个 in-flight Promise：首个调用负责 check / 测活 / 请求
 * 权限 / 写配置，其余调用只等待结果，避免同时弹出多个权限对话框。
 *
 * 流程：check → 列候选 → 逐个做有效性测试 → 请求权限 → 写配置 → 立即复查。
 * 写入后不等待配置生效事件：check 只读 configService，设置完成即视为可用。
 */
export function ensureSimple(
    spec: SimpleSpec,
    opts: EnsureOptions = {},
): Promise<EnsureResult> {
    const existing = simpleEnsureInFlight.get(spec.action);
    if (existing) return existing;

    const task: Promise<EnsureResult> = ensureSimpleInternal(spec, opts).finally(() => {
        if (simpleEnsureInFlight.get(spec.action) === task) {
            simpleEnsureInFlight.delete(spec.action);
        }
    });

    simpleEnsureInFlight.set(spec.action, task);
    return task;
}

async function ensureSimpleInternal(
    spec: SimpleSpec,
    opts: EnsureOptions = {},
): Promise<EnsureResult> {
    const snap = snapshotConfig();
    const first = checkSimpleWithSnapshot(spec, snap);
    if (first.ok) return { ok: true };

    const preferred = readSimpleModel(snap, spec.action);
    const candidates = listSimpleCandidates(spec, snap, preferred);

    let candidate: SimpleCandidate | null = null;
    for (const item of candidates) {
        if (await validateSimpleCandidate(spec, item)) {
            candidate = item;
            break;
        }
    }

    if (!candidate) {
        Logger.info(
            `[requirement/ensure] 找不到通过有效性测试的${spec.label}候选，留待后续处理。`,
        );
        return { ok: false, reason: "no-candidate", check: first };
    }

    const reason = candidate.enableProviderId
        ? `自动补齐${spec.label}「${candidate.modelId}」并启用其服务商。`
        : `自动配置${spec.label}为「${candidate.modelId}」。`;
    const allowed = await ensureWritePermission(
        opts.permission ?? REQUIRED_PERMISSION,
        reason,
    );
    if (!allowed) {
        Logger.info(`[requirement/ensure] 用户拒绝${spec.label}的自动补齐。`);
        return { ok: false, reason: "denied", check: first };
    }

    applySimpleCandidate(spec, candidate);

    const after = checkSimple(spec);
    if (after.ok) return { ok: true };

    return {
        ok: false,
        reason: "error",
        check: after,
        errorMessage: "写入配置后检查仍未通过（可能存在并发修改）。",
    };
}

/** 同步写入配置：先启用 provider（如需），再写规范模型引用。 */
export function applySimpleCandidate(
    spec: SimpleSpec,
    candidate: SimpleCandidate,
): void {
    const svc = configService();

    if (candidate.enableProviderId) {
        const next = svc.get("models").map((p) =>
            p.id === candidate.enableProviderId ? { ...p, disabled: false } : p,
        );
        svc.set("models", next);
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
}