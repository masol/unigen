// packages/main/src/libs/search/skill/providers/meyo-provider.ts
import type { SkillFinderApiClient } from '../api-client.js';
import { SkillApiError } from '../errors.js';
import { SkillSearchService } from '../skill-search.js';
import type {
    DownloadAuthHeaders,
    SearchSkillsOptions,
    SkillSearchError,
    SkillSearchRawResult,
} from '../types.js';
import type { SkillSearchProvider } from './provider.js';

/**
 * Meyo（DeepSkill Market）搜索 provider。
 *
 * 与 SkillHub / ClawHub provider 保持结构一致，只负责：
 * - 调用 `SkillSearchService`；
 * - 把服务层返回的**结构化错误**翻译成抛错（供聚合层统一降级）；
 * - 补齐 `source` / `id`，让聚合层对每个源的处理保持一致。
 *
 * `downloadHandle` 不在此生成——由聚合层统一 `toHandle(source:id)`。
 */
export class MeyoSearchProvider implements SkillSearchProvider {
    public readonly id = 'meyo';
    public readonly supportsSearch = true;
    public readonly supportsDownloadAuth = true;

    private readonly service: SkillSearchService;

    constructor(
        api: SkillFinderApiClient,
        options: { defaultRef: string; defaultSkillVersion: string; agentType?: string },
    ) {
        this.service = new SkillSearchService(api, options);
    }

    async search(
        query: string,
        options: SearchSkillsOptions,
        signal: AbortSignal,
    ): Promise<SkillSearchRawResult> {
        const raw = await this.service.search(query, options, signal);

        // `SkillSearchService.search` 的契约是「不抛错、返回结构化 error」
        // （兼容老调用方）；provider 层必须把它翻译成抛错，否则当 Meyo 服务
        // 本身失败（返回 0 条 + error）时，聚合层会当作"成功但 0 命中"，
        // 掩盖"所有源都挂了"的状态，上层拿不到 error。
        if (raw.error) {
            throw toSkillApiError(raw.error);
        }

        // Meyo 的 search 返回 SkillSearchHit 结构，缺 source / id；
        // 在这里补齐，让聚合层对每个源的处理保持一致。
        return {
            requestId: raw.requestId,
            items: raw.items.map((item) => ({
                id: item.name,
                source: this.id,
                name: item.name,
                description: item.description,
                downloadCount: item.downloadCount,
                reason: item.reason,
                zipUrl: item.zipUrl,
            })),
        };
    }

    buildDownloadAuthHeaders(): Promise<DownloadAuthHeaders> {
        return this.service.buildDownloadAuthHeaders();
    }

    /**
     * Meyo 特有能力：最近一次成功 search 的服务端 requestId。
     * 不走 `SkillSearchProvider` 接口（其它源没有这个语义），
     * 由 `SkillHub.getLastSearchRequestId()` 直接透传。
     */
    getLastRequestId(): string | null {
        return this.service.getLastRequestId();
    }
}

function toSkillApiError(err: SkillSearchError): SkillApiError {
    switch (err.code) {
        case 'search_timeout':
            return new SkillApiError('timeout', err.httpStatus ?? 0, err.message);
        case 'search_network_error':
            return new SkillApiError('network', err.httpStatus ?? 0, err.message);
        case 'search_request_error':
            return new SkillApiError('http', err.httpStatus ?? 0, err.message);
        case 'search_service_error':
        default:
            return new SkillApiError('service', err.httpStatus ?? 0, err.message);
    }
}