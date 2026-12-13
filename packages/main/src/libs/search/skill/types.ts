// packages/main/src/libs/search/skill/types.ts
/**
 * Skill Search 相关公共类型。
 *
 * 模块职责严格限定在**搜索**：返回 `zipUrl` + `downloadHandle`，
 * 供其它组件（下载/安装/卸载）消费。安装能力本模块不实现。
 *
 * 多源改动：新增 `source` / `homepage` / `version` / `ownerHandle` /
 * `tags` / `skillMdUrl` / `installCommand` 字段，以及
 * `SkillSearchRawHit`（provider → aggregator 的内部形状）。
 * 旧字段语义保持不变，向前兼容。
 *
 * `downloadHandle` 的归属：
 * - 对外（`SkillSearchResultItem`）**必须存在**；
 * - provider → aggregator 的 `SkillSearchRawHit` **不要求包含**；
 *   聚合层按 `toHandle(\`${source}:${id}\`)` 统一生成，保证跨源一致，
 *   并防止某个 provider 遗漏（见 `download-handle.ts`）。
 *
 * `skillMdUrl` 的语义：
 * - 表示"该技能的 SKILL.md 原始内容 URL"，作为归档下载失败时的回退入口；
 * - 由 provider 决定是否提供；缺省时下载/安装组件不做回退；
 * - 与 `zipUrl` 一样**不含 token**：鉴权信息统一走会话 auth map。
 */

export type SkillSearchSourceId = string;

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
    /** 源内唯一标识：Meyo = name；SkillHub = slug；ClawHub = slug；ModelScope = id / @owner/name。 */
    id: string;
    /** 来源 provider id（`meyo` / `skillhub` / `clawhub` / `modelscope`）。 */
    source: SkillSearchSourceId;
    name: string;
    description: string;
    downloadCount: number;
    /** 源本身的排序理由（Meyo 有；其它源为空串）。 */
    reason: string;
    /**
     * 下载入口 URL。
     * - Meyo / SkillHub：302 → ZIP；
     * - ClawHub：hosted → 302 → ZIP，GitHub-backed → 200 + JSON descriptor
     *   （由下载组件决定如何处理）；
     * - ModelScope：优先使用 OpenAPI 返回的下载字段，否则回退到
     *   `/openapi/v1/skills/{id}/download`（可由 provider 的 `downloadUrlBuilder` 覆盖）。
     * **不含 token**：token 收拢在会话 auth map 里。
     */
    zipUrl: string;
    /** 会话级下载句柄（sha1(seed) 短摘要），可与 zipUrl 互换使用。 */
    downloadHandle: string;
    /**
     * SKILL.md 原始内容 URL（可选）。
     *
     * 语义：当 `zipUrl` 下载/安装失败时，下载/安装组件可以回退到
     * "只下载 SKILL.md 并作为单文件技能安装"。缺省时不回退。
     *
     * **不含 token**：与 `zipUrl` 相同，鉴权走会话 auth map。
     */
    skillMdUrl?: string;
    /**
     * 推荐安装命令（当前仅 ModelScope 提供）。
     *
     * 已做基础字符校验；调用方若执行，仍应按所在平台的安全策略做二次校验/转义。
     */
    installCommand?: string;
    /** 源详情页 URL（供 UI 跳转）。 */
    homepage?: string;
    /** 最新版本号（若源提供）。 */
    version?: string;
    /** 作者 handle（若源提供）。 */
    ownerHandle?: string;
    /** 标签（若源提供；无则为 undefined，避免掩盖"真的没有"）。 */
    tags?: string[];
}

export interface SkillSearchResult {
    /** 按相关性降序排列，最多 `limit` 个。 */
    community: SkillSearchResultItem[];
    /** 服务端本次搜索的 requestId（仅 Meyo 提供；其它场景为空串）。 */
    requestId: string;
    /**
     * 各源的命中条数（**不含**失败源）。
     * 用于观测，不用于错误展示——失败源不在此处暴露。
     */
    searchMethods: Record<string, number>;
    /** 搜索失败时存在；此时 community 为空数组。 */
    error?: SkillSearchError;
}

export interface SearchSkillsOptions {
    agentType?: string;
    ref?: string;
    skillVersion?: string;
    timeoutMs?: number;
    /** 最终返回条数上限（聚合层截断）；默认 8，最大 50。 */
    limit?: number;
    /** 每个源最多取多少条；缺省按 provider 数均分 `limit`。 */
    perSourceLimit?: number;
    /** 聚合层总的回包预算（毫秒）。默认由聚合层计算为 max(6000, 最慢 provider 超时 + 1000)。 */
    aggregateTimeoutMs?: number;
    /** 单个 provider 的默认超时（毫秒）。默认 20000。 */
    perProviderTimeoutMs?: number;
    /** 逐源超时覆盖。 */
    perProviderTimeouts?: Record<string, number>;
}

/** 下载组件通过 `resolveDownloadAuth()` 拿到的请求头集合（已含 token 明文，勿落盘）。 */
export interface DownloadAuthHeaders {
    Authorization?: string;
    'X-Client-Id'?: string;
    'User-Agent': string;
}

/**
 * 会话内下载凭据的**安全视图**（不含 headers / token）。
 *
 * 由 `SkillHub.listKnownDownloads()` / `SkillFinderManager.listKnownDownloads()`
 * 返回，供上层（如 `loadWebSkillById`）反查 handle → 下载入口与展示元数据。
 *
 * - `zipUrl` / `handle` / `savedAt`：会话内命中过的下载入口信息；
 * - `name` / `description`：可选，仅用于权限请求 / 排障展示。
 *   旧会话条目或 provider 未提供时可能缺失，调用方必须允许缺失。
 *
 * 注意：本类型**不包含** `headers`。需要 auth 时请使用
 * `resolveDownloadAuth(zipUrlOrHandle)`，避免 token 泄露到日志 / UI。
 */
export interface KnownDownloadEntry {
    zipUrl: string;
    handle: string;
    savedAt: number;
    name?: string;
    description?: string;
}

/**
 * Provider → Aggregator 的内部形状。
 *
 * **不**导出给模块外部：对外暴露是 `SkillSearchResultItem`。
 *
 * 注意：
 * - `downloadHandle` **不在这里**——由聚合层按 `toHandle(\`${source}:${id}\`)`
 *   统一生成（见 `download-handle.ts` 与 `aggregate.ts`）。
 *   provider 只负责给出"源内唯一的 id"和"下载入口 zipUrl"。
 * - `skillMdUrl` 为可选回退入口；缺省即表示该源不支持 SKILL.md 回退。
 */
export interface SkillSearchRawHit {
    id: string;
    source: SkillSearchSourceId;
    name: string;
    description: string;
    downloadCount: number;
    reason: string;
    zipUrl: string;
    skillMdUrl?: string;
    installCommand?: string;
    homepage?: string;
    version?: string;
    ownerHandle?: string;
    tags?: string[];
}

export interface SkillSearchRawResult {
    items: SkillSearchRawHit[];
    requestId: string;
    error?: SkillSearchError;
}