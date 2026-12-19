import {
    ClientSecretBasic,
    ClientSecretPost,
    None,
    authorizationCodeGrant,
    clientCredentialsGrant,
    discovery,
    refreshTokenGrant,
    type ClientAuth,
    type Configuration,
    type TokenEndpointResponse,
} from 'openid-client';

import type {
    DiscoverOAuthEndpointsOptions,
    EnsureValidOpenIdTokensOptions,
    GetOpenIdTokensOptions,
    OAuthEndpoints,
    OpenIdClientAuth,
    OpenIdClientOptions,
    OpenIdTokenGrantRequest,
    OpenIdTokenSet,
} from './types.js';

const DEFAULT_CLOCK_SKEW_SECONDS = 30;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const DEFAULT_ENDPOINT_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_CLIENT_ID = 'unigen';

/**
 * Acquire a token set for an arbitrary OIDC issuer URL.
 *
 * For Electron authorization-code flow, pass the callback URL as
 * grant.currentUrl after the browser redirect is received.
 */
export async function getOpenIdTokens(
    options: GetOpenIdTokensOptions,
): Promise<OpenIdTokenSet> {
    const config = await getConfiguration(options);
    const response = await requestToken(config, options.grant);

    return tokenResponseToSet(
        response,
        config.serverMetadata().issuer,
        options.now?.() ?? Date.now(),
    );
}

/**
 * Ensure the given token set is usable.
 *
 * Behavior:
 * - valid + refresh_token exists => return as-is.
 * - valid + requireRefreshToken === false => return as-is.
 * - invalid + refresh_token exists => refresh.
 * - refresh fails / no refresh_token => call options.reacquire().
 */
export async function ensureValidOpenIdTokens(
    tokenSet: OpenIdTokenSet | null | undefined,
    options: EnsureValidOpenIdTokensOptions,
): Promise<OpenIdTokenSet> {
    const nowMs = options.now?.() ?? Date.now();
    const clockSkewSeconds =
        options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    const requireRefreshToken = options.requireRefreshToken ?? true;
    const refreshToken = tokenSet?.refreshToken;

    const hasRefreshToken =
        typeof refreshToken === 'string' && refreshToken.length > 0;

    if (
        tokenSet !== null &&
        tokenSet !== undefined &&
        isTokenSetValid(tokenSet, nowMs, clockSkewSeconds) &&
        (!requireRefreshToken || hasRefreshToken)
    ) {
        return tokenSet;
    }

    if (
        tokenSet !== null &&
        tokenSet !== undefined &&
        typeof refreshToken === 'string' &&
        refreshToken.length > 0
    ) {
        try {
            const config = await getConfiguration(options);
            const response = await refreshTokenGrant(
                config,
                refreshToken,
                options.refreshParameters,
            );

            return tokenResponseToSet(
                response,
                tokenSet.issuer,
                options.now?.() ?? Date.now(),
                tokenSet,
            );
        } catch {
            // Fall through to a fresh acquisition.
            // The caller owns the UI / authorization flow.
        }
    }

    return options.reacquire();
}

async function requestToken(
    config: Configuration,
    grant: OpenIdTokenGrantRequest,
): Promise<TokenEndpointResponse> {
    switch (grant.type) {
        case 'authorization_code':
            return authorizationCodeGrant(
                config,
                typeof grant.currentUrl === 'string'
                    ? new URL(grant.currentUrl)
                    : grant.currentUrl,
                grant.checks,
                grant.parameters,
            );

        case 'refresh_token':
            return refreshTokenGrant(config, grant.refreshToken, grant.parameters);

        case 'client_credentials':
            return clientCredentialsGrant(config, grant.parameters);

        default:
            return assertNever(grant);
    }
}

async function getConfiguration(
    options: OpenIdClientOptions,
): Promise<Configuration> {
    const issuerUrl = parseIssuerUrl(options.issuerUrl);
    const clientAuth = resolveClientAuth(options.clientAuth);

    return discovery(issuerUrl, options.clientId, undefined, clientAuth);
}

function resolveClientAuth(
    auth: OpenIdClientAuth | undefined,
): ClientAuth {
    if (auth === undefined || auth.type === 'none') {
        return None();
    }

    switch (auth.type) {
        case 'client_secret_basic':
            return ClientSecretBasic(auth.clientSecret);

        case 'client_secret_post':
            return ClientSecretPost(auth.clientSecret);

        case 'custom':
            return auth.clientAuth;

        default:
            return assertNever(auth);
    }
}

function tokenResponseToSet(
    response: TokenEndpointResponse,
    issuer: string,
    obtainedAt: number,
    previous?: OpenIdTokenSet,
): OpenIdTokenSet {
    if (
        typeof response.access_token !== 'string' ||
        response.access_token.length === 0
    ) {
        throw new Error('OIDC token response did not contain an access_token');
    }

    return {
        issuer,
        accessToken: response.access_token,
        refreshToken: response.refresh_token ?? previous?.refreshToken,
        idToken: response.id_token,
        tokenType: response.token_type ?? previous?.tokenType,
        scope: response.scope ?? previous?.scope,
        expiresAt: expiresAtFromExpiresIn(response.expires_in, obtainedAt),
        obtainedAt,
    };
}

function expiresAtFromExpiresIn(
    expiresIn: unknown,
    nowMs: number,
): number | undefined {
    const seconds =
        typeof expiresIn === 'number'
            ? expiresIn
            : typeof expiresIn === 'string'
                ? Number(expiresIn)
                : Number.NaN;

    if (!Number.isFinite(seconds) || seconds <= 0) {
        return undefined;
    }

    return nowMs + seconds * 1000;
}

function isTokenSetValid(
    tokenSet: OpenIdTokenSet | null | undefined,
    nowMs: number,
    clockSkewSeconds: number,
): tokenSet is OpenIdTokenSet {
    if (
        tokenSet === null ||
        tokenSet === undefined ||
        typeof tokenSet.accessToken !== 'string' ||
        tokenSet.accessToken.length === 0
    ) {
        return false;
    }

    if (tokenSet.expiresAt === undefined) {
        return true;
    }

    const skewMs = Math.max(0, clockSkewSeconds) * 1000;

    return tokenSet.expiresAt > nowMs + skewMs;
}

function parseIssuerUrl(raw: string): URL {
    let url: URL;

    try {
        url = new URL(raw);
    } catch {
        throw new Error(`Invalid OIDC issuer URL: ${raw}`);
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error(`OIDC issuer URL must use http(s): ${raw}`);
    }

    return url;
}

function assertNever(value: never): never {
    throw new Error(`Unsupported OIDC value: ${JSON.stringify(value)}`);
}

// ─────────────────────────────────────────────────────────────
// OIDC Discovery —— issuer → authorization/token endpoints
// ─────────────────────────────────────────────────────────────
//
// 使用场景：
//   catalog 支持"只写 issuer"的 OAuth 配置。loader 端在同步 catalog 时
//   调用 `discoverOAuthEndpoints(issuer)` 尝试做一次 discovery，把
//   authorization_endpoint / token_endpoint 固写回 entry。
//
// 缓存策略：
//   - 内存级别缓存（按归一化后的 issuer 做 key），TTL 默认 30 分钟；
//   - `forceRefresh: true` 覆盖缓存；
//   - 失败不缓存（下次重试）；
//   - `cacheTtlMs === 0` 禁用缓存（测试 / 调试用）。
//
// 超时保护：
//   - 默认 10 秒超时（由 `Promise.race` 包装）；
//   - 网络异常时不会拖垮 catalog 加载流程。

interface EndpointCacheEntry {
    endpoints: OAuthEndpoints;
    expiresAt: number;
}

const endpointCache = new Map<string, EndpointCacheEntry>();

function normalizeIssuerCacheKey(issuerUrl: string): string {
    // 统一小写 + 去尾斜杠；大小写 & 尾斜杠对 OIDC issuer 语义等价。
    return issuerUrl.trim().replace(/\/+$/, '').toLowerCase();
}

function withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
): Promise<T> {
    if (timeoutMs <= 0) return promise;
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`${label} 超时（${timeoutMs}ms）`)),
            timeoutMs,
        );
        // 不让这个定时器阻断 Node.js 进程退出。
        timer.unref?.();
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            },
        );
    });
}

/**
 * 用 OIDC/OAuth Discovery 把 issuer URL 换算成 authorization / token 端点。
 *
 * 说明：
 *   - 该方法只做 discovery，不签发 / 校验任何 token；
 *   - 返回值按 **catalog 里的字符串形态**（原样字符串），不做额外 URL 归一化；
 *   - 如果服务器不返回 `authorization_endpoint` / `token_endpoint`（例如某些
 *     只提供 RFC 8414 的服务），抛错；
 *   - 如果只是缺少一个端点，仍视为失败（缺一不能走完整流程）。
 *
 * @throws 当网络异常 / URL 无效 / 端点缺失时抛错。
 */
export async function discoverOAuthEndpoints(
    issuerUrl: string,
    options: DiscoverOAuthEndpointsOptions = {},
): Promise<OAuthEndpoints> {
    const trimmed = issuerUrl.trim();
    if (!trimmed) {
        throw new Error('OIDC issuer URL 不能为空');
    }

    const cacheKey = normalizeIssuerCacheKey(trimmed);
    const ttlMs = options.cacheTtlMs ?? DEFAULT_ENDPOINT_CACHE_TTL_MS;

    if (!options.forceRefresh && ttlMs > 0) {
        const cached = endpointCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.endpoints;
        }
    }

    const url = parseIssuerUrl(trimmed);
    const clientId = options.clientId?.trim() || DEFAULT_CLIENT_ID;
    const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;

    const config = await withTimeout(
        discovery(url, clientId),
        timeoutMs,
        `OIDC discovery (${trimmed})`,
    );
    const md = config.serverMetadata();

    const authorizationEndpoint = md.authorization_endpoint;
    const tokenEndpoint = md.token_endpoint;

    if (!authorizationEndpoint || !tokenEndpoint) {
        throw new Error(
            `OIDC Discovery (${trimmed}) 未返回 authorization_endpoint / token_endpoint。` +
            `请检查 issuer 是否支持 OIDC Discovery / RFC 8414；` +
            `若服务端不支持，请在 catalog 中直接提供 authorizationEndpoint 与 tokenEndpoint。`,
        );
    }

    const endpoints: OAuthEndpoints = {
        authorizationEndpoint,
        tokenEndpoint,
    };

    if (ttlMs > 0) {
        endpointCache.set(cacheKey, {
            endpoints,
            expiresAt: Date.now() + ttlMs,
        });
    }

    return endpoints;
}