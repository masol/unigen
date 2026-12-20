// packages/main/src/libs/utils/requirement/types.ts
//
// check / ensure 的公共类型。
// 刻意不依赖 `types/shared/template/requirement.ts`：本模块只描述
// “某个能力当前是否就绪”以及“自动补齐的结果”，与模板协议解耦。

import type { IProjectContext } from "$libs/project/type.js";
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
 * - `missing-model`：连候选模型都找不到，也未能通过任何兜底路径补齐；
 * - `no-candidate` ：兼容旧命名，语义同上（保留以对齐历史调用方）；
 * - `denied`       ：用户拒绝授予写配置权限；
 * - `auth-failed`  ：默认引导流程中用户取消 / 拒绝提供 API Key，
 *                    或本进程已因用户"永不再问"禁用该流程；
 * - `list-failed`  ：listModels 调用失败（网络 / 非鉴权类错误等）；
 * - `error`        ：写入后复查仍未通过，或发生未预期异常。
 */
export type EnsureFailureReason =
    | "missing-model"
    | "no-candidate"
    | "denied"
    | "auth-failed"
    | "list-failed"
    | "error";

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
    /**
     * 是否启用「默认推荐便利 Provider」引导流程。
     * 默认开启；对纯离线 / 强管控场景，调用方可传 `false` 关闭，
     * 让 ensure 在阶段 3 失败后直接返回 `no-candidate`。
     */
    allowDefaultProvider?: boolean;
    /**
     * 项目上下文：供 `askSecrets` 等 UI 交互使用。
     *
     * 缺省（`undefined` / `null`）时，若走到「默认推荐 Provider」阶段，
     * 会直接返回 `auth-failed`（不弹出表单）；上层应在进入 ensure
     * 之前先通过 `acquireProjectWithNull()` 解析并传入。
     */
    prj?: IProjectContext | null;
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

/**
 * 简单能力的候选。
 *
 * - 携带完整的 `Model` 对象（可能来自新拉取的 provider，尚未落盘）；
 * - `enableProviderId`：若 provider 原本被禁用，落盘时应启用；
 * - `nextProviderList`：若 provider 列表本身需要变更（拉取补模型 /
 *   追加默认 provider），携带最新的完整列表；`undefined` 表示不替换。
 */
export interface SimpleCandidate {
    /** 模型 ID（不含 provider 前缀）。 */
    modelId: string;
    /** 写入配置的规范值：`::providerID::modelID`。 */
    configValue: string;
    /** 候选 provider 的最新快照（供 validate 使用）。 */
    provider: Provider;
    /** 候选 model 的最新快照。 */
    model: Provider["models"][number];
    /** 若该 provider 原本被禁用，需写入此字段以启用。 */
    enableProviderId?: string;
    /**
     * 若候选来源需要重写整个 `models` 配置项（拉取补模型 / 追加默认 provider），
     * 携带最新的完整列表；`undefined` 表示不需要替换。
     */
    nextProviderList?: Provider[];
}

/** `model` 类需求的候选：需要启用的 provider id 列表。 */
export interface ModelCandidate {
    enableProviderIds: string[];
}

export type LabeledEnsureResult = [label: string, result: EnsureResult];