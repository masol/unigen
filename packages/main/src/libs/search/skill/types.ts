/**
 * Skill Search 相关公共类型。
 *
 * 本模块只负责搜索；搜索结果中的 `zipUrl` 交给后续下载/安装组件使用。
 */

export type SkillSearchErrorCode =
    | 'search_timeout'
    | 'search_network_error'
    | 'search_service_error'
    | 'search_request_error';

export interface SkillSearchError {
    code: SkillSearchErrorCode;
    message: string;
    httpStatus?: number;
}

export interface SkillSearchResultItem {
    name: string;
    description: string;
    downloadCount: number;
    reason: string;
    /**
     * 完整 zip 下载地址，后续组件可直接请求该 URL。
     *
     * 注意：该 URL 不包含 token。若服务端要求鉴权，下载方仍需携带
     * `Authorization` / `X-Client-Id` 等请求头。
     */
    zipUrl: string;
}

export interface SkillSearchResult {
    /** 按相关性降序排列。 */
    community: SkillSearchResultItem[];
    /** 服务端本次搜索的 requestId。 */
    requestId: string;
    searchMethods: { deep: number };
    /** 搜索失败时存在；此时 community 为空数组。 */
    error?: SkillSearchError;
}

export interface SearchSkillsOptions {
    agentType?: string;
    ref?: string;
    skillVersion?: string;
    timeoutMs?: number;
}