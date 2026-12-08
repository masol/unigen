// packages/main/src/libs/search/skill/providers/skillhub-provider.ts
import type { SkillFinderApiClient } from '../api-client.js';
import { SkillApiError } from '../errors.js';
import type {
    DownloadAuthHeaders,
    SearchSkillsOptions,
    SkillSearchRawHit,
    SkillSearchRawResult,
} from '../types.js';
import type { SkillSearchProvider } from './provider.js';

const SKILLHUB_DEFAULT_BASE_URL = 'https://api.skillhub.cn';

/**
 * SkillHub（Tencent）搜索 provider。
 *
 * 关键设计：
 * - **不带 token**：SkillHub 的公开读接口无需鉴权；`X-API-Key` 通过
 *   `SkillHubOptions.skillHubApiKey` 透传，未配置时不发。
 * - **走 `/api/skills`（信封格式）**：一次请求拿到最全字段
 *   （`description_zh` / `downloads` / `version` / `ownerName` / `homepage`），
 *   足够聚合层 rerank 和展示。
 * - **不改动现有 `SkillFinderApiClient`**：这里只用它的 `requestJson`；
 *   因为 base URL 不同，每次请求都显式传绝对 URL，并把 `token: null` 防止
 *   误带 Bearer。
 * - **不重试**：重试统一交给聚合层的 p-timeout；provider 保持"一次调用"。
 * - **`perSourceLimit` 优先**：聚合层会把"每个源少取"的口径下发给 provider。
 * - **不返回 `downloadHandle`**：句柄由 `aggregate.ts` 统一生成（`source:id` 摘要），
 *   provider 只负责 `id`（= slug）+ `zipUrl`。
 */
export class SkillHubSearchProvider implements SkillSearchProvider {
    public readonly id = 'skillhub';
    public readonly supportsSearch = true;
    public readonly supportsDownloadAuth = false; // 302 重定向，无需 auth

    private readonly api: SkillFinderApiClient;
    private readonly baseUrl: string;
    private readonly apiKey?: string;
    private readonly userAgent: string;

    constructor(
        api: SkillFinderApiClient,
        options: { baseUrl?: string; apiKey?: string; userAgent?: string } = {},
    ) {
        this.api = api;
        this.baseUrl = (options.baseUrl ?? SKILLHUB_DEFAULT_BASE_URL).replace(/\/+$/, '');
        this.apiKey = options.apiKey;
        this.userAgent = options.userAgent ?? 'unigen-skill-finder/1.0';
    }

    async search(
        query: string,
        options: SearchSkillsOptions,
        signal: AbortSignal,
    ): Promise<SkillSearchRawResult> {
        const keyword = query.trim();
        if (!keyword) {
            throw new SkillApiError('invalid-input', 0, 'search query must not be empty');
        }

        const limit = clampLimit(options.perSourceLimit ?? options.limit ?? 8);

        const params = new URLSearchParams();
        params.set('keyword', keyword);
        params.set('page', '1');
        params.set('pageSize', String(limit));
        params.set('sortBy', 'score');
        params.set('order', 'desc');

        const url = `${this.baseUrl}/api/skills?${params.toString()}`;

        const headers: Record<string, string> = {
            'User-Agent': this.userAgent,
            Accept: 'application/json',
        };
        if (this.apiKey) headers['X-API-Key'] = this.apiKey;

        const payload = await this.api.requestJson<SkillHubListEnvelope>(url, {
            method: 'GET',
            token: null,
            withClientId: false,
            headers,
            signal,
            timeoutMs: options.timeoutMs,
        });

        const data = payload?.data;
        const skills = Array.isArray(data?.skills) ? data.skills : [];
        const hits: SkillSearchRawHit[] = [];

        for (const item of skills) {
            const slug = typeof item.slug === 'string' ? item.slug.trim() : '';
            if (!slug) continue;

            const name = typeof item.name === 'string' && item.name ? item.name : slug;
            const description =
                (typeof item.description_zh === 'string' && item.description_zh) ||
                (typeof item.description === 'string' && item.description) ||
                '';

            hits.push({
                id: slug,
                source: this.id,
                name,
                description,
                downloadCount:
                    typeof item.downloads === 'number' && Number.isFinite(item.downloads)
                        ? item.downloads
                        : 0,
                reason: '',
                zipUrl: `${this.baseUrl}/api/v1/download?slug=${encodeURIComponent(slug)}`,
                homepage:
                    typeof item.homepage === 'string' && item.homepage
                        ? item.homepage
                        : `${this.baseUrl}/${encodeURIComponent(slug)}`,
                version: typeof item.version === 'string' ? item.version : undefined,
                ownerHandle:
                    typeof item.ownerName === 'string' && item.ownerName
                        ? item.ownerName
                        : undefined,
                tags: Array.isArray(item.tags)
                    ? item.tags.filter((t): t is string => typeof t === 'string')
                    : undefined,
            });
        }

        return { items: hits, requestId: '' };
    }

    async buildDownloadAuthHeaders(): Promise<DownloadAuthHeaders> {
        return { 'User-Agent': this.userAgent };
    }
}

interface SkillHubListItem {
    slug?: unknown;
    name?: unknown;
    description?: unknown;
    description_zh?: unknown;
    version?: unknown;
    homepage?: unknown;
    downloads?: unknown;
    ownerName?: unknown;
    tags?: unknown;
}

interface SkillHubListEnvelope {
    code?: number;
    message?: string;
    data?: { total?: number; skills?: SkillHubListItem[] };
}

function clampLimit(n: number): number {
    if (!Number.isFinite(n)) return 8;
    return Math.max(1, Math.min(50, Math.trunc(n)));
}