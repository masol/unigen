import type {
    AuthorizationCodeGrantChecks,
    ClientAuth,
} from 'openid-client';

/**
 * Token endpoint client authentication strategy.
 *
 * Electron desktop apps normally use a public client:
 * { type: 'none' }.
 */
export type OpenIdClientAuth =
    | { type: 'none' }
    | { type: 'client_secret_basic'; clientSecret: string }
    | { type: 'client_secret_post'; clientSecret: string }
    | { type: 'custom'; clientAuth: ClientAuth };

export interface OpenIdClientOptions {
    /** OIDC issuer URL. Discovery is performed against this URL. */
    issuerUrl: string;

    clientId: string;

    /**
     * Defaults to { type: 'none' }.
     *
     * Use client_secret_basic / client_secret_post for confidential clients.
     */
    clientAuth?: OpenIdClientAuth;
}

export interface OpenIdTokenSet {
    /** Issuer returned by OIDC discovery. */
    issuer: string;

    accessToken: string;

    refreshToken?: string;

    idToken?: string;

    tokenType?: string;

    scope?: string;

    /** Epoch milliseconds. Undefined when provider did not return expires_in. */
    expiresAt?: number;

    /** Epoch milliseconds when this token set was received. */
    obtainedAt: number;
}

export type OpenIdTokenGrantRequest =
    | {
        type: 'authorization_code';

        /** The redirect/callback URL received from the authorization server. */
        currentUrl: URL | string;

        checks?: AuthorizationCodeGrantChecks;

        parameters?: Record<string, string>;
    }
    | {
        type: 'refresh_token';
        refreshToken: string;
        parameters?: Record<string, string>;
    }
    | {
        type: 'client_credentials';
        parameters?: Record<string, string>;
    };

export interface GetOpenIdTokensOptions extends OpenIdClientOptions {
    grant: OpenIdTokenGrantRequest;

    /** Injectable for tests. Defaults to Date.now. */
    now?: () => number;
}

export interface EnsureValidOpenIdTokensOptions extends OpenIdClientOptions {
    /**
     * Called when the current token cannot be refreshed:
     * - no refresh_token
     * - access token expired and no refresh_token
     * - refresh failed
     *
     * This should normally perform a fresh authorization-code flow or
     * client-credentials grant.
     */
    reacquire: () => Promise<OpenIdTokenSet>;

    /**
     * Treat a token set without refresh_token as unusable.
     *
     * Defaults to true to match the desired behavior:
     * "上次未返回 refresh_token 则主动重新调用验证".
     *
     * For client_credentials or providers that never return refresh_token,
     * set this to false.
     */
    requireRefreshToken?: boolean;

    /** Clock skew in seconds used by expiry check. Defaults to 30. */
    clockSkewSeconds?: number;

    refreshParameters?: Record<string, string>;

    /** Injectable for tests. Defaults to Date.now. */
    now?: () => number;
}

// ─────────────────────────────────────────────────────────────
// OIDC Discovery: issuer → authorization/token endpoints
// ─────────────────────────────────────────────────────────────

/**
 * 从 issuer URL 通过 discovery 换算得到的两个 OAuth 端点。
 *
 * 设计动机：
 *   catalog 允许用户直接给出 `authorizationEndpoint` + `tokenEndpoint`
 *   （绕过 discovery），也允许只给出 `issuer`。在只给出 issuer 时，
 *   由 `discoverOAuthEndpoints` 换算成这两个字段；换算后，**后续流程
 *   全部使用这两个 endpoint**，不再触碰 issuer。
 */
export interface OAuthEndpoints {
    authorizationEndpoint: string;
    tokenEndpoint: string;
}

export interface DiscoverOAuthEndpointsOptions {
    /**
     * 传给 openid-client 的 clientId（它用于 discovery 的 metadata 校验，
     * 不参与网络鉴权）。缺省为常量 `unigen`。
     */
    clientId?: string;

    /**
     * discovery 超时时间（毫秒）。默认 10000ms。
     * 避免网络异常时拖慢启动 / ensure。
     */
    timeoutMs?: number;

    /**
     * 强制刷新缓存（忽略 TTL）。默认 false —— 内存命中 30 分钟内的结果。
     */
    forceRefresh?: boolean;

    /** 缓存 TTL（毫秒）。默认 30 分钟。0 表示禁用缓存。 */
    cacheTtlMs?: number;
}