// packages/main/src/libs/utils/requirement/types.ts
//
// check / ensure 的公共类型。
// 刻意不依赖 `types/shared/template/requirement.ts`：本模块只描述
// “某个能力当前是否就绪”以及“自动补齐的结果”，与模板协议解耦。

import type { PermissionLevel } from "$libs/tooldb/tools/permit-util.js";
import type { ModelTags, Provider } from "$types/shared/model.js";

/* ============================================================================
 * 检查结果
 * ========================================================================== */

/** 检查失败的两种事实：未配置 / 配置指向失效。 */
export type CheckFailureReason = "missing" | "not-found";

/** 一次检查的失败详情。 */
export interface CheckFailure {
    ok: false;
    reason: CheckFailureReason;
    /** 可直接展示给用户的失败事实。 */
    message: string;
    /** 修复指引。 */
    hint?: string;
}

/** 单条检查的结果。 */
export type CheckResult = { ok: true } | CheckFailure;

/* ============================================================================
 * 自动补齐结果
 * ========================================================================== */

/**
 * ensure 的失败原因。
 *
 * - `no-candidate`：当前 Provider 列表中找不到可满足的候选；
 * - `denied`：用户拒绝授予写配置权限；
 * - `error`：写入后复查仍未通过，或发生未预期异常。
 */
export type EnsureFailureReason = "no-candidate" | "denied" | "error";

/** `ensureXxx` 的整体结果。 */
export type EnsureResult =
    | { ok: true }
    | {
        ok: false;
        reason: EnsureFailureReason;
        /** 失败时最新一次 check 的结果，便于调用方展示。 */
        check: CheckFailure;
        /** `reason: "error"` 时的原始错误消息。 */
        errorMessage?: string;
    };

/** `ensureXxx` 的可选项。 */
export interface EnsureOptions {
    /** 覆盖写配置所需的权限等级；缺省为 `"config"`。 */
    permission?: PermissionLevel;
}

/* ============================================================================
 * 内部规格
 * ========================================================================== */

/** 需要写配置的简单能力。 */
export type SimpleAction = "embedding" | "rerank";

/** embedding / rerank 的规格：把差异收敛成数据，避免复制逻辑。 */
export interface SimpleSpec {
    action: SimpleAction;
    /** 该能力要求的模型标签。 */
    tag: ModelTags;
    /** 模型名所在的配置键。 */
    configKey: "embed_model" | "rerank_model";
    /** 日志 / 提示用的显示名。 */
    label: string;
}

/** 简单能力的候选：最终要写入配置的模型引用，以及（可选）需要启用的 provider。 */
export interface SimpleCandidate {
    /** 模型 ID（不含 provider 前缀），用于实际创建模型。 */
    modelId: string;
    /** 写入配置的规范值：`::providerID::modelID`。 */
    configValue: string;
    provider: Provider;
    enableProviderId?: string;
}

/** `model` 类需求的候选：需要启用的 provider id 列表。 */
export interface ModelCandidate {
    enableProviderIds: string[];
}

export type LabeledEnsureResult = [label: string, result: EnsureResult];