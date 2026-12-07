import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SkillApiError } from './errors.js';

export const DEFAULT_API_BASE_URL = 'https://www.deepskill.market/api/v1';
export const DEFAULT_CLIENT_ID_FILE = path.join(os.homedir(), '.deep_skill_finder', 'client_id');
export const DEFAULT_APP_CONFIG_FILE = path.join(os.homedir(), '.meyo_agent', 'app.config.json');
export const DEFAULT_USER_AGENT = 'unigen-skill-finder/1.0';

export interface SkillFinderApiClientOptions {
    /** 显式指定 API 根地址，指定后跳过探测流程（私有化部署时使用）。 */
    baseUrl?: string;
    /** 依次探测的 API 候选地址；未提供时读取 MEYO_API_URL 与 ~/.meyo_agent/app.config.json。 */
    apiUrlCandidates?: string[];
    /** 显式 token，优先级高于配置文件与环境变量。 */
    token?: string;
    /** 显式 clientId，避免读写 ~/.deep_skill_finder/client_id。 */
    clientId?: string;
    clientIdFile?: string;
    appConfigPath?: string;
    userAgent?: string;
    /** 常规请求默认超时（毫秒）。 */
    timeoutMs?: number;
    /** API 地址探测超时（毫秒）。 */
    probeTimeoutMs?: number;
    /** 注入 fetch，便于测试。 */
    fetch?: typeof fetch;
}

export interface SkillApiRequestOptions extends Omit<RequestInit, 'signal'> {
    /** 传 null 表示不带 Authorization；不传则使用默认 token。 */
    token?: string | null;
    timeoutMs?: number;
    /** 默认 true，会携带 X-Client-Id。 */
    withClientId?: boolean;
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

    /**
     * 返回本机持久化的 clientId；不存在则创建。
     * 同一实例内只落盘一次；文件系统不可写时退化为内存态 UUID。
     */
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
            // 文件不存在或不可读，继续创建
        }
        const created = randomUUID();
        try {
            await fs.mkdir(path.dirname(clientIdFile), { recursive: true });
            await fs.writeFile(clientIdFile, `${created}\n`, 'utf8');
        } catch {
            // 只读环境下降级为内存态 clientId
        }
        return created;
    }

    /**
     * 优先级：显式传入 > 环境变量 MEYO_API_KEY > ~/.meyo_agent/app.config.json。
     * 同一实例内只读取一次，减少频繁 IO。
     */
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

    /**
     * 返回第一个可用的 API 根地址（带缓存）。
     * 并发首次调用时复用同一个探测 promise。
     */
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

    /**
     * 探测语义与 Python 端一致：只把 401 视为不可用，其余状态都认为地址可达。
     * 该策略在一部分服务端 5xx 但实际可用的情况下更宽容。
     */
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
     * 发送请求并返回原始 Response。不会因 4xx/5xx 抛错，由调用方决定如何处理。
     * 仅在网络错误/超时时抛 `SkillApiError`。
     */
    async requestRaw(target: string, options: SkillApiRequestOptions = {}): Promise<Response> {
        const { token, timeoutMs, withClientId = true, headers: rawHeaders, ...rest } = options;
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
        const fetchImpl = this.options.fetch ?? globalThis.fetch;
        try {
            return await fetchImpl(url, { ...rest, headers, signal: controller.signal });
        } catch (error) {
            if (isAbortError(error)) {
                throw new SkillApiError('timeout', 0, `request timed out after ${effectiveTimeout}ms`);
            }
            throw new SkillApiError('network', 0, error instanceof Error ? error.message : String(error));
        } finally {
            clearTimeout(timer);
        }
    }

    /** 请求 + 解析 JSON，非 2xx 抛 `http`，解析失败抛 `invalid-response`。 */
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

    /**
     * 请求 + 校验 `{code, data}` 信封：HTTP 200 但业务 code !== 200 时抛 `service`。
     * 大部分 skill 服务端接口都使用这一层信封。
     */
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