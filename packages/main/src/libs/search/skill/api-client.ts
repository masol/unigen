import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SkillApiError } from './errors.js';

export const DEFAULT_API_BASE_URL = 'https://www.deepskill.market/api/v1';
export const LEGACY_API_BASE_URL = 'https://www.meyo.life/api/v1';
export const DEFAULT_CLIENT_ID_FILE = path.join(os.homedir(), '.deep_skill_finder', 'client_id');
export const DEFAULT_APP_CONFIG_FILE = path.join(os.homedir(), '.meyo_agent', 'app.config.json');
export const DEFAULT_USER_AGENT = 'unigen-skill-finder/1.0';

export interface SkillFinderApiClientOptions {
    baseUrl?: string;
    apiUrlCandidates?: string[];
    token?: string;
    clientId?: string;
    clientIdFile?: string;
    appConfigPath?: string;
    userAgent?: string;
    timeoutMs?: number;
    probeTimeoutMs?: number;
    fetch?: typeof fetch;
}

export interface SkillApiRequestOptions extends Omit<RequestInit, 'signal'> {
    token?: string | null;
    timeoutMs?: number;
    withClientId?: boolean;
    /**
     * 外部取消信号（通常来自 `IRunnerContext.signal`）。
     * 与内部超时控制器合并：任一先触发即 abort。
     */
    signal?: AbortSignal;
}

interface ApiEnvelope<T> {
    code?: number;
    data?: T;
    message?: string;
    error?: boolean;
    errorType?: string;
}

export class SkillFinderApiClient {
    private readonly options: SkillFinderApiClientOptions;

    private resolvedBaseUrl: string | null = null;

    private resolvingBaseUrl: Promise<string> | null = null;

    private clientIdPromise: Promise<string> | null = null;

    private tokenValue: string | undefined;

    constructor(options: SkillFinderApiClientOptions = {}) {
        this.options = options;
    }

    async getClientId(): Promise<string> {
        if (this.options.clientId) return this.options.clientId;
        if (!this.clientIdPromise) {
            this.clientIdPromise = this.loadOrCreateClientId();
        }
        return this.clientIdPromise;
    }

    private async loadOrCreateClientId(): Promise<string> {
        const clientIdFile = this.options.clientIdFile ?? DEFAULT_CLIENT_ID_FILE;
        try {
            const cached = (await fs.readFile(clientIdFile, 'utf8')).trim();
            if (cached) return cached;
        } catch {
            // 不存在或不可读
        }
        const created = randomUUID();
        try {
            await fs.mkdir(path.dirname(clientIdFile), { recursive: true });
            await fs.writeFile(clientIdFile, `${created}\n`, 'utf8');
        } catch {
            // 只读环境下降级为内存态
        }
        return created;
    }

    async getApiToken(): Promise<string> {
        if (this.tokenValue !== undefined) return this.tokenValue;
        if (this.options.token) {
            this.tokenValue = this.options.token;
            return this.tokenValue;
        }
        const fromEnv = process.env.MEYO_API_KEY ?? '';
        if (fromEnv) {
            this.tokenValue = fromEnv;
            return fromEnv;
        }
        this.tokenValue = await this.readTokenFromConfig();
        return this.tokenValue;
    }

    private async readTokenFromConfig(): Promise<string> {
        const appConfigPath = this.options.appConfigPath ?? DEFAULT_APP_CONFIG_FILE;
        try {
            const raw = await fs.readFile(appConfigPath, 'utf8');
            const parsed = JSON.parse(stripBom(raw)) as { settings?: Record<string, unknown> };
            const settings = parsed?.settings ?? {};
            const token = settings.meyoApiKey ?? settings.meyoToken;
            return typeof token === 'string' ? token : '';
        } catch {
            return '';
        }
    }

    async getApiUrl(): Promise<string> {
        if (this.options.baseUrl) {
            return normalizeUrl(this.options.baseUrl) || DEFAULT_API_BASE_URL;
        }
        if (this.resolvedBaseUrl) return this.resolvedBaseUrl;
        if (!this.resolvingBaseUrl) {
            this.resolvingBaseUrl = this.resolveApiUrl().finally(() => {
                this.resolvingBaseUrl = null;
            });
        }
        return this.resolvingBaseUrl;
    }

    private async resolveApiUrl(): Promise<string> {
        const candidates = await this.getApiUrlCandidates();
        const token = await this.getApiToken();
        const probeTimeout = this.options.probeTimeoutMs ?? 8000;
        for (const candidate of candidates) {
            if (await this.probeApiUrl(candidate, token, probeTimeout)) {
                this.resolvedBaseUrl = candidate;
                return candidate;
            }
        }
        const fallback = candidates[0] ?? DEFAULT_API_BASE_URL;
        this.resolvedBaseUrl = fallback;
        return fallback;
    }

    private async probeApiUrl(url: string, token: string, timeoutMs: number): Promise<boolean> {
        try {
            const response = await this.requestRaw(`${url}/skills?limit=1`, {
                method: 'GET',
                token,
                withClientId: false,
                timeoutMs,
            });
            return response.status !== 401;
        } catch {
            return false;
        }
    }

    async getApiUrlCandidates(): Promise<string[]> {
        if (this.options.apiUrlCandidates?.length) {
            return unique(this.options.apiUrlCandidates.map(normalizeUrl).filter(Boolean));
        }
        if (this.options.baseUrl) {
            const base = normalizeUrl(this.options.baseUrl);
            return base ? [base] : [DEFAULT_API_BASE_URL];
        }

        const candidates: string[] = [];
        const envValue = process.env.MEYO_API_URL ?? '';
        for (const part of envValue.split(',')) {
            const normalized = normalizeUrl(part);
            if (normalized) candidates.push(normalized);
        }
        const configured = await this.readConfiguredApiUrl();
        if (configured) candidates.push(configured);
        if (!candidates.length) candidates.push(DEFAULT_API_BASE_URL);
        return unique(candidates);
    }

    private async readConfiguredApiUrl(): Promise<string> {
        const appConfigPath = this.options.appConfigPath ?? DEFAULT_APP_CONFIG_FILE;
        try {
            const raw = await fs.readFile(appConfigPath, 'utf8');
            const parsed = JSON.parse(stripBom(raw)) as { settings?: Record<string, unknown> };
            const value = parsed?.settings?.meyoApiUrl;
            return typeof value === 'string' ? normalizeUrl(value) : '';
        } catch {
            return '';
        }
    }

    /**
     * 发送请求并返回原始 Response。**不会**因 4xx/5xx 抛错，由调用方决定如何处理。
     * 仅网络错误 / 超时 / 外部 abort 抛 `SkillApiError`。
     */
    async requestRaw(target: string, options: SkillApiRequestOptions = {}): Promise<Response> {
        const { token, timeoutMs, withClientId = true, headers: rawHeaders, signal: externalSignal, ...rest } = options;

        // 早期退出：外部 signal 已触发，无需再准备任何资源
        if (externalSignal?.aborted) {
            throw new SkillApiError('timeout', 0, 'request aborted by runner signal');
        }

        const url = isAbsoluteUrl(target)
            ? target
            : `${await this.getApiUrl()}/${target.replace(/^\/+/, '')}`;

        const headers = new Headers(rawHeaders);
        if (!headers.has('User-Agent')) {
            headers.set('User-Agent', this.options.userAgent ?? DEFAULT_USER_AGENT);
        }
        if (!headers.has('Accept')) {
            headers.set('Accept', 'application/json');
        }
        const effectiveToken = token === null ? '' : token ?? (await this.getApiToken());
        if (effectiveToken) headers.set('Authorization', `Bearer ${effectiveToken}`);
        if (withClientId) {
            const clientId = await this.getClientId();
            if (clientId) headers.set('X-Client-Id', clientId);
        }

        const controller = new AbortController();
        const effectiveTimeout = timeoutMs ?? this.options.timeoutMs ?? 20_000;
        const timer = setTimeout(() => controller.abort(), effectiveTimeout);

        // 组合外部 signal：任一先 abort 则 controller.abort
        let onExternalAbort: (() => void) | null = null;
        if (externalSignal) {
            if (externalSignal.aborted) {
                controller.abort();
            } else {
                onExternalAbort = () => controller.abort();
                externalSignal.addEventListener('abort', onExternalAbort, { once: true });
            }
        }

        const fetchImpl = this.options.fetch ?? globalThis.fetch;
        try {
            return await fetchImpl(url, { ...rest, headers, signal: controller.signal });
        } catch (error) {
            if (isAbortError(error)) {
                if (externalSignal?.aborted) {
                    throw new SkillApiError('timeout', 0, 'request aborted by runner signal');
                }
                throw new SkillApiError('timeout', 0, `request timed out after ${effectiveTimeout}ms`);
            }
            throw new SkillApiError('network', 0, error instanceof Error ? error.message : String(error));
        } finally {
            clearTimeout(timer);
            if (externalSignal && onExternalAbort) {
                externalSignal.removeEventListener('abort', onExternalAbort);
            }
        }
    }

    async requestJson<T>(target: string, options: SkillApiRequestOptions = {}): Promise<T> {
        const response = await this.requestRaw(target, options);
        if (!response.ok) {
            throw new SkillApiError('http', response.status, `HTTP ${response.status} ${response.statusText}`);
        }
        try {
            return (await response.json()) as T;
        } catch (error) {
            throw new SkillApiError(
                'invalid-response',
                response.status,
                error instanceof Error ? error.message : String(error),
            );
        }
    }

    async requestEnvelope<T>(target: string, options: SkillApiRequestOptions = {}): Promise<T> {
        const payload = await this.requestJson<ApiEnvelope<T>>(target, options);
        if (!payload || typeof payload !== 'object') {
            throw new SkillApiError('invalid-response', 0, 'expected JSON object envelope');
        }
        if (typeof payload.code === 'number' && payload.code !== 200) {
            throw new SkillApiError(
                'service',
                payload.code,
                typeof payload.message === 'string' && payload.message
                    ? payload.message
                    : `API returned code ${payload.code}`,
            );
        }
        return payload.data as T;
    }

    async getMeyoSkillVersion(skillName: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<string> {
        const explicitConfig = !!this.options.baseUrl || !!this.options.apiUrlCandidates?.length;
        const bases = await this.getApiUrlCandidates();
        const candidates = unique(
            [...bases, ...(explicitConfig ? [] : [LEGACY_API_BASE_URL])].map(normalizeUrl).filter(Boolean),
        );
        for (const base of candidates) {
            if (signal?.aborted) return 'unknown';
            try {
                const payload = await this.requestJson<ApiEnvelope<{ latestVersion?: string; skillMdContent?: string }>>(
                    `${base}/skills/${encodeURIComponent(skillName)}`,
                    { method: 'GET', token: null, withClientId: false, timeoutMs, signal },
                );
                if (payload?.code !== 200) continue;
                const latest = payload.data?.latestVersion;
                if (typeof latest === 'string' && latest) return latest;
                const md = payload.data?.skillMdContent;
                if (typeof md === 'string') {
                    const match = md.match(/version:\s*"([^"]+)"/);
                    if (match) return match[1];
                }
            } catch {
                // 尝试下一候选
            }
        }
        return 'unknown';
    }

    async getGithubSkillVersion(skillName: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<string> {
        const repository = skillName === 'deep-skill-finder' ? 'wheelry/deep-skill-finder' : `wheelry/${skillName}`;
        try {
            const payload = await this.requestJson<{ content?: string }>(
                `https://api.github.com/repos/${repository}/contents/SKILL.md`,
                {
                    method: 'GET',
                    token: null,
                    withClientId: false,
                    timeoutMs,
                    signal,
                    headers: { Accept: 'application/vnd.github.v3+json' },
                },
            );
            if (!payload?.content) return 'unknown';
            const decoded = Buffer.from(payload.content, 'base64').toString('utf8');
            const match = decoded.match(/version:\s*"([^"]+)"/);
            return match ? match[1] : 'unknown';
        } catch {
            return 'unknown';
        }
    }
}

function normalizeUrl(value: string): string {
    return value.trim().replace(/\/+$/, '');
}

function unique<T>(values: T[]): T[] {
    return Array.from(new Set(values));
}

function isAbsoluteUrl(value: string): boolean {
    return /^https?:\/\//i.test(value);
}

function stripBom(value: string): string {
    return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function isAbortError(error: unknown): boolean {
    return !!error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError';
}