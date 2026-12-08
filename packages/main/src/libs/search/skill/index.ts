/**
 * Skill Search 统一入口（**只负责搜索**）。
 *
 * 关键契约：
 * - `skillFinderManager` 是**进程级单例**（`Symbol.for` + `globalThis`，防止 tree-shake 多入口重复构造）。
 * - 单例内部**不持有**任何会话状态；所有 ctx 访问都发生在调用方法内部（现取现用）。
 * - 搜索结果 `community[i]` 携带 `zipUrl` + `downloadHandle`；
 *   外部下载组件通过 `resolveDownloadAuth(zipUrlOrHandle)` 拿 auth headers。
 * - 全部出站请求透传 `ctx.signal`；用户取消时立即中断。
 *
 * 用法：
 *
 * ```ts
 * import { skillFinderManager } from '@/libs/search/skill';
 *
 * // 在工具处理函数内（runner 会话已建立）
 * const result = await skillFinderManager.search('写小红书爆款帖子');
 * if (!result.error && result.community.length) {
 *   const top = result.community[0];
 *   const headers = skillFinderManager.resolveDownloadAuth(top.downloadHandle);
 *   // 把 top.zipUrl + headers 交给下载组件
 * }
 * ```
 *
 * 需要自定义配置（token / baseUrl / origin）时，直接 `new SkillFinderManager({ ... })`；
 * 该实例同样是「无会话状态」的，可放心复用。
 */

export type {
    DownloadAuthHeaders,
    SearchSkillsOptions,
    SkillSearchError,
    SkillSearchErrorCode,
    SkillSearchResult,
    SkillSearchResultItem
} from './types.js';

export {
    DEFAULT_API_BASE_URL,
    DEFAULT_APP_CONFIG_FILE,
    DEFAULT_CLIENT_ID_FILE,
    DEFAULT_USER_AGENT,
    LEGACY_API_BASE_URL,
    SkillFinderApiClient
} from './api-client.js';
export type { SkillApiRequestOptions, SkillFinderApiClientOptions } from './api-client.js';

export { buildDownloadZipUrl, SkillSearchService } from './skill-search.js';
export type { SkillSearchHit, SkillSearchRawResult, SkillSearchServiceOptions } from './skill-search.js';

export {
    DEFAULT_HUB_REF,
    DEFAULT_HUB_SKILL_VERSION,
    MeyoSearchProvider,
    SKILL_SEARCH_DOWNLOAD_AUTH_KEY,
    SkillHub
} from './skill-hub.js';
export type { SkillHubOptions, SkillSearchProvider } from './skill-hub.js';

export {
    DEFAULT_REF,
    DEFAULT_SKILL_FINDER_VERSION,
    SkillFinderManager
} from './skill-finder-manager.js';
export type { SkillFinderManagerOptions } from './skill-finder-manager.js';

import { SkillFinderManager } from './skill-finder-manager.js';

const SKILL_FINDER_MANAGER_KEY = Symbol.for('unigen.singleton.skillFinderManager');

/**
 * 进程级单例。
 *
 * 使用 `Symbol.for` 注册到 `globalThis`：
 * - 防止打包器在 tree-shake / 热更新时重复构造实例；
 * - 保证不同模块路径 import 到的是同一个实例；
 * - **不影响**跨会话使用：单例内部无会话状态，每次方法调用内部现取 ctx。
 *
 * 需要不同配置的实例（测试、多租户、自定义 token）时，
 * 请自行 `new SkillFinderManager({ ... })`。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const skillFinderManager: SkillFinderManager = ((globalThis as any)[SKILL_FINDER_MANAGER_KEY] ??=
    new SkillFinderManager());