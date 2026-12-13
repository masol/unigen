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