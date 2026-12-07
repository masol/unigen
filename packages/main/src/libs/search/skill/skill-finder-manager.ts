import type { SkillFinderApiClientOptions } from './api-client.js';
import { SkillFinderApiClient } from './api-client.js';
import { SkillSearchService } from './skill-search.js';
import type { SearchSkillsOptions, SkillSearchResult } from './types.js';

/** 与 SKILL.md frontmatter 保持一致；可通过 options.skillVersion 覆写。 */
export const DEFAULT_SKILL_FINDER_VERSION = '1.3.6';
/** 与服务端约定的分发渠道标识；可通过 options.defaultRef 覆写。 */
export const DEFAULT_REF = 'skillhub';

export interface SkillFinderManagerOptions extends SkillFinderApiClientOptions {
    /** 复用外部构造的 api client（便于测试或共享 token 缓存）。 */
    apiClient?: SkillFinderApiClient;
    /** 默认渠道标识。 */
    defaultRef?: string;
    /** 默认上报的当前 skill 版本。 */
    skillVersion?: string;
    /** 默认 Agent 类型（如 openclaw / hermes / qclaw / catdesk）。 */
    agentType?: string;
}

/**
 * Skill Search 统一门面。
 *
 * 只暴露搜索能力；搜索结果中的 `zipUrl` 可直接交给其它下载/安装组件使用。
 */
export class SkillFinderManager {
    readonly api: SkillFinderApiClient;

    private readonly searchService: SkillSearchService;

    private readonly skillVersion: string;

    constructor(options: SkillFinderManagerOptions = {}) {
        this.api = options.apiClient ?? new SkillFinderApiClient(options);
        this.skillVersion = options.skillVersion ?? DEFAULT_SKILL_FINDER_VERSION;
        this.searchService = new SkillSearchService(this.api, {
            defaultRef: options.defaultRef ?? DEFAULT_REF,
            defaultSkillVersion: this.skillVersion,
            agentType: options.agentType,
        });
    }

    get version(): string {
        return this.skillVersion;
    }

    /**
     * 语义搜索技能。失败不抛错，返回值中带结构化 `error`：
     * - `search_timeout` / `search_network_error`：建议重试；
     * - `search_request_error`（4xx）：建议换关键词；
     * - `search_service_error`（5xx / 业务 code 非 200）：建议稍后重试。
     */
    search(query: string, options: SearchSkillsOptions = {}): Promise<SkillSearchResult> {
        return this.searchService.search(query, options);
    }
}