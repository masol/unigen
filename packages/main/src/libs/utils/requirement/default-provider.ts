// packages/main/src/libs/utils/requirement/default-provider.ts
//
// 「默认推荐 Provider」（百炼）的引导流程。
//
// 职责边界：
//   - 只负责“准备候选”：收集 API Key（askSecrets）、listModels、
//     挑模型、构造 Provider 快照与 `nextProviderList`；
//   - **不 validate、不写配置**：这两步由 ensureSimple 统一调度。
//
// 用户交互（askSecrets）：
//   - 三态语义：
//       accepted  → 取 values[apiKey]；若仍为空按 auth-failed；
//       rejected  → auth-failed（本次不填；下次可能重新询问）；
//       forbidden → auth-failed（“永不再问”；同时写入进程级标记，
//                   本进程内不再询问）；
//   - `prj == null` 时不弹窗，直接 auth-failed；
//   - 若已有 `apiKey` 但 listModels 鉴权失败（401/403），
//     通过 `lastError` 提示用户重新填写。
//
// 进程级状态（forbidden 标记 + askSecrets in-flight）**必须挂在 globalThis**：
//   - 模块级 `let forbiddenApiKeyForAsk = false` 会被跨 chunk 复制成多份；
//     用户点了“永不再问”，另一个 chunk 走到该路径仍会弹表单；
//   - 同理 `askKeyInFlight` 在各 chunk 独立，并发触发会弹两次表单。
//   - 日志中观察到的“同一轮 `[permit]` 与 `[AskSecrets]` 并发叠加 / confirm
//     弹出两次”，根因在此。

import { listModels } from "$libs/model/list.js";
import type { IProjectContext } from "$libs/project/type.js";
import { askSecrets } from "$libs/utils/ui/ask-secret.js";
import type { AskSecretError } from "$types/shared/env/ask-secret.js";
import {
    Model,
    ModelOption,
    Provider,
    ProviderProtocol,
} from "$types/shared/model.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import { classifyModelId } from "./classify.js";
import type { SimpleCandidate, SimpleSpec } from "./types.js";

/** 默认 Provider 的稳定 id，便于 UI / 日志识别。 */
export const DEFAULT_PROVIDER_ID = "__默认推荐百炼__";

/** 默认 Provider 的展示名（日志 / 权限提示中使用）。 */
export const DEFAULT_PROVIDER_LABEL = "默认推荐百炼";

/** 默认 Provider 的基础地址。 */
export const DEFAULT_PROVIDER_BASE_URL =
    "https://dashscope.aliyuncs.com/compatible-mode/v1";

/** 默认 Provider 的协议标识。 */
export const DEFAULT_PROVIDER_PROTOCOL: ProviderProtocol = ProviderProtocol.alibaba;

/** 默认 Provider 的并发上限。 */
export const DEFAULT_PROVIDER_MAX_CONN = 60;

/** 默认 Provider 的 API Key 申请地址。 */
export const DEFAULT_PROVIDER_API_KEY_URL =
    "https://platform.qianwenai.com/home/api-keys";

/** askSecrets 字段名：API Key。 */
const FIELD_API_KEY = "apiKey";

/** askSecrets 请求标识（去重 / 日志 / 埋点；不含敏感值）。 */
const ASK_SECRET_REQ_ID = "requirement.default-provider.api-key";

/**
 * 各能力对应的首选模型 id。
 * listModels 返回结果与首选 id 完全匹配时使用；否则回退到 classify 归类匹配。
 */
const PREFERRED_MODELS: Readonly<Record<string, string>> = {
    embedding: "text-embedding-v4",
    rerank: "qwen3.7-text-rerank",
};

/**
 * listModels 错误到“鉴权失败”的判定。
 * 覆盖 HTTP 401 / 403 类响应，以及常见的 unauthorized / invalid api key 文案。
 */
const AUTH_ERROR_PATTERN =
    /\b(?:401|403)\b|unauthori[sz]ed|invalid.{0,12}api.{0,12}key|api.{0,12}key.{0,12}invalid|forbidden/i;

/**
 * 从模型列表中挑出符合 `spec.tag` 的模型 id。
 *
 * 优先级：
 *   1. PREFERRED_MODELS 中的首选 id；
 *   2. `classifyModelId` 归类为 `spec.tag` 的第一个模型。
 */
export function pickModelForAction(
    options: readonly ModelOption[],
    spec: SimpleSpec,
): string | undefined {
    const preferred = PREFERRED_MODELS[spec.action];
    if (preferred && options.some((o) => o.id === preferred)) {
        return preferred;
    }
    for (const opt of options) {
        if (classifyModelId(opt.id) === spec.tag) return opt.id;
    }
    return undefined;
}

/**
 * 构造 Model 对象：仅写入 requirement 模块关心的字段。
 * 远端 listModels 只返回 id，不足以推断 inctx/outctx/score；
 * 这里只填 `id` 与 `abilities`，其余留空，用户可后续在 UI 里补全。
 */
function buildModel(modelId: string, spec: SimpleSpec): Model {
    return { id: modelId, abilities: [spec.tag] };
}

/* ============================================================================
 * 进程级状态（globalThis 单例）
 *
 * - forbiddenApiKeyForAsk：本进程内不再询问；
 * - askKeyInFlight：并发 askSecrets 合并。
 * 二者必须是进程级单例，否则同一轮多次 ensure（来自不同 chunk）会各持一份：
 * 表单被重复弹出，或“永不再问”在第二次走到该路径时失效。
 * ========================================================================== */

const GLOBAL_DEFAULT_PROVIDER_KEY = Symbol.for(
    "unigen.requirement.defaultProvider",
);

type AskKeyOutcome =
    | { ok: true; apiKey: string }
    | { ok: false; reason: "auth-failed"; message: string };

interface DefaultProviderState {
    forbiddenApiKeyForAsk: boolean;
    askKeyInFlight: Promise<AskKeyOutcome> | null;
}

function defaultProviderState(): DefaultProviderState {
    const g = globalThis as unknown as Record<
        symbol,
        DefaultProviderState | undefined
    >;
    return (g[GLOBAL_DEFAULT_PROVIDER_KEY] ??= {
        forbiddenApiKeyForAsk: false,
        askKeyInFlight: null,
    });
}

/** 供上层（如设置界面）解除 “永不再问”；也供测试重置。 */
export function clearForbiddenApiKeyFlag(): void {
    defaultProviderState().forbiddenApiKeyForAsk = false;
}

async function doAskApiKey(
    spec: SimpleSpec,
    prj: IProjectContext,
    lastError?: AskSecretError,
): Promise<AskKeyOutcome> {
    const result = await askSecrets(prj, {
        id: ASK_SECRET_REQ_ID,
        title: `配置「${DEFAULT_PROVIDER_LABEL}」API Key`,
        description:
            `为了自动补齐搜索所需的${spec.label}，` +
            `需要「${DEFAULT_PROVIDER_LABEL}」的 API Key。` +
            `请在控制台申请后填入下方输入框。`,
        purpose:
            `用于调用百炼模型列表接口，` +
            `自动挑选一个可用的${spec.label}并设为默认。`,
        submitLabel: "保存并使用",
        fields: [
            {
                key: FIELD_API_KEY,
                label: "API Key",
                kind: "password",
                placeholder: "sk-...",
                required: true,
                help: {
                    label: "去获取 API Key",
                    url: DEFAULT_PROVIDER_API_KEY_URL,
                    icon: "key",
                },
                autocomplete: "off",
            },
        ],
        lastError,
    });

    switch (result.status) {
        case "accepted": {
            const apiKey = (result.values[FIELD_API_KEY] ?? "").trim();
            if (!apiKey) {
                return {
                    ok: false,
                    reason: "auth-failed",
                    message: `未填写「${DEFAULT_PROVIDER_LABEL}」的 API Key。`,
                };
            }
            return { ok: true, apiKey };
        }
        case "forbidden": {
            defaultProviderState().forbiddenApiKeyForAsk = true;
            Logger.info(
                `[requirement/ensure] 用户选择不再询问「${DEFAULT_PROVIDER_LABEL}」API Key。`,
            );
            return {
                ok: false,
                reason: "auth-failed",
                message: `用户禁止再次询问「${DEFAULT_PROVIDER_LABEL}」的 API Key。`,
            };
        }
        case "rejected":
        default: {
            return {
                ok: false,
                reason: "auth-failed",
                message: `用户取消了「${DEFAULT_PROVIDER_LABEL}」API Key 的填写。`,
            };
        }
    }
}

async function requestApiKeyOnce(
    spec: SimpleSpec,
    prj: IProjectContext,
    lastError?: AskSecretError,
): Promise<AskKeyOutcome> {
    const state = defaultProviderState();
    if (state.forbiddenApiKeyForAsk) {
        return {
            ok: false,
            reason: "auth-failed",
            message: `用户已禁止再次询问「${DEFAULT_PROVIDER_LABEL}」的 API Key。`,
        };
    }
    if (state.askKeyInFlight) return state.askKeyInFlight;

    const task: Promise<AskKeyOutcome> = doAskApiKey(spec, prj, lastError).finally(
        () => {
            if (state.askKeyInFlight === task) state.askKeyInFlight = null;
        },
    );
    state.askKeyInFlight = task;
    return task;
}

/* ============================================================================
 * listModels 封装（区分“鉴权失败”与“其它错误”）
 * ========================================================================== */

type ListModelsOutcome =
    | { ok: true; options: ModelOption[] }
    | { ok: false; kind: "auth" | "other"; message: string };

async function tryListModels(apiKey: string): Promise<ListModelsOutcome> {
    try {
        const options = await listModels(DEFAULT_PROVIDER_BASE_URL, apiKey);
        return { ok: true, options };
    } catch (e) {
        const message = getErrorMessage(e);
        const kind: "auth" | "other" = AUTH_ERROR_PATTERN.test(message)
            ? "auth"
            : "other";
        return { ok: false, kind, message };
    }
}

/* ============================================================================
 * 主入口
 * ========================================================================== */

export type DefaultCandidateResult =
    | {
        ok: true;
        candidate: SimpleCandidate;
        nextProviderList: Provider[];
    }
    | {
        ok: false;
        reason: "auth-failed" | "list-failed" | "no-candidate";
        message: string;
    };

/**
 * 尝试通过默认推荐 Provider 提供候选。
 *
 * 流程：
 *   1. 若已有 `apiKey`，先尝试 listModels：
 *        - 成功 → finishBuild；
 *        - 其它错误（非鉴权）→ list-failed；
 *        - 鉴权失败 → 记 lastError，转 step 2；
 *   2. `prj == null` → auth-failed（不弹窗）；
 *      否则 askSecrets 收集 API Key；
 *   3. 再次 listModels：
 *        - 成功 → finishBuild；
 *        - 失败 → 按 kind 映射 auth-failed / list-failed。
 *
 * 本函数不写配置、不测试可用性；validate 与落盘由 ensureSimple 完成。
 */
export async function tryBuildDefaultCandidate(
    spec: SimpleSpec,
    currentProviders: readonly Provider[],
    prj: IProjectContext | null,
): Promise<DefaultCandidateResult> {
    const existing = currentProviders.find((p) => p.id === DEFAULT_PROVIDER_ID);
    const existingKey = (existing?.apiKey ?? "").trim();
    let lastError: AskSecretError | undefined;

    // —— 1. 已有 key 时，先用它尝试 listModels —— //
    if (existingKey) {
        const first = await tryListModels(existingKey);
        if (first.ok) {
            return finishBuild(spec, existing, existingKey, first.options, currentProviders);
        }
        if (first.kind === "other") {
            return {
                ok: false,
                reason: "list-failed",
                message: `拉取「${DEFAULT_PROVIDER_LABEL}」模型列表失败：${first.message}`,
            };
        }
        // auth 失败：把失败信息带给 askSecrets，让用户看到“为什么会重新询问”
        lastError = {
            message: `补齐${spec.label}：现有 API Key 校验失败`,
            detail: first.message,
            hint: `请重新填写「${DEFAULT_PROVIDER_LABEL}」的 API Key。`,
        };
    }

    // —— 2. 询问 API Key —— //
    if (!prj) {
        return {
            ok: false,
            reason: "auth-failed",
            message:
                `需要引导用户填写「${DEFAULT_PROVIDER_LABEL}」的 API Key，` +
                `但当前缺少项目上下文（prj=null）。`,
        };
    }
    const asked = await requestApiKeyOnce(spec, prj, lastError);
    if (!asked.ok) {
        return { ok: false, reason: asked.reason, message: asked.message };
    }
    const apiKey = asked.apiKey;

    // —— 3. 再次 listModels —— //
    const second = await tryListModels(apiKey);
    if (!second.ok) {
        if (second.kind === "auth") {
            return {
                ok: false,
                reason: "auth-failed",
                message: `API Key 校验失败：${second.message}`,
            };
        }
        return {
            ok: false,
            reason: "list-failed",
            message: `拉取「${DEFAULT_PROVIDER_LABEL}」模型列表失败：${second.message}`,
        };
    }

    return finishBuild(spec, existing, apiKey, second.options, currentProviders);
}

/* ============================================================================
 * 兜底构造（挑模型 + 组装 provider / candidate）
 * ========================================================================== */

function finishBuild(
    spec: SimpleSpec,
    existing: Provider | undefined,
    apiKey: string,
    options: readonly ModelOption[],
    currentProviders: readonly Provider[],
): DefaultCandidateResult {
    const modelId = pickModelForAction(options, spec);
    if (!modelId) {
        return {
            ok: false,
            reason: "no-candidate",
            message: `「${DEFAULT_PROVIDER_LABEL}」的模型列表中没有可用的 ${spec.label} 模型。`,
        };
    }

    const model: Model = existing
        ? existing.models.find((m) => m.id === modelId) ?? buildModel(modelId, spec)
        : buildModel(modelId, spec);

    const nextProvider: Provider = existing
        ? {
            ...existing,
            protocol: DEFAULT_PROVIDER_PROTOCOL,
            baseUrl: DEFAULT_PROVIDER_BASE_URL,
            apiKey,
            disabled: false,
            models: existing.models.some((m) => m.id === modelId)
                ? existing.models.map((m) => (m.id === modelId ? model : m))
                : [...existing.models, model],
        }
        : {
            id: DEFAULT_PROVIDER_ID,
            protocol: DEFAULT_PROVIDER_PROTOCOL,
            baseUrl: DEFAULT_PROVIDER_BASE_URL,
            apiKey,
            maxConn: DEFAULT_PROVIDER_MAX_CONN,
            models: [model],
        };

    const nextProviderList = existing
        ? currentProviders.map((p) =>
            p.id === DEFAULT_PROVIDER_ID ? nextProvider : p,
        )
        : [...currentProviders, nextProvider];

    const candidate: SimpleCandidate = {
        modelId,
        configValue: `::${nextProvider.id}::${model.id}`,
        // validate / refresh 使用的 provider 快照：已包含新 model、状态为启用
        provider: nextProvider,
        model,
        nextProviderList,
    };

    return { ok: true, candidate, nextProviderList };
}