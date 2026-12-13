// packages/main/src/libs/search/skill/skill-hub.ts
import { getRunnerContext } from '$libs/project/controllers/runner.js';
import Logger from 'electron-log/main.js';
import { aggregateSearch } from './aggregate.js';
import type { SkillFinderApiClientOptions } from './api-client.js';
import { SkillFinderApiClient } from './api-client.js';
import { SkillApiError } from './errors.js';
import { ClawHubSearchProvider } from './providers/clawhub-provider.js';
import { MeyoSearchProvider } from './providers/meyo-provider.js';
import { ModelScopeSearchProvider } from './providers/modelscope-provider.js';
import type { SkillSearchProvider } from './providers/provider.js';
import { SkillHubSearchProvider } from './providers/skillhub-provider.js';
import type {
    DownloadAuthHeaders,
    KnownDownloadEntry,
    SearchSkillsOptions,
    SkillSearchResult,
} from './types.js';

// 保持公共 API 稳定：
// - `MeyoSearchProvider` 已迁至 `providers/meyo-provider.ts`；
// - `ModelScopeSearchProvider` 位于 `providers/modelscope-provider.ts`；
// - `toHandle` 已迁至 `download-handle.ts`；
// - `SkillSearchProvider` 接口由 `providers/provider.ts` 收口（本文件只是 re-export）。
// 这里统一 re-export，外部 `import { X } from './skill-hub.js'` 路径不变。
export { toHandle } from './download-handle.js';
export { MeyoSearchProvider } from './providers/meyo-provider.js';
export { ModelScopeSearchProvider } from './providers/modelscope-provider.js';
export type { SkillSearchProvider };

/**
 * 会话存储中所有 download 信息的唯一 key。
 *
 * 不能为每个 URL 分配独立 key：`ctx.store` 是所有模块共享的平面命名空间。
 *
 * 语义：**本次会话已命中过的全部下载入口**（不只 auth 源）。
 * 这是 `loadWebSkillById` 反查 `handle -> zipUrl` 的唯一来源，
 * 因此所有 provider 都必须写入——`supportsDownloadAuth` 只描述
 * "是否需要 Authorization"，不影响落库与否。
 */
export const SKILL_SEARCH_DOWNLOAD_AUTH_KEY = 'skill_search.download_auth_map';

interface DownloadAuthEntry {
    handle: string;
    headers: DownloadAuthHeaders;
    savedAt: number;
    /**
     * 技能展示名，仅用于会话内权限请求 / 排障展示。
     * 旧会话条目可能没有该字段，读取侧必须按可选处理。
     */
    name?: string;
    /**
     * 技能简介，仅用于会话内权限请求 / 排障展示。
     * 写入时保留原文，展示层负责截断。
     */
    description?: string;
}

type DownloadAuthMap = Record<string, DownloadAuthEntry>;

export interface SkillHubOptions extends SkillFinderApiClientOptions {
    defaultRef?: string;
    skillVersion?: string;
    agentType?: string;
    apiClient?: SkillFinderApiClient;
    /** 是否启用 SkillHub（Tencent）搜索源。默认 true。 */
    enableSkillHub?: boolean;
    /** 是否启用 ClawHub（OpenClaw）搜索源。默认 true。 */
    enableClawHub?: boolean;
    /** 是否启用 ModelScope（ModelScope Skills Center）搜索源。默认 true。 */
    enableModelScope?: boolean;
    /** SkillHub 的 `X-API-Key`（可选；不配置则不带）。 */
    skillHubApiKey?: string;
    /** 覆盖 SkillHub base URL。 */
    skillHubBaseUrl?: string;
    /** 覆盖 ClawHub base URL。 */
    clawHubBaseUrl?: string;
    /** ModelScope 站点根地址（默认 https://modelscope.cn；国际站 https://www.modelscope.ai）。 */
    modelScopeEndpoint?: string;
    /** ModelScope API token；未配置时读取 MODELSCOPE_API_KEY。 */
    modelScopeApiKey?: string;
    /** 禁用某些 provider（按 id）。 */
    disabledProviders?: string[];
    /** 聚合层默认总预算（毫秒）。 */
    aggregateTimeoutMs?: number;
    /** 逐源默认超时（毫秒）。 */
    perProviderTimeoutMs?: number;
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
 * - **多源聚合**：只向聚合层暴露原始 provider；排序/去重/截断由
 *   `aggregate.ts` 收口。任何单个 provider 失败都不会让整体失败
 *   （除非所有 provider 都失败）。
 *
 * 本类本身的职责：**注册 provider + 调用聚合层 + 会话 auth map 的读写**。
 * provider 的具体实现、rerank、句柄生成都在独立文件中。
 */
export class SkillHub {
    private readonly providers = new Map<string, SkillSearchProvider>();

    private readonly defaultRef: string;

    private readonly defaultSkillVersion: string;

    private readonly agentType?: string;

    /**
     * 保留一个强类型引用，仅用于 `getLastSearchRequestId()` —— Meyo 独有的
     * requestId 能力不在 `SkillSearchProvider` 通用接口里。
     */
    private readonly meyo: MeyoSearchProvider;

    private readonly aggregateTimeoutMs?: number;

    private readonly perProviderTimeoutMs?: number;

    constructor(options: SkillHubOptions = {}) {
        const api = options.apiClient ?? new SkillFinderApiClient(options);
        this.defaultRef = options.defaultRef ?? DEFAULT_HUB_REF;
        this.defaultSkillVersion = options.skillVersion ?? DEFAULT_HUB_SKILL_VERSION;
        this.agentType = options.agentType;
        this.aggregateTimeoutMs = options.aggregateTimeoutMs;
        this.perProviderTimeoutMs = options.perProviderTimeoutMs;

        this.meyo = new MeyoSearchProvider(api, {
            defaultRef: this.defaultRef,
            defaultSkillVersion: this.defaultSkillVersion,
            agentType: this.agentType,
        });
        this.register(this.meyo);

        const disabled = new Set(options.disabledProviders ?? []);

        if (options.enableSkillHub !== false && !disabled.has('skillhub')) {
            this.register(
                new SkillHubSearchProvider(api, {
                    baseUrl: options.skillHubBaseUrl,
                    apiKey: options.skillHubApiKey,
                    userAgent: options.userAgent,
                }),
            );
        }

        if (options.enableClawHub !== false && !disabled.has('clawhub')) {
            this.register(
                new ClawHubSearchProvider(api, {
                    baseUrl: options.clawHubBaseUrl,
                    userAgent: options.userAgent,
                }),
            );
        }

        if (options.enableModelScope !== false && !disabled.has('modelscope')) {
            this.register(
                new ModelScopeSearchProvider(api, {
                    endpoint: options.modelScopeEndpoint,
                    apiKey: options.modelScopeApiKey,
                    userAgent: options.userAgent,
                }),
            );
        }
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
     * 搜索技能（多源聚合）。
     *
     * 关键语义：
     * - **只有全部 provider 都失败** 才返回 `error`；任一 provider 成功
     *   （哪怕 0 条）都算正常返回。
     * - 每个 provider 有自己的超时；聚合层还有一个总预算兜底。
     * - 结果已按跨源 rerank 排好序并截断到 `options.limit`。
     * - 命中的 zipUrl 全部写入会话 map（**无论该源是否需要 auth**），
     *   这样 `loadWebSkillById` 才能从 `handle` 反查下载入口。
     *   `supportsDownloadAuth` 只描述"是否需要 Authorization"，不再参与落库过滤。
     * - 同时写入 `name` / `description`（若可用），供后续权限请求展示；
     *   这不参与下载逻辑，只是会话内元数据。
     */
    async search(
        query: string,
        options: SearchSkillsOptions & { providerId?: string } = {},
    ): Promise<SkillSearchResult> {
        const ctx = getRunnerContext();
        if (!ctx || !ctx.signal) {
            // 这是典型的"调用链错位"信号（在非 runner 环境调用），
            // 给 warn 便于排查"为什么搜索永远返回空"。
            Logger.warn(
                '[Skill.Search] SkillHub.search 被调用但不在 runner 会话内；' +
                '返回 search_service_error。请检查调用链是否运行在 runner 上。',
            );
            return {
                community: [],
                requestId: '',
                searchMethods: this.emptyCounts(),
                error: {
                    code: 'search_service_error',
                    message: '搜索必须在 runner 会话内执行',
                },
            };
        }
        if (ctx.signal.aborted) {
            // 用户取消属正常流程，用 debug 留痕即可，避免刷 warn。
            Logger.debug('[Skill.Search] SkillHub.search 入口处被取消（signal.aborted）');
            return {
                community: [],
                requestId: '',
                searchMethods: this.emptyCounts(),
                error: { code: 'search_timeout', message: '搜索已被取消' },
            };
        }

        let providers: SkillSearchProvider[];
        if (options.providerId) {
            const p = this.providers.get(options.providerId);
            if (!p) {
                // 用户/上层传错 id，返回结构化 error；不打 warn，避免上层
                // 通过 error 字段直接排查即可。
                return {
                    community: [],
                    requestId: '',
                    searchMethods: this.emptyCounts(),
                    error: {
                        code: 'search_service_error',
                        message: `unknown provider: ${options.providerId}`,
                    },
                };
            }
            if (!p.supportsSearch) {
                return {
                    community: [],
                    requestId: '',
                    searchMethods: this.emptyCounts(),
                    error: {
                        code: 'search_service_error',
                        message: `provider "${p.id}" does not support search`,
                    },
                };
            }
            providers = [p];
        } else {
            providers = Array.from(this.providers.values()).filter((p) => p.supportsSearch);
        }

        if (providers.length === 0) {
            // 这是典型的配置问题（把全部 provider 都关了），
            // 导致上层拿到"没有可用搜索源"。
            Logger.warn(
                `[Skill.Search] 没有可用的搜索源；已注册 provider=` +
                `${JSON.stringify(Array.from(this.providers.keys()))}，` +
                `请检查 enableSkillHub / enableClawHub / enableModelScope / disabledProviders 配置。`,
            );
            return {
                community: [],
                requestId: '',
                searchMethods: {},
                error: {
                    code: 'search_service_error',
                    message: '没有可用的搜索源',
                },
            };
        }

        try {
            const aggregated = await aggregateSearch(
                providers,
                query,
                {
                    ...options,
                    agentType: options.agentType ?? this.agentType,
                    ref: options.ref ?? this.defaultRef,
                    skillVersion: options.skillVersion ?? this.defaultSkillVersion,
                    aggregateTimeoutMs:
                        options.aggregateTimeoutMs ?? this.aggregateTimeoutMs,
                    perProviderTimeoutMs:
                        options.perProviderTimeoutMs ?? this.perProviderTimeoutMs,
                },
                ctx.signal,
            );

            // 步骤 1：收集「出现在最终结果里」的 **全部** provider（同一 provider 去重）。
            // 关键点：不按 `supportsDownloadAuth` 过滤。SkillHub / ClawHub / ModelScope
            // 虽然公开下载可能不需要 Authorization，但它们的 zipUrl 仍必须落库，否则
            // `loadWebSkillById` 无法从 handle 反查下载入口，网络技能会直接
            // 卡在"未找到下载凭据"。三者 buildDownloadAuthHeaders 都是纯同步
            // 轻量实现（最多带 UA / token），不会引入额外 IO。
            const byId = new Map(providers.map((p) => [p.id, p]));
            const neededProviders = new Map<string, SkillSearchProvider>();
            for (const item of aggregated.items) {
                const provider = byId.get(item.source);
                if (!provider) continue;
                neededProviders.set(provider.id, provider);
            }

            // 步骤 2：并行计算 auth headers。provider 数量少（≤4），
            // `buildDownloadAuthHeaders()` 本身轻量（最多一次磁盘读取），
            // `Promise.allSettled` 一次性发起不会带来额外开销。
            // 语义：单源失败被跳过，不影响其它源；该源之后下载自然失败，
            // 由下载组件上报——**但必须把原因记进日志**，否则上层只看到
            // "未找到下载凭据"，无法区分是"根本没写"还是"写的时候抛错了"。
            const authSettled = await Promise.allSettled(
                Array.from(neededProviders.values()).map(async (provider) => {
                    try {
                        return {
                            id: provider.id,
                            headers: await provider.buildDownloadAuthHeaders(),
                        };
                    } catch (error) {
                        Logger.warn(
                            `[Skill.Search] provider "${provider.id}" 计算下载凭据失败，` +
                            `该源本次命中的 webskill 将无法完成下载：` +
                            `${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
                        );
                        throw error;
                    }
                }),
            );

            const headersById = new Map<string, DownloadAuthHeaders>();
            for (const result of authSettled) {
                if (result.status === 'fulfilled') {
                    headersById.set(result.value.id, result.value.headers);
                }
            }

            // 步骤 3：**所有**命中的 zipUrl 都写入会话 map。headers 可能是
            // 完整 Bearer（Meyo / ModelScope），也可能仅是 UA（SkillHub / ClawHub）。
            // 下载组件从 `resolveDownloadAuth(handle)` 读到即为此处内容，
            // 缺失 Authorization 的源下载时自然不带 Bearer —— 这是预期行为。
            // 同时保存 name / description，供 `loadWebSkillById` 权限请求展示；
            // 这些字段不参与 auth / 下载逻辑，旧条目缺失时读取侧按可选处理。
            for (const item of aggregated.items) {
                const headers = headersById.get(item.source);
                if (!headers) continue;
                this.writeAuthEntry(item.zipUrl, item.downloadHandle, headers, ctx, {
                    name: item.name,
                    description: item.description,
                });
            }

            return {
                community: aggregated.items,
                requestId: aggregated.requestId,
                searchMethods: aggregated.counts,
            };
        } catch (err) {
            // 参数问题向上抛（invalid-input）；其它归因为内部错误。
            if (err instanceof SkillApiError && err.kind === 'invalid-input') {
                throw err;
            }
            // 全部源失败属于整体故障，用 error 级别记录（带上 query 与 provider
            // 列表），这样排查时可以配合 aggregate 层每条 `provider ... 失败`
            // 的 warn 一起看，定位是哪一个源、什么原因。
            Logger.error(
                `[Skill.Search] 全部搜索源均不可用 (query=${JSON.stringify(query)}, ` +
                `providers=${providers.map((p) => p.id).join(',')})`,
                err,
            );
            return {
                community: [],
                requestId: '',
                searchMethods: this.emptyCounts(),
                error: {
                    code: 'search_service_error',
                    message: '所有搜索源均不可用',
                },
            };
        }
    }

    /**
     * 根据 `zipUrl` 或 `downloadHandle` 取出下载 headers。
     * - 未命中（会话未发过 search）返回 `null`；
     * - 不需要 Authorization 的源（SkillHub / ClawHub）返回只含 UA 的对象，
     *   不会返回 `null`——`loadWebSkillById` 依赖它做"是否曾经搜索过"的判定；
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

    /**
     * 列出当前会话中已缓存的下载凭据（**安全视图**，不含 headers / token）。
     *
     * 返回 `KnownDownloadEntry[]`（公共类型，见 `types.ts`）：
     * - `name` / `description` 为可选展示元数据，可能因旧会话条目或 provider
     *   未提供而缺失，调用方必须允许缺失。
     */
    listKnownDownloads(): KnownDownloadEntry[] {
        const map = this.readAuthMap(requireCtx());
        return Object.entries(map).map(([zipUrl, entry]) => ({
            zipUrl,
            handle: entry.handle,
            savedAt: entry.savedAt,
            name: entry.name,
            description: entry.description,
        }));
    }

    /** 清空会话 auth map（写空对象，不依赖宿主对 setVar 空值的特殊处理）。 */
    clearSessionAuth(): void {
        requireCtx().setVar(SKILL_SEARCH_DOWNLOAD_AUTH_KEY, {});
    }

    // ----- 内部 -----

    private emptyCounts(): Record<string, number> {
        const counts: Record<string, number> = {};
        for (const id of this.providers.keys()) counts[id] = 0;
        return counts;
    }

    private writeAuthEntry(
        zipUrl: string,
        handle: string,
        headers: DownloadAuthHeaders,
        ctx: RunnerCtx,
        meta: { name?: string; description?: string } = {},
    ): void {
        const map = this.readAuthMap(ctx);
        const name = typeof meta.name === 'string' ? meta.name.trim() : '';
        const description =
            typeof meta.description === 'string' ? meta.description.trim() : '';

        map[zipUrl] = {
            handle,
            headers,
            savedAt: Date.now(),
            ...(name ? { name } : {}),
            ...(description ? { description } : {}),
        };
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