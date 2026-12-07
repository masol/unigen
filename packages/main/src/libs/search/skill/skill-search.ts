import { SkillFinderApiClient } from './api-client.js';
import { SkillApiError } from './errors.js';
import type {
    SearchSkillsOptions,
    SkillSearchError,
    SkillSearchResult,
    SkillSearchResultItem,
} from './types.js';

interface RawSearchItem {
    name?: unknown;
    description?: unknown;
    downloadCount?: unknown;
    reason?: unknown;
}

export interface SkillSearchServiceOptions {
    /** 默认渠道标识（如 skillhub）。 */
    defaultRef: string;
    /** 默认上报的当前 skill 版本。 */
    defaultSkillVersion: string;
    /** 默认 Agent 类型。 */
    agentType?: string;
}

type ParsedSearchItem = Omit<SkillSearchResultItem, 'zipUrl'>;

export class SkillSearchService {
    constructor(
        private readonly api: SkillFinderApiClient,
        private readonly options: SkillSearchServiceOptions,
    ) { }

    /**
     * 语义深度搜索，返回按相关性降序的搜索结果。
     * 每个结果都会带上按当前 API 地址构造的完整 `zipUrl`，供后续下载/安装组件直接使用。
     *
     * 失败不抛错，改为在返回值中携带结构化 `error`，便于 AI 层区分重试/放弃。
     */
    async search(query: string, options: SearchSkillsOptions = {}): Promise<SkillSearchResult> {
        const keyword = query.trim();
        if (!keyword) {
            throw new SkillApiError('invalid-input', 0, 'search query must not be empty');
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
            const data = await this.api.requestEnvelope<unknown>(
                `/skills/search/deep?${params.toString()}`,
                {
                    method: 'GET',
                    timeoutMs: options.timeoutMs ?? 60_000,
                },
            );

            const { items, requestId } = parseSearchData(data);
            const baseUrl = await this.api.getApiUrl();
            const community = items.map((item) => ({
                ...item,
                zipUrl: buildSkillZipUrl(baseUrl, item.name, { ref, agentType, skillVersion }),
            }));

            return {
                community,
                requestId,
                searchMethods: { deep: community.length },
            };
        } catch (error) {
            return {
                community: [],
                requestId: '',
                searchMethods: { deep: 0 },
                error: toSearchError(error),
            };
        }
    }
}

function buildSkillZipUrl(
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

/**
 * 兼容 `data` 的三种结构：
 * - `data: [...]`
 * - `data: { requestId, items: [...] }` / `{ requestId, list: [...] }`
 * - `data: { requestId, items: [{ scene, skills: [...] }] }`（分组结构）
 */
function parseSearchData(data: unknown): { items: ParsedSearchItem[]; requestId: string } {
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

    const items: ParsedSearchItem[] = [];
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