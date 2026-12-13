// packages/main/src/libs/search/skill/skill-finder-manager.ts
import type { SkillFinderApiClientOptions } from './api-client.js';
import { SkillFinderApiClient } from './api-client.js';
import type { SkillHubOptions } from './skill-hub.js';
import { DEFAULT_HUB_REF, DEFAULT_HUB_SKILL_VERSION, SkillHub } from './skill-hub.js';
import type {
    DownloadAuthHeaders,
    KnownDownloadEntry,
    SearchSkillsOptions,
    SkillSearchResult,
} from './types.js';

export const DEFAULT_SKILL_FINDER_VERSION = DEFAULT_HUB_SKILL_VERSION;
export const DEFAULT_REF = DEFAULT_HUB_REF;

export interface SkillFinderManagerOptions extends SkillFinderApiClientOptions {
    /** 复用外部构造的 api client。 */
    apiClient?: SkillFinderApiClient;
    defaultRef?: string;
    skillVersion?: string;
    agentType?: string;
    // ── 以下透传给 SkillHub，允许上层按需开关 / 覆盖 ──
    enableSkillHub?: boolean;
    enableClawHub?: boolean;
    enableModelScope?: boolean;
    skillHubApiKey?: string;
    skillHubBaseUrl?: string;
    clawHubBaseUrl?: string;
    modelScopeEndpoint?: string;
    modelScopeApiKey?: string;
    disabledProviders?: string[];
    aggregateTimeoutMs?: number;
    perProviderTimeoutMs?: number;
}

/**
 * Skill Search 统一门面。
 *
 * **无会话状态**：不保存 `IRunnerContext`、不缓存 auth map。
 * `search()` / `resolveDownloadAuth()` 等方法的实现，每一步都在入口处现取 ctx
 * （由 `SkillHub` 内部负责），因此这个类可以放心作为进程级单例长期复用。
 *
 * 只做搜索，并为后续下载/安装组件暴露：
 * - `community[i].zipUrl`：下载地址（不含 token）；
 * - `community[i].downloadHandle`：会话级句柄；
 * - `community[i].source`：来源 provider id（`meyo` / `skillhub` / `clawhub` / `modelscope`）；
 * - `community[i].installCommand`：源提供的推荐安装命令（当前仅 ModelScope 提供）；
 * - `resolveDownloadAuth()`：根据 url / handle 取请求头；
 * - `clearSessionAuth()`：会话结束可选清理。
 *
 * 安装/卸载/解压/版本检查等能力全部由外部组件完成，本模块不提供。
 *
 * 多源变更：`SkillHub` 默认注册 Meyo + SkillHub + ClawHub + ModelScope；
 * 可通过 `disabledProviders` / `enableSkillHub` / `enableClawHub` / `enableModelScope` 关闭。
 */
export class SkillFinderManager {
    readonly api: SkillFinderApiClient;

    readonly hub: SkillHub;

    constructor(options: SkillFinderManagerOptions = {}) {
        this.api = options.apiClient ?? new SkillFinderApiClient(options);
        const hubOptions: SkillHubOptions = {
            ...options,
            apiClient: this.api,
        };
        this.hub = new SkillHub(hubOptions);
    }

    get version(): string {
        return DEFAULT_HUB_SKILL_VERSION;
    }

    /** 最近一次成功 search 的 requestId（跨调用观测用，非会话状态）。 */
    getLastSearchRequestId(): string | null {
        return this.hub.getLastSearchRequestId();
    }

    /** 当前注册的全部 provider id（便于上层观测/降级）。 */
    listProviders(): string[] {
        return this.hub.listProviders();
    }

    /** 语义搜索技能（多源聚合）。返回带 `zipUrl` + `downloadHandle` + `source` 的结果。 */
    search(query: string, options: SearchSkillsOptions = {}): Promise<SkillSearchResult> {
        return this.hub.search(query, options);
    }

    /** 根据 `zipUrl` 或 `downloadHandle` 解析下载 auth。 */
    resolveDownloadAuth(zipUrlOrHandle: string): DownloadAuthHeaders | null {
        return this.hub.resolveDownloadAuth(zipUrlOrHandle);
    }

    /**
     * 列出当前会话中已缓存的下载凭据（**安全视图**，不含 headers / token）。
     *
     * 返回 `KnownDownloadEntry[]`（公共类型，见 `types.ts`）。
     * `name` / `description` 为可选展示元数据，可能因旧会话条目或 provider
     * 未提供而缺失；调用方必须允许缺失。
     */
    listKnownDownloads(): KnownDownloadEntry[] {
        return this.hub.listKnownDownloads();
    }

    /** 清空会话 auth map。 */
    clearSessionAuth(): void {
        this.hub.clearSessionAuth();
    }
}