// packages/main/src/libs/search/skill/providers/modelscope-provider.ts
import type { SkillFinderApiClient } from '../api-client.js';
import { SkillApiError } from '../errors.js';
import type {
    DownloadAuthHeaders,
    SearchSkillsOptions,
    SkillSearchRawHit,
    SkillSearchRawResult,
} from '../types.js';
import type { SkillSearchProvider } from './provider.js';

const MODELSCOPE_DEFAULT_ENDPOINT = 'https://modelscope.cn';

export interface ModelScopeDownloadUrlContext {
    endpoint: string;
    openApiBase: string;
    id: string;
    name: string;
    owner?: string;
    skillRef?: string;
}

export interface ModelScopeSearchProviderOptions {
    /** ModelScope 站点根地址，例如 https://modelscope.cn 或 https://www.modelscope.ai。 */
    endpoint?: string;
    /** API token；未配置时读取 MODELSCOPE_API_KEY。 */
    apiKey?: string;
    userAgent?: string;
    /**
     * 覆盖 skill 包下载 URL。
     *
     * ModelScope 当前文档未给出稳定的 ZIP OpenAPI。provider 会优先使用搜索响应里
     * 返回的 download_url / archive_url 等字段；缺省时回退到
     * `<openapi>/skills/<id>/download`。如果实际端点不同，可通过该 builder 覆盖。
     */
    downloadUrlBuilder?: (skill: ModelScopeDownloadUrlContext) => string;
    /**
     * 覆盖 SKILL.md 原始内容 URL。
     *
     * 该 URL 会作为 `SkillSearchResultItem.skillMdUrl` 对外暴露，供下载/安装组件
     * 在归档下载/安装失败时回退到"只下载 SKILL.md 并作为单文件技能安装"。
     *
     * ModelScope OpenAPI 文档未给出稳定的 SKILL.md raw 端点，因此默认实现
     * 只从搜索响应里读取显式字段（skill_md_url / readme_url / raw_url 等），
     * 不硬猜路径。若你的站点有固定端点，请通过该 builder 显式指定
     * `$MODELSCOPE_ENDPOINT/...` 模板。
     *
     * 优先级：响应显式字段 > builder > `undefined`。
     */
    skillMdUrlBuilder?: (skill: ModelScopeDownloadUrlContext) => string;
}

/**
 * ModelScope Skills Center 搜索 provider。
 *
 * 关键设计：
 * - 走 ModelScope OpenAPI：`GET $MODELSCOPE_ENDPOINT/openapi/v1/skills?search=...`。
 * - 使用 `MODELSCOPE_API_KEY` 或构造参数 `apiKey` 发 Bearer token；公开搜索在未配置
 *   token 时仍尝试匿名访问。
 * - 兼容 ModelScope 的 `{ success, data, request_id }` 信封，以及多种 list 字段变体。
 * - 下载凭据按 ModelScope 约定返回 Bearer token（若配置）。
 * - 安装命令按文档使用 legacy CLI：`modelscope skills add @author/skill-name`。
 *   该命令只作为只读元数据返回，执行方必须自行做二次安全校验。
 * - `downloadHandle` 不由 provider 生成，统一由 `aggregate.ts` 生成。
 * - `skillMdUrl` 作为"归档下载失败回退"的入口对外暴露；缺省表示该源不支持回退，
 *   上层不应猜测路径。
 */
export class ModelScopeSearchProvider implements SkillSearchProvider {
    public readonly id = 'modelscope';
    public readonly supportsSearch = true;
    public readonly supportsDownloadAuth = true;

    private readonly api: SkillFinderApiClient;
    private readonly endpoint: string;
    private readonly openApiBase: string;
    private readonly configuredApiKey?: string;
    private readonly userAgent: string;
    private readonly downloadUrlBuilder?: (skill: ModelScopeDownloadUrlContext) => string;
    private readonly skillMdUrlBuilder?: (skill: ModelScopeDownloadUrlContext) => string;

    constructor(
        api: SkillFinderApiClient,
        options: ModelScopeSearchProviderOptions = {},
    ) {
        this.api = api;
        this.endpoint = normalizeEndpoint(
            options.endpoint?.trim()
            || process.env.MODELSCOPE_ENDPOINT?.trim()
            || MODELSCOPE_DEFAULT_ENDPOINT,
        );
        this.openApiBase = `${this.endpoint}/openapi/v1`;
        this.configuredApiKey = options.apiKey?.trim();
        this.userAgent = options.userAgent ?? 'unigen-skill-finder/1.0';
        this.downloadUrlBuilder = options.downloadUrlBuilder;
        this.skillMdUrlBuilder = options.skillMdUrlBuilder;
    }

    private get apiKey(): string {
        return (this.configuredApiKey || process.env.MODELSCOPE_API_KEY || '').trim();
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
        params.set('search', keyword);
        params.set('page_number', '1');
        params.set('page_size', String(limit));

        const url = `${this.openApiBase}/skills?${params.toString()}`;

        const headers: Record<string, string> = {
            'User-Agent': this.userAgent,
            Accept: 'application/json',
        };
        const apiKey = this.apiKey;
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

        const payload = await this.api.requestJson<ModelScopeEnvelope>(url, {
            method: 'GET',
            token: null,
            withClientId: false,
            headers,
            signal,
            timeoutMs: options.timeoutMs,
        });

        if (payload && payload.success === false) {
            const message = firstText(
                payload.message,
                payload.error,
                'ModelScope skill search failed',
            );
            const status =
                typeof payload.code === 'number' && Number.isFinite(payload.code)
                    ? payload.code
                    : 0;
            throw new SkillApiError('service', status, message);
        }

        const rawList = pickSkillList(payload);
        const hits: SkillSearchRawHit[] = [];

        for (const entry of rawList) {
            const hit = this.toHit(entry);
            if (hit) hits.push(hit);
        }

        return {
            items: hits,
            requestId: firstText(payload?.request_id, payload?.requestId),
        };
    }

    async buildDownloadAuthHeaders(): Promise<DownloadAuthHeaders> {
        const headers: DownloadAuthHeaders = {
            'User-Agent': this.userAgent,
        };
        const apiKey = this.apiKey;
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        return headers;
    }

    private toHit(value: unknown): SkillSearchRawHit | null {
        if (!value || typeof value !== 'object') return null;
        const rec = value as Record<string, unknown>;

        const apiId = firstText(rec.id, rec.skill_id, rec.skillId);
        const slug = firstText(rec.name, rec.skill_name, rec.skillName);
        const owner = stripAt(
            firstText(
                rec.owner,
                rec.owner_name,
                rec.ownerName,
                rec.author,
                rec.namespace,
            ),
        );

        const inferredRef = owner && slug ? `@${owner}/${slug}` : '';
        const id = apiId || inferredRef || slug;
        if (!id) return null;

        const displayName = firstText(
            rec.display_name,
            rec.displayName,
            rec.title,
            slug,
            id,
        );
        const name = displayName || id;

        const description = firstText(
            rec.description,
            rec.summary,
            rec.description_zh,
            rec.readme,
        );

        const downloadCount = firstNumber(
            rec.downloads,
            rec.download_count,
            rec.downloadCount,
            rec.downloads_count,
            rec.view_count,
        );

        const version = firstText(
            rec.version,
            rec.latest_version,
            rec.latestVersion,
        );

        const tags = toStringArray(rec.tags ?? rec.categories ?? rec.labels);
        const skillRef = toSkillRef(apiId, owner, slug, inferredRef);

        const homepage = this.toAbsoluteUrl(
            firstText(
                rec.homepage,
                rec.url,
                rec.detail_url,
                rec.detailUrl,
            ),
        ) || this.buildHomepage(skillRef || inferredRef || id, owner, slug);

        const explicitDownloadUrl = this.toAbsoluteUrl(
            firstText(
                rec.download_url,
                rec.downloadUrl,
                rec.zip_url,
                rec.zipUrl,
                rec.archive_url,
                rec.archiveUrl,
                rec.package_url,
                rec.packageUrl,
            ),
        );

        const builderContext: ModelScopeDownloadUrlContext = {
            endpoint: this.endpoint,
            openApiBase: this.openApiBase,
            id,
            name,
            ...(owner ? { owner } : {}),
            ...(skillRef || inferredRef
                ? { skillRef: skillRef || inferredRef }
                : {}),
        };

        const builtDownloadUrl = this.downloadUrlBuilder?.(builderContext);
        const zipUrl =
            explicitDownloadUrl
            || (builtDownloadUrl ? this.toAbsoluteUrl(builtDownloadUrl) : '')
            || `${this.openApiBase}/skills/${encodeURIComponent(id)}/download`;

        // SKILL.md 回退入口：优先使用搜索响应里的显式字段，其次 builder，
        // 最后 undefined（不硬猜端点——上层不应把非 SKILL.md URL 当成回退入口）。
        const explicitSkillMdUrl = this.toAbsoluteUrl(
            firstText(
                rec.skill_md_url,
                rec.skillMdUrl,
                rec.readme_url,
                rec.readmeUrl,
                rec.raw_url,
                rec.rawUrl,
            ),
        );
        const builtSkillMdUrl = this.skillMdUrlBuilder?.(builderContext);
        const skillMdUrl =
            explicitSkillMdUrl
            || (builtSkillMdUrl ? this.toAbsoluteUrl(builtSkillMdUrl) : '');

        return {
            id,
            source: this.id,
            name,
            description,
            downloadCount,
            reason: '',
            zipUrl,
            ...(skillMdUrl ? { skillMdUrl } : {}),
            homepage,
            ...(version ? { version } : {}),
            ...(owner ? { ownerHandle: owner } : {}),
            ...(tags ? { tags } : {}),
            ...(skillRef
                ? { installCommand: `modelscope skills add ${skillRef}` }
                : {}),
        };
    }

    private buildHomepage(idOrRef: string, owner?: string, slug?: string): string {
        const ref = owner && slug ? `@${owner}/${slug}` : idOrRef;
        const normalized = ref.startsWith('@') ? ref.slice(1) : ref;
        const slash = normalized.indexOf('/');

        if (slash > 0 && slash < normalized.length - 1) {
            const ownerPart = normalized.slice(0, slash);
            const namePart = normalized.slice(slash + 1);
            return `${this.endpoint}/skills/@${encodeURIComponent(ownerPart)}/${encodeURIComponent(namePart)}`;
        }

        return `${this.endpoint}/skills/${encodeURIComponent(ref)}`;
    }

    private toAbsoluteUrl(value: string): string {
        if (!value) return '';
        if (/^https?:\/\//i.test(value)) return value;
        return `${this.endpoint}${value.startsWith('/') ? '' : '/'}${value}`;
    }
}

interface ModelScopeEnvelope {
    success?: unknown;
    code?: unknown;
    message?: unknown;
    error?: unknown;
    data?: unknown;
    request_id?: unknown;
    requestId?: unknown;
}

function pickSkillList(payload: ModelScopeEnvelope | undefined): unknown[] {
    if (!payload) return [];
    return pickArray(payload as Record<string, unknown>);
}

function pickArray(obj: Record<string, unknown>): unknown[] {
    for (const key of ['skills', 'items', 'list', 'records', 'results', 'result', 'data']) {
        const value = obj[key];
        if (Array.isArray(value)) return value;
        if (value && typeof value === 'object') {
            const nested = pickArray(value as Record<string, unknown>);
            if (nested.length) return nested;
        }
    }
    return [];
}

function normalizeEndpoint(value: string): string {
    return value.trim().replace(/\/+$/, '');
}

function clampLimit(n: number): number {
    if (!Number.isFinite(n)) return 8;
    return Math.max(1, Math.min(100, Math.trunc(n)));
}

function firstText(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === 'string' && value.trim()) return value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return '';
}

function firstNumber(...values: unknown[]): number {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim()) {
            const parsed = Number(value);
            if (Number.isFinite(parsed)) return parsed;
        }
    }
    return 0;
}

function toStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;

    const out: string[] = [];
    for (const item of value) {
        if (typeof item === 'string' && item.trim()) {
            out.push(item.trim());
        } else if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            const text = firstText(rec.name, rec.label, rec.value, rec.title);
            if (text) out.push(text);
        }
    }
    return out.length ? out : undefined;
}

function stripAt(value: string): string {
    return value.replace(/^@+/, '');
}

function toSkillRef(
    id: string,
    owner: string,
    slug: string,
    inferredRef: string,
): string | undefined {
    const candidates = [
        owner && slug ? `@${owner}/${slug}` : '',
        inferredRef,
        id,
    ];

    for (const candidate of candidates) {
        const ref = makeSafeSkillRef(candidate);
        if (ref) return ref;
    }
    return undefined;
}

function makeSafeSkillRef(value: string): string | undefined {
    const ref = value.trim();
    if (!ref) return undefined;
    if (!/^@[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref)) {
        return undefined;
    }
    return ref;
}