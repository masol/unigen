import { getRunnerContext } from '$libs/project/controllers/runner.js';
import { createHash } from 'node:crypto';
import type { SkillFinderApiClientOptions } from './api-client.js';
import { SkillFinderApiClient } from './api-client.js';
import { SkillApiError } from './errors.js';
import type { SkillSearchHit, SkillSearchRawResult } from './skill-search.js';
import { SkillSearchService } from './skill-search.js';
import type {
    DownloadAuthHeaders,
    SearchSkillsOptions,
    SkillSearchError,
    SkillSearchResult,
    SkillSearchResultItem,
} from './types.js';

/**
 * 会话存储中所有 download auth 的唯一 key。
 *
 * 不能为每个 URL 分配独立 key：`ctx.store` 是所有模块共享的平面命名空间。
 */
export const SKILL_SEARCH_DOWNLOAD_AUTH_KEY = 'skill_search.download_auth_map';

interface DownloadAuthEntry {
    handle: string;
    headers: DownloadAuthHeaders;
    savedAt: number;
}

type DownloadAuthMap = Record<string, DownloadAuthEntry>;

/** 搜索 provider 抽象；未来可接入其它引擎（SkillHub CLI / ClawHub / 私有市场）。 */
export interface SkillSearchProvider {
    readonly id: string;
    readonly supportsSearch: boolean;
    search(
        query: string,
        options: SearchSkillsOptions,
        signal: AbortSignal,
    ): Promise<SkillSearchRawResult>;
    buildDownloadAuthHeaders(): Promise<DownloadAuthHeaders>;
}

/** Meyo（DeepSkill Market）搜索 provider。 */
export class MeyoSearchProvider implements SkillSearchProvider {
    public readonly id = 'meyo';
    public readonly supportsSearch = true;

    private readonly service: SkillSearchService;

    constructor(
        api: SkillFinderApiClient,
        options: { defaultRef: string; defaultSkillVersion: string; agentType?: string },
    ) {
        this.service = new SkillSearchService(api, options);
    }

    search(
        query: string,
        options: SearchSkillsOptions,
        signal: AbortSignal,
    ): Promise<SkillSearchRawResult> {
        return this.service.search(query, options, signal);
    }

    buildDownloadAuthHeaders(): Promise<DownloadAuthHeaders> {
        return this.service.buildDownloadAuthHeaders();
    }

    getLastRequestId(): string | null {
        return this.service.getLastRequestId();
    }
}

export interface SkillHubOptions extends SkillFinderApiClientOptions {
    defaultRef?: string;
    skillVersion?: string;
    agentType?: string;
    apiClient?: SkillFinderApiClient;
}

export const DEFAULT_HUB_REF = 'skillhub';
export const DEFAULT_HUB_SKILL_VERSION = '1.3.6';

/**
 * 对 runner context 的最小依赖面。
 * 通过结构化类型声明，让本模块不 import runner 相关类型（保持依赖方向单向）。
 */
interface RunnerCtx {
    readonly signal: AbortSignal;
    getVar(name: string): unknown | null;
    setVar(name: string, value: unknown): void;
}

/**
 * SkillHub：多 provider 门面 + 会话级下载凭据管理。
 *
 * **设计约束（重要）**：
 * - **不持有 ctx**。所有需要 ctx 的方法都在入口处 `getRunnerContext()` 现取。
 *   这让 `SkillHub` 成为无状态组件，可以被进程级单例长期复用。
 * - **不构造请求时依赖 ctx 存在**。若某次调用不在 runner 会话内，
 *   `search()` 返回结构化错误（而非抛错），`resolveDownloadAuth()` 等抛 `SkillApiError`。
 * - **不缓存** auth map 到实例变量。auth map 是「会话变量」，只存在于 `ctx.store` 中；
 *   每次都从 store 读、写回 store。
 */
export class SkillHub {
    private readonly providers = new Map<string, SkillSearchProvider>();

    private readonly defaultRef: string;

    private readonly defaultSkillVersion: string;

    private readonly agentType?: string;

    private readonly meyo: MeyoSearchProvider;

    constructor(options: SkillHubOptions = {}) {
        const api = options.apiClient ?? new SkillFinderApiClient(options);
        this.defaultRef = options.defaultRef ?? DEFAULT_HUB_REF;
        this.defaultSkillVersion = options.skillVersion ?? DEFAULT_HUB_SKILL_VERSION;
        this.agentType = options.agentType;

        this.meyo = new MeyoSearchProvider(api, {
            defaultRef: this.defaultRef,
            defaultSkillVersion: this.defaultSkillVersion,
            agentType: this.agentType,
        });
        this.register(this.meyo);
    }

    register(provider: SkillSearchProvider): void {
        if (this.providers.has(provider.id)) {
            throw new SkillApiError('invalid-input', 0, `duplicate provider id: ${provider.id}`);
        }
        this.providers.set(provider.id, provider);
    }

    listProviders(): string[] {
        return Array.from(this.providers.keys());
    }

    getLastSearchRequestId(): string | null {
        return this.meyo.getLastRequestId();
    }

    /**
     * 搜索技能。失败不抛错（`invalid-input` 除外），返回值带结构化 `error`。
     *
     * 发现结果命中时，会把 `zipUrl → auth headers` **覆盖式**写入会话 auth map；
     * auth map 存放在调用期的 ctx 里（若 ct 缺失则不写、并返回错误）。
     */
    async search(
        query: string,
        options: SearchSkillsOptions & { providerId?: string } = {},
    ): Promise<SkillSearchResult> {
        const ctx = getRunnerContext();
        if (!ctx || !ctx.signal) {
            return {
                community: [],
                requestId: '',
                searchMethods: { deep: 0 },
                error: {
                    code: 'search_service_error',
                    message: '搜索必须在 runner 会话内执行',
                },
            };
        }
        if (ctx.signal.aborted) {
            return {
                community: [],
                requestId: '',
                searchMethods: { deep: 0 },
                error: { code: 'search_timeout', message: '搜索已被取消' },
            };
        }

        const provider = this.providers.get(options.providerId ?? this.meyo.id);
        if (!provider) {
            const error: SkillSearchError = {
                code: 'search_service_error',
                message: `unknown provider: ${options.providerId}`,
            };
            return { community: [], requestId: '', searchMethods: { deep: 0 }, error };
        }
        if (!provider.supportsSearch) {
            const error: SkillSearchError = {
                code: 'search_service_error',
                message: `provider "${provider.id}" does not support search`,
            };
            return { community: [], requestId: '', searchMethods: { deep: 0 }, error };
        }

        const raw = await provider.search(
            query,
            {
                agentType: options.agentType ?? this.agentType,
                ref: options.ref ?? this.defaultRef,
                skillVersion: options.skillVersion ?? this.defaultSkillVersion,
                timeoutMs: options.timeoutMs,
            },
            ctx.signal,
        );

        if (raw.error) {
            return {
                community: [],
                requestId: raw.requestId,
                searchMethods: { deep: 0 },
                error: raw.error,
            };
        }

        const auth = raw.items.length ? await provider.buildDownloadAuthHeaders() : undefined;
        const community = raw.items.map((item) => this.decorateHit(item, auth, ctx));
        return {
            community,
            requestId: raw.requestId,
            searchMethods: { deep: community.length },
        };
    }

    /**
     * 根据 `zipUrl` 或 `downloadHandle` 取出下载 auth。
     * - 未命中（会话未发过 search）返回 `null`；
     * - 不在会话内时抛 `SkillApiError('invalid-input')`。
     */
    resolveDownloadAuth(zipUrlOrHandle: string): DownloadAuthHeaders | null {
        const map = this.readAuthMap(requireCtx());
        const direct = map[zipUrlOrHandle];
        if (direct) return direct.headers;
        for (const entry of Object.values(map)) {
            if (entry.handle === zipUrlOrHandle) return entry.headers;
        }
        return null;
    }

    /** 列出当前会话中已缓存的下载凭据（不含明文 token）。 */
    listKnownDownloads(): Array<{ zipUrl: string; handle: string; savedAt: number }> {
        const map = this.readAuthMap(requireCtx());
        return Object.entries(map).map(([zipUrl, entry]) => ({
            zipUrl,
            handle: entry.handle,
            savedAt: entry.savedAt,
        }));
    }

    /** 清空会话 auth map（写空对象，不依赖宿主对 setVar 空值的特殊处理）。 */
    clearSessionAuth(): void {
        requireCtx().setVar(SKILL_SEARCH_DOWNLOAD_AUTH_KEY, {});
    }

    // ----- 内部 -----

    private decorateHit(
        item: SkillSearchHit,
        auth: DownloadAuthHeaders | undefined,
        ctx: RunnerCtx,
    ): SkillSearchResultItem {
        const handle = toHandle(item.zipUrl);
        if (auth) {
            this.writeAuthEntry(item.zipUrl, handle, auth, ctx);
        }
        return {
            name: item.name,
            description: item.description,
            downloadCount: item.downloadCount,
            reason: item.reason,
            zipUrl: item.zipUrl,
            downloadHandle: handle,
        };
    }

    private writeAuthEntry(
        zipUrl: string,
        handle: string,
        headers: DownloadAuthHeaders,
        ctx: RunnerCtx,
    ): void {
        const map = this.readAuthMap(ctx);
        map[zipUrl] = { handle, headers, savedAt: Date.now() };
        ctx.setVar(SKILL_SEARCH_DOWNLOAD_AUTH_KEY, map);
    }

    private readAuthMap(ctx: RunnerCtx): DownloadAuthMap {
        const raw = ctx.getVar(SKILL_SEARCH_DOWNLOAD_AUTH_KEY);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        return raw as DownloadAuthMap;
    }
}

/** 每次调用现取 ctx；缺失则抛错。 */
function requireCtx(): RunnerCtx {
    const ctx = getRunnerContext();
    if (!ctx || typeof ctx.getVar !== 'function' || typeof ctx.setVar !== 'function' || !ctx.signal) {
        throw new SkillApiError(
            'invalid-input',
            0,
            'operation requires an active runner session (getRunnerContext() unavailable)',
        );
    }
    return ctx;
}

/** 会话 handle：sha1 短摘要；稳定、不含 token。 */
function toHandle(zipUrl: string): string {
    return createHash('sha1').update(zipUrl).digest('hex').slice(0, 16);
}