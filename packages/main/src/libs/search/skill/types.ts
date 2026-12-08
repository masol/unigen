/**
 * Skill Search 相关公共类型。
 *
 * 模块职责严格限定在**搜索**：返回 `zipUrl` + `downloadHandle`，
 * 供其它组件（下载/安装/卸载）消费。安装能力本模块不实现。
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

/** 一个候选 skill 的搜索结果，携带下载所需信息。 */
export interface SkillSearchResultItem {
    name: string;
    description: string;
    downloadCount: number;
    reason: string;
    /** 完整 zip 下载地址（不含 token，token 收拢在会话 auth map 中）。 */
    zipUrl: string;
    /** 会话级下载句柄（sha1(zipUrl) 短摘要），可与 zipUrl 互换使用。 */
    downloadHandle: string;
}

export interface SkillSearchResult {
    /** 按相关性降序排列，最多 5 个。 */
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

/** 下载组件通过 `resolveDownloadAuth()` 拿到的请求头集合（已含 token 明文，勿落盘）。 */
export interface DownloadAuthHeaders {
    Authorization?: string;
    'X-Client-Id'?: string;
    'User-Agent': string;
}