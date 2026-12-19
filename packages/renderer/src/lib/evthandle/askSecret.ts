import AskSecretDialog from "$lib/components/dialog/AskSecretDialog.svelte";
import AskSecretOAuthDialog from "$lib/components/dialog/AskSecretOAuthDialog.svelte";
import { dialogStore } from "$lib/store/ui/dialog.svelte";
import { safeApi } from "$lib/utils/api";
import type {
    AskSecretClarifyMode,
    AskSecretClarifyVersion,
    AskSecretDialogResult,
    AskSecretDialogResultAccepted,
    AskSecretDialogResultForbidden,
    AskSecretError,
    AskSecretOptions,
    AskSecretResult,
    OAuthTokenSet,
    SecretField,
    SecretFieldKind,
    SecretLink,
    SecretOAuthRequest,
} from "@app/main/types";

export type {
    AskSecretDialogResult,
    AskSecretDialogResultAccepted,
    AskSecretDialogResultForbidden,
    AskSecretError,
    AskSecretOptions,
    AskSecretResult,
    OAuthTokenSet,
    SecretField,
    SecretFieldKind,
    SecretLink,
    SecretOAuthRequest
};

/**
 * 渲染端本地 runtime 常量。
 *
 * 严禁从 `@app/main/types` 或任何主进程模块中 import runtime 值——
 * 共享层只提供类型；常量必须两端本地各持一份，并靠 shared 字面量类型
 * 做编译期对齐。
 */
export const ASK_SECRET_CLARIFY_MODE: AskSecretClarifyMode = "ask_secret";
const ASK_SECRET_CLARIFY_VERSION: AskSecretClarifyVersion = 1;

export type AskSecretClarifyEvent = {
    question: string;
    uuid: string;
    options?: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
    return typeof value === "boolean" ? value : undefined;
}

function normalizeLink(value: unknown): SecretLink | undefined {
    if (!isRecord(value)) return undefined;

    const label = asString(value.label)?.trim();
    const url = asString(value.url)?.trim();
    if (!label || !url) return undefined;

    const icon =
        value.icon === "external-link" ||
            value.icon === "help" ||
            value.icon === "key"
            ? value.icon
            : undefined;

    return icon ? { label, url, icon } : { label, url };
}

function normalizeField(value: unknown): SecretField | undefined {
    if (!isRecord(value)) return undefined;

    const key = asString(value.key)?.trim();
    const label = asString(value.label)?.trim();
    if (!key || !label) return undefined;

    const kindValue = asString(value.kind);
    const kind: SecretFieldKind =
        kindValue === "password" || kindValue === "url" ? kindValue : "text";

    const required = asBoolean(value.required) ?? true;
    const copyable = asBoolean(value.copyable) ?? true;
    const advanced = asBoolean(value.advanced);

    const field: SecretField = {
        key,
        label,
        kind,
        required,
        copyable,
    };

    const description = asString(value.description);
    if (description !== undefined) field.description = description;

    const placeholder = asString(value.placeholder);
    if (placeholder !== undefined) field.placeholder = placeholder;

    const defaultValue = asString(value.defaultValue);
    if (defaultValue !== undefined) field.defaultValue = defaultValue;

    if (advanced !== undefined) field.advanced = advanced;

    const help = normalizeLink(value.help);
    if (help) field.help = help;

    const autocomplete = asString(value.autocomplete);
    if (autocomplete !== undefined) field.autocomplete = autocomplete;

    return field;
}

function normalizeInitialValues(
    value: unknown,
): Record<string, string> | undefined {
    if (!isRecord(value)) return undefined;

    const out: Record<string, string> = {};
    for (const [key, raw] of Object.entries(value)) {
        if (typeof raw === "string") {
            out[key] = raw;
        }
    }

    return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeLastError(value: unknown): AskSecretError | undefined {
    if (!isRecord(value)) return undefined;

    const message = asString(value.message)?.trim();
    if (!message) return undefined;

    const error: AskSecretError = { message };

    const detail = asString(value.detail);
    if (detail) error.detail = detail;

    const hint = asString(value.hint);
    if (hint) error.hint = hint;

    return error;
}

/**
 * 校验并归一化 OAuth 请求。
 *
 * ✨ 本轮：`authorizationEndpoint` 与 `tokenEndpoint` 成为**核心字段**
 * （必填）；`issuer` 变为**可选**；`clientId` 缺省时保持 optional
 * （主进程 / UI 层会用 `unigen` 兜底）。
 */
function normalizeOAuth(value: unknown): SecretOAuthRequest | undefined {
    if (!isRecord(value)) return undefined;

    const authorizationEndpoint =
        asString(value.authorizationEndpoint)?.trim();
    const tokenEndpoint = asString(value.tokenEndpoint)?.trim();
    if (!authorizationEndpoint || !tokenEndpoint) return undefined;

    const oauth: SecretOAuthRequest = {
        authorizationEndpoint,
        tokenEndpoint,
    };

    const issuer = asString(value.issuer)?.trim();
    if (issuer) oauth.issuer = issuer;

    const clientId = asString(value.clientId)?.trim();
    if (clientId) oauth.clientId = clientId;

    if (Array.isArray(value.scopes)) {
        const scopes = value.scopes.filter(
            (scope): scope is string => typeof scope === "string",
        );
        if (scopes.length > 0) oauth.scopes = scopes;
    }

    const resource = asString(value.resource);
    if (resource !== undefined && resource.length > 0) {
        oauth.resource = resource;
    }

    if (isRecord(value.authorizationParams)) {
        const authorizationParams: Record<string, string> = {};
        for (const [key, param] of Object.entries(value.authorizationParams)) {
            if (typeof param === "string") {
                authorizationParams[key] = param;
            }
        }
        if (Object.keys(authorizationParams).length > 0) {
            oauth.authorizationParams = authorizationParams;
        }
    }

    const acquireUrl = asString(value.acquireUrl);
    if (acquireUrl !== undefined && acquireUrl.length > 0) {
        oauth.acquireUrl = acquireUrl;
    }

    const label = asString(value.label);
    if (label !== undefined) oauth.label = label;

    const description = asString(value.description);
    if (description !== undefined) oauth.description = description;

    const allowManualToken = asBoolean(value.allowManualToken);
    oauth.allowManualToken = allowManualToken ?? true;

    return oauth;
}

function normalizeAskSecretOptions(
    value: unknown,
    fallbackTitle: string,
): AskSecretOptions | null {
    if (!isRecord(value)) return null;

    const title =
        asString(value.title)?.trim() ||
        fallbackTitle.trim() ||
        "填写连接信息";
    const description = asString(value.description) ?? "";

    const options: AskSecretOptions = { title, description };

    const id = asString(value.id);
    if (id) options.id = id;

    const initialValues = normalizeInitialValues(value.initialValues);
    if (initialValues) options.initialValues = initialValues;

    const lastError = normalizeLastError(value.lastError);
    if (lastError) options.lastError = lastError;

    const purpose = asString(value.purpose);
    if (purpose) options.purpose = purpose;

    if (Array.isArray(value.links)) {
        const links = value.links
            .map(normalizeLink)
            .filter((link): link is SecretLink => Boolean(link));
        if (links.length > 0) options.links = links;
    }

    if (Array.isArray(value.fields)) {
        const fields = value.fields
            .map(normalizeField)
            .filter((field): field is SecretField => Boolean(field));
        if (fields.length > 0) options.fields = fields;
    }

    const oauth = normalizeOAuth(value.oauth);
    if (oauth) options.oauth = oauth;

    const submitLabel = asString(value.submitLabel);
    if (submitLabel) options.submitLabel = submitLabel;

    const cancelLabel = asString(value.cancelLabel);
    if (cancelLabel) options.cancelLabel = cancelLabel;

    const forbiddenLabel = asString(value.forbiddenLabel);
    if (forbiddenLabel) options.forbiddenLabel = forbiddenLabel;

    if ((!options.fields || options.fields.length === 0) && !options.oauth) {
        return null;
    }

    return options;
}

function decodeAskSecretRequest(
    question: string,
    options?: string[],
): AskSecretOptions | null {
    const raw = options?.[0];
    if (!raw) return null;

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }

    if (!isRecord(parsed)) return null;

    const hasEnvelope =
        "type" in parsed || "version" in parsed || "request" in parsed;

    if (hasEnvelope) {
        if (
            parsed.type !== ASK_SECRET_CLARIFY_MODE ||
            parsed.version !== ASK_SECRET_CLARIFY_VERSION ||
            !isRecord(parsed.request)
        ) {
            return null;
        }

        return normalizeAskSecretOptions(parsed.request, question);
    }

    return normalizeAskSecretOptions(parsed, question);
}

async function respond(uuid: string, result: AskSecretResult): Promise<void> {
    await safeApi().project.clarify({
        uuid,
        answer: JSON.stringify(result),
    });
}

/**
 * 处理 clarify 通道上的 ask_secret 模式。
 * 由 clarify.ts 的单一 listener 分发调用，不自行注册 evtbus。
 */
export async function handleAskSecretClarify(
    evt: AskSecretClarifyEvent,
): Promise<void> {
    const request = decodeAskSecretRequest(evt.question, evt.options);

    if (!request) {
        await respond(evt.uuid, { status: "rejected" }).catch((error) => {
            console.error("[AskSecret] 回写 clarify 结果失败", error);
        });
        return;
    }

    safeApi()
        .project.notify_user({
            msg: "有连接信息需要您填写。",
            duration: 15000,
        })
        .catch(console.log);

    let result: AskSecretResult = { status: "rejected" };
    try {
        const dialogOptions = {
            size: "xl6",
            closeOnEscape: false,
            persistent: true,
            showCloseButton: true,
        } as const;

        let content: AskSecretDialogResult | null | undefined;
        if (request.oauth) {
            content = await dialogStore.safeShow(
                AskSecretOAuthDialog,
                { request, question: evt.question },
                dialogOptions,
            );
        } else {
            content = await dialogStore.safeShow(
                AskSecretDialog,
                { request, question: evt.question },
                dialogOptions,
            );
        }

        result = content ?? { status: "rejected" };
    } catch (error) {
        console.error("[AskSecret] 展示凭证收集对话框失败，按取消处理", error);
    }

    await respond(evt.uuid, result).catch((error) => {
        console.error("[AskSecret] 回写 clarify 结果失败", error);
    });
}