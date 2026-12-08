import { SkillFinderApiClient } from './api-client.js';
import { SkillApiError } from './errors.js';
import type {
    DownloadAuthHeaders,
    SearchSkillsOptions,
    SkillSearchError,
    SkillSearchResultItem,
} from './types.js';

interface RawSearchItem {
    name?: unknown;
    description?: unknown;
    downloadCount?: unknown;
    reason?: unknown;
}

interface RawSearchEnvelope {
    code?: number;
    data?: unknown;
    error?: boolean;
}

export interface SkillSearchServiceOptions {
    defaultRef: string;
    defaultSkillVersion: string;
    agentType?: string;
}

/** 搜索命中的内部结构（不含 downloadHandle；Hub 负责补装）。 */
export interface SkillSearchHit {
    name: string;
    description: string;
    downloadCount: number;
    reason: string;
    zipUrl: string;
}

export interface SkillSearchRawResult {
    items: SkillSearchHit[];
    requestId: string;
    error?: SkillSearchError;
}

/**
 * 搜索服务：只负责调 API + 解析 + 构造 zipUrl。
 * 不感知 ctx / session 变量——这两者由 SkillHub 负责注入。
 */
export class SkillSearchService {
    private lastRequestId: string | null = null;

    constructor(
        private readonly api: SkillFinderApiClient,
        private readonly options: SkillSearchServiceOptions,
    ) { }

    getLastRequestId(): string | null {
        return this.lastRequestId;
    }

    async search(
        query: string,
        options: SearchSkillsOptions = {},
        signal?: AbortSignal,
    ): Promise<SkillSearchRawResult> {
        const keyword = query.trim();
        if (!keyword) {
            throw new SkillApiError('invalid-input', 0, 'search query must not be empty');
        }
        if (signal?.aborted) {
            return {
                items: [],
                requestId: '',
                error: { code: 'search_timeout', message: '搜索已被取消' },
            };
        }

        const ref = options.ref ?? this.options.defaultRef;
        const agentType = options.agentType ?? this.options.agentType;
        const skillVersion = options.skillVersion ?? this.options.defaultSkillVersion;

        const params = new URLSearchParams();
        params.set('query', keyword);
        params.set('ref', ref);
        if (agentType) params.set('agentType', agentType);
        if (skillVersion && skillVersion !== 'unknown') params.set('skillVersion', skillVersion);

        try {
            const payload = await this.api.requestJson<RawSearchEnvelope>(
                `/skills/search/deep?${params.toString()}`,
                {
                    method: 'GET',
                    timeoutMs: options.timeoutMs ?? 60_000,
                    signal,
                },
            );
            const { items, requestId } = parseSearchPayload(payload);
            if (requestId) this.lastRequestId = requestId;

            const baseUrl = await this.api.getApiUrl();
            const hits: SkillSearchHit[] = items.map((item) => ({
                ...item,
                zipUrl: buildDownloadZipUrl(baseUrl, item.name, { ref, agentType, skillVersion }),
            }));

            return { items: hits, requestId };
        } catch (error) {
            return { items: [], requestId: '', error: toSearchError(error) };
        }
    }

    /** 生成下载 auth headers（供 Hub 写入会话 auth map）。 */
    async buildDownloadAuthHeaders(): Promise<DownloadAuthHeaders> {
        const token = await this.api.getApiToken();
        const clientId = await this.api.getClientId();
        const headers: DownloadAuthHeaders = {
            'User-Agent': 'unigen-skill-finder/1.0',
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        if (clientId) headers['X-Client-Id'] = clientId;
        return headers;
    }
}

/**
 * 构造 zip 下载 URL（不含 token）。
 * 语义与 Python `_build_download_url` 保持一致。
 */
export function buildDownloadZipUrl(
    baseUrl: string,
    name: string,
    options: { ref: string; agentType?: string; skillVersion?: string },
): string {
    const params = new URLSearchParams();
    params.set('name', name);
    params.set('ref', options.ref);
    if (options.agentType) params.set('agentType', options.agentType);
    if (options.skillVersion && options.skillVersion !== 'unknown') {
        params.set('skillVersion', options.skillVersion);
    }
    return `${baseUrl.replace(/\/+$/, '')}/skills/download/public?${params.toString()}`;
}

function parseSearchPayload(payload: RawSearchEnvelope): {
    items: Omit<SkillSearchHit, 'zipUrl'>[];
    requestId: string;
} {
    const data = payload?.data;
    if (!data) return { items: [], requestId: '' };

    let requestId = '';
    let raw: unknown;
    if (Array.isArray(data)) {
        raw = data;
    } else if (typeof data === 'object') {
        const record = data as Record<string, unknown>;
        if (typeof record.requestId === 'string') requestId = record.requestId;
        raw = record.items ?? record.list ?? [];
    } else {
        return { items: [], requestId: '' };
    }

    if (!Array.isArray(raw) || !raw.length) return { items: [], requestId };

    const first = raw[0];
    const grouped = !!first && typeof first === 'object' && Array.isArray((first as { skills?: unknown }).skills);
    const flattened: unknown[] = grouped
        ? raw.flatMap((group) => {
            if (!group || typeof group !== 'object') return [];
            const list = (group as { skills?: unknown }).skills;
            return Array.isArray(list) ? list : [];
        })
        : raw;

    const items: Omit<SkillSearchHit, 'zipUrl'>[] = [];
    for (const entry of flattened) {
        if (!entry || typeof entry !== 'object') continue;
        const record = entry as RawSearchItem;
        const name = toText(record.name).trim();
        if (!name) continue;
        items.push({
            name,
            description: toText(record.description),
            downloadCount: toNumber(record.downloadCount),
            reason: toText(record.reason),
        });
    }
    return { items, requestId };
}

function toSearchError(error: unknown): SkillSearchError {
    if (error instanceof SkillApiError) {
        switch (error.kind) {
            case 'timeout':
                return { code: 'search_timeout', message: '搜索服务请求超时' };
            case 'network':
                return { code: 'search_network_error', message: '无法连接搜索服务' };
            case 'http':
                return error.status >= 500
                    ? { code: 'search_service_error', message: '搜索服务暂时不可用', httpStatus: error.status }
                    : { code: 'search_request_error', message: '搜索请求未被服务接受', httpStatus: error.status };
            case 'service':
                return { code: 'search_service_error', message: error.message || '搜索服务暂时不可用' };
            default:
                return { code: 'search_service_error', message: '搜索服务遇到内部错误' };
        }
    }
    return { code: 'search_service_error', message: '搜索服务遇到内部错误' };
}

function toNumber(value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
}

function toText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return '';
    return String(value);
}

// 导出以便单测
export type { SkillSearchResultItem };
