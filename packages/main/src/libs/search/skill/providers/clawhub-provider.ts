// packages/main/src/libs/search/skill/providers/clawhub-provider.ts
import type { SkillFinderApiClient } from '../api-client.js';
import { SkillApiError } from '../errors.js';
import type {
    DownloadAuthHeaders,
    SearchSkillsOptions,
    SkillSearchRawHit,
    SkillSearchRawResult,
} from '../types.js';
import type { SkillSearchProvider } from './provider.js';

const CLAWHUB_DEFAULT_BASE_URL = 'https://clawhub.ai';

/**
 * OpenClaw ClawHub 搜索 provider。
 *
 * 关键设计：
 * - **公开只读、无鉴权**：`/api/v1/search` 无需 token。
 * - **下载入口选择 `/api/v1/download`**：
 *   · Hosted skill → 302 → ZIP；
 *   · GitHub-backed skill → 200 + JSON `public-github` descriptor。
 *   本 provider 不解析 descriptor（下载器属于下载组件职责）；
 *   `zipUrl` 语义上是"下载入口"，由下载组件按需处理。
 * - **错误响应是 `text/plain`**：`requestJson` 在非 2xx 会抛 `SkillApiError`，
 *   这里不去读 body；`Retry-After` 交给聚合层统一处理。
 * - **`categories`/`owner` 字段做容错**：文档未强制 schema，多常见变体兼容。
 * - **不返回 `downloadHandle`**：句柄由 `aggregate.ts` 统一生成，provider 只
 *   负责 `id`（= slug）+ `zipUrl`，避免句柄格式在这里与别处不一致。
 */
export class ClawHubSearchProvider implements SkillSearchProvider {
    public readonly id = 'clawhub';
    public readonly supportsSearch = true;
    public readonly supportsDownloadAuth = false;

    private readonly api: SkillFinderApiClient;
    private readonly baseUrl: string;
    private readonly userAgent: string;

    constructor(
        api: SkillFinderApiClient,
        options: { baseUrl?: string; userAgent?: string } = {},
    ) {
        this.api = api;
        this.baseUrl = (options.baseUrl ?? CLAWHUB_DEFAULT_BASE_URL).replace(/\/+$/, '');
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
        params.set('q', keyword);
        params.set('limit', String(limit));

        const url = `${this.baseUrl}/api/v1/search?${params.toString()}`;

        const payload = await this.api.requestJson<unknown>(url, {
            method: 'GET',
            token: null,
            withClientId: false,
            headers: {
                'User-Agent': this.userAgent,
                Accept: 'application/json',
            },
            signal,
            timeoutMs: options.timeoutMs,
        });

        const rawList = pickList(payload);
        const hits: SkillSearchRawHit[] = [];

        for (const entry of rawList) {
            if (!entry || typeof entry !== 'object') continue;
            const rec = entry as ClawHubSearchItem;

            const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
            if (!slug) continue;

            const name =
                (typeof rec.displayName === 'string' && rec.displayName) ||
                (typeof rec.name === 'string' && rec.name) ||
                slug;

            const description =
                (typeof rec.summary === 'string' && rec.summary) ||
                (typeof rec.description === 'string' && rec.description) ||
                '';

            const owner =
                (typeof rec.owner === 'string' && rec.owner) ||
                (typeof rec.ownerHandle === 'string' && rec.ownerHandle) ||
                '';

            const homepage = owner
                ? `${this.baseUrl}/${encodeURIComponent(owner)}/skills/${encodeURIComponent(slug)}`
                : `${this.baseUrl}/skills/${encodeURIComponent(slug)}`;

            hits.push({
                id: slug,
                source: this.id,
                name,
                description,
                downloadCount:
                    typeof rec.downloads === 'number' && Number.isFinite(rec.downloads)
                        ? rec.downloads
                        : 0,
                reason: '',
                zipUrl: `${this.baseUrl}/api/v1/download?slug=${encodeURIComponent(slug)}`,
                homepage,
                version: typeof rec.version === 'string' ? rec.version : undefined,
                ownerHandle: owner || undefined,
                tags: Array.isArray(rec.categories)
                    ? rec.categories.filter((c): c is string => typeof c === 'string')
                    : undefined,
            });
        }

        return { items: hits, requestId: '' };
    }

    async buildDownloadAuthHeaders(): Promise<DownloadAuthHeaders> {
        return { 'User-Agent': this.userAgent };
    }
}

interface ClawHubSearchItem {
    slug?: unknown;
    name?: unknown;
    displayName?: unknown;
    summary?: unknown;
    description?: unknown;
    owner?: unknown;
    ownerHandle?: unknown;
    version?: unknown;
    downloads?: unknown;
    categories?: unknown;
}

function pickList(payload: unknown): unknown[] {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (typeof payload !== 'object') return [];

    const obj = payload as Record<string, unknown>;
    for (const key of ['results', 'skills', 'items']) {
        const v = obj[key];
        if (Array.isArray(v)) return v;
    }
    const data = obj.data;
    if (data && typeof data === 'object') {
        const inner = data as Record<string, unknown>;
        for (const key of ['results', 'skills', 'items']) {
            const v = inner[key];
            if (Array.isArray(v)) return v;
        }
    }
    return [];
}

function clampLimit(n: number): number {
    if (!Number.isFinite(n)) return 8;
    return Math.max(1, Math.min(50, Math.trunc(n)));
}