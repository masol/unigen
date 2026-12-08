// packages/main/src/libs/search/skill/providers/provider.ts
//
// 集中声明 provider 接口；`skill-hub.ts` 从这里 re-export，
// 让 provider 实现文件不依赖 `skill-hub.ts`（避免循环引用）。
import type {
    DownloadAuthHeaders,
    SearchSkillsOptions,
    SkillSearchRawResult,
} from '../types.js';

export interface SkillSearchProvider {
    readonly id: string;
    readonly supportsSearch: boolean;
    /** 该源的下载是否真的需要 auth。 */
    readonly supportsDownloadAuth: boolean;
    search(
        query: string,
        options: SearchSkillsOptions,
        signal: AbortSignal,
    ): Promise<SkillSearchRawResult>;
    buildDownloadAuthHeaders(): Promise<DownloadAuthHeaders>;
}