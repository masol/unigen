// packages/main/src/libs/mcp/oauth-flow.ts
//
// OAuth 授权码 + PKCE 的本地 loopback 流程。
//
// ── 为什么需要这个文件 ────────────────────────────────────────
//
// 用户点「授权登录」后，OAuth 的完整闭环是：
//   1. 主进程生成本地 loopback 服务器（127.0.0.1 随机端口）；
//   2. 生成 PKCE (code_verifier / code_challenge) + state；
//   3. 构造 authorization URL 交给 renderer，renderer 用
//      `openExternal` 打开系统浏览器；
//   4. 用户在浏览器里完成授权，浏览器重定向回本地 loopback；
//   5. 主进程收到 code，POST 到 token_endpoint 换 access_token；
//   6. renderer 轮询 `oauthPoll`（主进程 API）拿到 token。
//
// ── 为什么不直接使用 openid-client 的 authorizationCodeGrant ──
//
//   因为 catalog 允许直接配置 `authorizationEndpoint` + `tokenEndpoint`
//   （无需 issuer discovery）。openid-client 的 `authorizationCodeGrant`
//   需要一个完整构造的 `Configuration`（含 server metadata）；而
//   `new Configuration(...)` 需要手动填充字段，且依赖 issuer 的语义。
//
//   直接手写 PKCE 流程更简单可控，特别是我们的场景里 "token endpoint
//   就是个 POST + form-urlencoded"。
//
// ── 安全边界 ──────────────────────────────────────────────────
//
//   - loopback 只绑定 127.0.0.1，不对外网暴露；
//   - state 参数校验（防 CSRF）；
//   - PKCE S256 强制；
//   - session 5 分钟超时（超时后自动清理）；
//   - 用户取消 / 组件卸载 → 主动 cleanup loopback。

import { appLife } from "$libs/utils/tapable/applife.js";
import type { OAuthTokenSet } from "$types/shared/env/ask-secret.js";
import Logger from "electron-log/main.js";
import {
    createHash,
    randomBytes,
    randomUUID,
} from "node:crypto";
import {
    createServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from "node:http";

const DEFAULT_CLIENT_ID = "unigen";
const SESSION_TIMEOUT_MS = 5 * 60 * 1000;
const SESSION_RETENTION_MS = 60 * 1000;
const CALLBACK_PATH = "/oauth/callback";

export interface OAuthFlowStartRequest {
    authorizationEndpoint: string;
    tokenEndpoint: string;
    clientId: string;
    scopes?: readonly string[];
    resource?: string;
    authorizationParams?: Readonly<Record<string, string>>;
}

export interface OAuthFlowStartResult {
    sessionId: string;
    authUrl: string;
}

export interface OAuthFlowPollResult {
    sessionId: string;
    status: "pending" | "success" | "error";
    tokens?: OAuthTokenSet;
    message?: string;
}

interface Session {
    id: string;
    request: OAuthFlowStartRequest;
    server: Server;
    redirectUri: string;
    codeVerifier: string;
    state: string;
    status: "pending" | "success" | "error";
    tokens?: OAuthTokenSet;
    message?: string;
    createdAt: number;
    deadline: number;
    cleanupTimer?: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, Session>();

// ─────────────────────────────────────────────────────────────
// 内部工具
// ─────────────────────────────────────────────────────────────

function htmlPage(title: string, body: string): string {
    // 极简内联样式：让用户看到清晰的成功 / 失败提示。
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         max-width: 560px; margin: 80px auto; padding: 0 24px; color: #333; }
  h1 { font-size: 22px; margin-bottom: 16px; }
  p { line-height: 1.6; margin: 8px 0; }
  .hint { margin-top: 24px; color: #666; font-size: 14px; }
</style>
</head>
<body>
<h1>${title}</h1>
${body}
</body>
</html>`;
}

async function closeServer(server: Server): Promise<void> {
    return new Promise<void>((resolve) => {
        try {
            // Node 18.2+：立刻断开所有连接，避免等待 keep-alive。
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (server as any).closeAllConnections?.();
        } catch {
            // ignore
        }
        try {
            server.close(() => resolve());
        } catch {
            resolve();
        }
    });
}

function scheduleCleanup(session: Session, delayMs: number): void {
    if (session.cleanupTimer) {
        clearTimeout(session.cleanupTimer);
    }
    session.cleanupTimer = setTimeout(() => {
        void cleanupSession(session.id);
    }, delayMs);
    // 不阻断 Node.js 进程退出。
    session.cleanupTimer.unref?.();
}

async function cleanupSession(sessionId: string): Promise<void> {
    const s = sessions.get(sessionId);
    if (!s) return;
    sessions.delete(sessionId);
    if (s.cleanupTimer) {
        clearTimeout(s.cleanupTimer);
        s.cleanupTimer = undefined;
    }
    await closeServer(s.server);
}

// ─────────────────────────────────────────────────────────────
// 公共 API
// ─────────────────────────────────────────────────────────────

/**
 * 启动一次 OAuth 授权码 + PKCE 流程。
 *
 * 会：
 *   - 启动一个只绑定 127.0.0.1 的 loopback HTTP 服务器；
 *   - 生成 PKCE (code_verifier / code_challenge) + 随机 state；
 *   - 构造 authorization URL 返回给调用方（renderer 端用 `openExternal` 打开）。
 *
 * 主进程保持 loopback 监听，等待浏览器回调；`oauthPoll` 查询状态。
 */
export async function startOAuthFlow(
    req: OAuthFlowStartRequest,
): Promise<OAuthFlowStartResult> {
    const clientId = req.clientId.trim() || DEFAULT_CLIENT_ID;

    let authorizationEndpointUrl: URL;
    try {
        authorizationEndpointUrl = new URL(req.authorizationEndpoint);
    } catch {
        throw new Error(
            `authorizationEndpoint 不是合法 URL: ${req.authorizationEndpoint}`,
        );
    }
    try {
        // 校验 tokenEndpoint 是合法 URL（延迟到交换时再用；这里只校验）。
        new URL(req.tokenEndpoint);
    } catch {
        throw new Error(
            `tokenEndpoint 不是合法 URL: ${req.tokenEndpoint}`,
        );
    }

    // PKCE: S256
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");
    // state：防 CSRF
    const state = randomBytes(16).toString("hex");

    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
        await closeServer(server);
        throw new Error("无法解析 loopback server 端口");
    }

    const redirectUri = `http://127.0.0.1:${addr.port}${CALLBACK_PATH}`;
    const sessionId = randomUUID();

    const session: Session = {
        id: sessionId,
        request: { ...req, clientId },
        server,
        redirectUri,
        codeVerifier,
        state,
        status: "pending",
        createdAt: Date.now(),
        deadline: Date.now() + SESSION_TIMEOUT_MS,
    };
    sessions.set(sessionId, session);

    // 超时 watchdog：5 分钟后仍 pending → error + 稍后清理。
    const timeoutTimer = setTimeout(() => {
        if (session.status === "pending") {
            session.status = "error";
            session.message = "OAuth 授权超时";
            scheduleCleanup(session, SESSION_RETENTION_MS);
        }
    }, SESSION_TIMEOUT_MS);
    timeoutTimer.unref?.();

    // 监听浏览器回调。
    server.on("request", (reqMsg, res) => {
        void handleCallbackRequest(session, reqMsg, res);
    });

    // 构造 authorization URL。
    const authUrl = new URL(authorizationEndpointUrl.toString());
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    if (req.scopes && req.scopes.length > 0) {
        authUrl.searchParams.set("scope", req.scopes.join(" "));
    }
    if (req.resource) {
        authUrl.searchParams.set("resource", req.resource);
    }
    if (req.authorizationParams) {
        for (const [key, value] of Object.entries(req.authorizationParams)) {
            authUrl.searchParams.set(key, value);
        }
    }

    Logger.info(
        `[MCP][OAuth] 已启动授权流程: session=${sessionId}, ` +
        `redirectUri=${redirectUri}, clientId=${clientId}, ` +
        `authorizationEndpoint=${authorizationEndpointUrl}`,
    );

    return {
        sessionId,
        authUrl: authUrl.toString(),
    };
}

/**
 * 查询某次 OAuth 流程的当前状态。
 *
 *   - pending：尚未拿到 token（用户在浏览器里操作中）；
 *   - success：已拿到 tokens（包含在 result.tokens）；
 *   - error：授权失败 / 超时 / 会话不存在（result.message 说明原因）。
 */
export function pollOAuthFlow(sessionId: string): OAuthFlowPollResult {
    const s = sessions.get(sessionId);

    if (!s) {
        return {
            sessionId,
            status: "error",
            message: "会话不存在或已过期（请重新点击授权登录）",
        };
    }

    if (s.status === "success") {
        return {
            sessionId,
            status: "success",
            tokens: s.tokens,
        };
    }

    if (s.status === "error") {
        return {
            sessionId,
            status: "error",
            message: s.message ?? "OAuth 授权失败",
        };
    }

    if (Date.now() > s.deadline) {
        s.status = "error";
        s.message = "OAuth 授权超时";
        return {
            sessionId,
            status: "error",
            message: s.message,
        };
    }

    return { sessionId, status: "pending" };
}

/**
 * 主动取消某次 OAuth 流程（用户关闭对话框时调用）。
 *
 * 会立刻清理 session 与 loopback server；后续 `oauthPoll` 会得到 error。
 */
export async function cancelOAuthFlow(sessionId: string): Promise<void> {
    const s = sessions.get(sessionId);
    if (!s) return;
    if (s.status === "pending") {
        s.status = "error";
        s.message = "用户取消";
    }
    await cleanupSession(sessionId);
}

// ─────────────────────────────────────────────────────────────
// 回调处理
// ─────────────────────────────────────────────────────────────

async function handleCallbackRequest(
    session: Session,
    req: IncomingMessage,
    res: ServerResponse,
): Promise<void> {
    const hostHeader = req.headers.host ?? "127.0.0.1";
    const url = new URL(req.url ?? "/", `http://${hostHeader}`);

    if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
    }

    const sendHtml = (status: number, title: string, body: string): void => {
        res.writeHead(status, {
            "Content-Type": "text/html; charset=utf-8",
        });
        res.end(htmlPage(title, body));
    };

    if (session.status !== "pending") {
        sendHtml(
            400,
            "授权流程已结束",
            "<p>本次授权已完成或已取消。请关闭本页面并回到应用。</p>",
        );
        return;
    }

    const error = url.searchParams.get("error");
    const errorDescription = url.searchParams.get("error_description");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");

    if (error) {
        const message = errorDescription
            ? `${error}: ${errorDescription}`
            : error;
        session.status = "error";
        session.message = message;
        Logger.warn(`[MCP][OAuth] 授权失败: ${message}`);
        sendHtml(
            400,
            "授权失败",
            `<p>${escapeHtml(message)}</p>` +
            `<p class="hint">请回到应用重试。</p>`,
        );
        scheduleCleanup(session, SESSION_RETENTION_MS);
        return;
    }

    if (state !== session.state) {
        session.status = "error";
        session.message = "state 校验不匹配（可能是 CSRF 或重复回调）";
        Logger.warn(`[MCP][OAuth] state 校验失败`);
        sendHtml(
            400,
            "授权失败",
            `<p>state 参数不匹配。请回到应用重试。</p>`,
        );
        scheduleCleanup(session, SESSION_RETENTION_MS);
        return;
    }

    if (!code) {
        session.status = "error";
        session.message = "回调未携带 code";
        Logger.warn(`[MCP][OAuth] 回调未携带 code`);
        sendHtml(
            400,
            "授权失败",
            `<p>回调未携带授权码。</p><p class="hint">请回到应用重试。</p>`,
        );
        scheduleCleanup(session, SESSION_RETENTION_MS);
        return;
    }

    try {
        const tokens = await exchangeCodeForTokens(session, code);
        session.status = "success";
        session.tokens = tokens;
        Logger.info(
            `[MCP][OAuth] 授权成功: session=${session.id}, ` +
            `expiresAt=${tokens.expiresAt ?? "(无)"}`,
        );
        sendHtml(
            200,
            "授权成功",
            `<p>授权已完成。</p><p class="hint">请关闭本页面，回到应用的对话框中点击「提交」按钮。</p>`,
        );
        scheduleCleanup(session, SESSION_RETENTION_MS);
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        session.status = "error";
        session.message = `token 交换失败: ${message}`;
        Logger.warn(`[MCP][OAuth] token 交换失败: ${message}`);
        sendHtml(
            500,
            "授权失败",
            `<p>Token 交换失败：${escapeHtml(message)}</p>` +
            `<p class="hint">请回到应用重试。</p>`,
        );
        scheduleCleanup(session, SESSION_RETENTION_MS);
    }
}

function escapeHtml(input: string): string {
    return input
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

// ─────────────────────────────────────────────────────────────
// token 交换（OAuth 2.0 authorization code grant）
// ─────────────────────────────────────────────────────────────

async function exchangeCodeForTokens(
    session: Session,
    code: string,
): Promise<OAuthTokenSet> {
    const { tokenEndpoint, clientId } = session.request;

    const body = new URLSearchParams();
    body.set("grant_type", "authorization_code");
    body.set("code", code);
    body.set("code_verifier", session.codeVerifier);
    body.set("client_id", clientId);
    body.set("redirect_uri", session.redirectUri);

    const response = await fetch(tokenEndpoint, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
        },
        body,
    });

    const text = await response.text();
    if (!response.ok) {
        throw new Error(
            `token endpoint 返回 HTTP ${response.status}: ${text.slice(0, 500)}`,
        );
    }

    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
        throw new Error(
            `token endpoint 返回非 JSON 响应: ${text.slice(0, 200)}`,
        );
    }

    const accessToken =
        typeof parsed["access_token"] === "string"
            ? (parsed["access_token"] as string)
            : undefined;

    if (!accessToken) {
        throw new Error("token 响应缺少 access_token 字段");
    }

    const tokens: OAuthTokenSet = { accessToken };

    if (typeof parsed["token_type"] === "string") {
        tokens.tokenType = parsed["token_type"] as string;
    }
    if (typeof parsed["refresh_token"] === "string") {
        tokens.refreshToken = parsed["refresh_token"] as string;
    }
    if (typeof parsed["scope"] === "string") {
        tokens.scope = parsed["scope"] as string;
    }

    const expiresInRaw = parsed["expires_in"];
    const expiresIn =
        typeof expiresInRaw === "number"
            ? expiresInRaw
            : typeof expiresInRaw === "string"
                ? Number(expiresInRaw)
                : Number.NaN;
    if (Number.isFinite(expiresIn) && expiresIn > 0) {
        tokens.expiresAt = Date.now() + expiresIn * 1000;
    }

    return tokens;
}

// ─────────────────────────────────────────────────────────────
// 退出清理
// ─────────────────────────────────────────────────────────────

async function cleanupAllSessions(): Promise<void> {
    const ids = [...sessions.keys()];
    await Promise.all(ids.map((id) => cleanupSession(id)));
}

appLife.beforeQuit.tapPromise("McpOAuthFlow", cleanupAllSessions);