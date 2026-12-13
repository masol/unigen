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
    EnsureValidOpenIdTokensOptions,
    GetOpenIdTokensOptions,
    OpenIdClientAuth,
    OpenIdClientOptions,
    OpenIdTokenGrantRequest,
    OpenIdTokenSet,
} from './types.js';

const DEFAULT_CLOCK_SKEW_SECONDS = 30;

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