// packages/main/src/libs/utils/ui/ask-secret.ts
//
// 通用“凭证 / 连接信息收集”入口。
//
// 设计目标：
//   - 不绑定 MCP：未来其它模块也可以用它收集 API Key、URL、OAuth 授权等；
//   - 一次请求可以包含 0..N 个字段；
//   - 支持字段级帮助链接（客户端渲染为“打开浏览器”图标）；
//   - 支持 OAuth：调用方传入 issuer / clientId / scopes 等，UI 侧调用已接入的
//     OAuth 库，成功后返回 access token；
//   - 三态返回：
//        accepted  ：用户提交；values 为字段值，OAuth 成功时附带 oauth
//        rejected  ：本次取消
//        forbidden ：用户明确“永不再问”；调用方按 forbidden 状态处理
//
// 实现方式：
//   复用 clarify 通道，使用 mode = "ask_secret" 将完整请求序列化到 options[0]。
//   renderer 解码后展示统一表单，并将 AskSecretResult 以 JSON 字符串写回 answer。
//
// 共享策略：
//   - `src/types/shared/env/ask-secret.ts` 只承载 **纯类型**；
//   - 协议常量（ASK_SECRET_CLARIFY_MODE / VERSION）属于 runtime 值，不能跨进程，
//     必须在主进程与 renderer 各自本地定义，并以 shared 中的字面量类型约束其取值。
//
// 接口收敛：
//   - 入参 / 出参统一使用 shared 中的 `AskSecretOptions` / `AskSecretResult`；
//   - 不再引用 `$types/index.js` 中遗留的 `AskSecretsOptions` / `AskSecretsResult`，
//     那是旧口径，已被本入口的多值接口取代。

import type { IProjectContext } from "$libs/project/type.js";
import type {
    AskSecretClarifyMode,
    AskSecretClarifyPayload,
    AskSecretClarifyVersion,
    AskSecretOptions,
    AskSecretResult,
    OAuthTokenSet
} from "$types/shared/env/ask-secret.js";
import Logger from "electron-log/main.js";
import { UI_clarify } from "./clarify.js";

export type {
    AskSecretError,
    AskSecretOptions,
    AskSecretResult,
    OAuthTokenSet,
    SecretField,
    SecretFieldKind,
    SecretLink,
    SecretOAuthRequest
} from "$types/shared/env/ask-secret.js";

/**
 * clarify 通道上的 `ask_secret` 模式标识。
 * 本地 runtime 常量，渲染端有同名本地常量需保持字面量一致。
 */
export const ASK_SECRET_CLARIFY_MODE: AskSecretClarifyMode = "ask_secret";

/** `ask_secret` 载荷版本号，需与渲染端本地常量保持字面量一致。 */
const ASK_SECRET_CLARIFY_VERSION: AskSecretClarifyVersion = 1;

export const FORBIDDEN_SECRET = "##forbidden##" as const;
export type ForbiddenSecret = typeof FORBIDDEN_SECRET;

function encodeAskSecretClarifyPayload(request: AskSecretOptions): string {
    const payload: AskSecretClarifyPayload = {
        type: ASK_SECRET_CLARIFY_MODE,
        version: ASK_SECRET_CLARIFY_VERSION,
        request,
    };
    return JSON.stringify(payload);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value)
        ? value
        : undefined;
}

function parseOAuthTokenSet(value: unknown): OAuthTokenSet | undefined {
    if (!isRecord(value)) return undefined;

    const accessToken = asOptionalString(value.accessToken)?.trim();
    if (!accessToken) return undefined;

    const tokenSet: OAuthTokenSet = { accessToken };

    const tokenType = asOptionalString(value.tokenType);
    if (tokenType) tokenSet.tokenType = tokenType;

    const expiresAt = asOptionalNumber(value.expiresAt);
    if (expiresAt !== undefined) tokenSet.expiresAt = expiresAt;

    const refreshToken = asOptionalString(value.refreshToken);
    if (refreshToken) tokenSet.refreshToken = refreshToken;

    const scope = asOptionalString(value.scope);
    if (scope) tokenSet.scope = scope;

    return tokenSet;
}

function decodeAskSecretResult(raw: string): AskSecretResult {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { status: "rejected" };
    }

    if (!isRecord(parsed)) return { status: "rejected" };

    if (parsed.status === "forbidden") {
        return { status: "forbidden" };
    }

    if (parsed.status !== "accepted" || !isRecord(parsed.values)) {
        return { status: "rejected" };
    }

    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.values)) {
        if (typeof value === "string") {
            values[key] = value;
        }
    }

    const rawOauth = parsed.oauth;
    const oauth = parseOAuthTokenSet(rawOauth);
    if (rawOauth !== undefined && rawOauth !== null && !oauth) {
        return { status: "rejected" };
    }

    return oauth
        ? { status: "accepted", values, oauth }
        : { status: "accepted", values };
}

// ─────────────────────────────────────────────────────────────
// 主进程入口
// ─────────────────────────────────────────────────────────────

/**
 * 请求用户填写凭证 / 连接信息。
 *
 * 通过 clarify 通道的 ask_secret 模式与 renderer 通信。
 * 用户取消、关闭、超时或协议解析失败时按 rejected 处理。
 */
export async function askSecrets(
    prj: IProjectContext,
    options: AskSecretOptions,
): Promise<AskSecretResult> {
    try {
        const { user_response } = await UI_clarify.clarify(prj, {
            question: options.title,
            mode: ASK_SECRET_CLARIFY_MODE,
            options: [encodeAskSecretClarifyPayload(options)],
        });

        return decodeAskSecretResult(user_response);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        Logger.error(`[AskSecrets] 收集连接信息失败，按取消处理: ${message}`);
        return { status: "rejected" };
    }
}