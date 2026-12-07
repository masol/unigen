/**
 * Skill Search 统一入口。
 *
 * 本模块只负责搜索，并返回每个搜索结果对应的 zip 下载地址。
 * 下载、安装、卸载、版本检查等后续动作由其它组件基于 `zipUrl` 自行处理。
 *
 * 用法：
 *
 * ```ts
 * import { skillFinderManager } from '@/libs/search/skill';
 *
 * const result = await skillFinderManager.search('写小红书爆款帖子');
 * if (!result.error && result.community.length) {
 *   const top = result.community[0];
 *   console.log(top.name, top.zipUrl);
 * }
 * ```
 */

export type * from './types.js';

export {
    DEFAULT_API_BASE_URL,
    DEFAULT_APP_CONFIG_FILE,
    DEFAULT_CLIENT_ID_FILE,
    DEFAULT_USER_AGENT,
    SkillFinderApiClient
} from './api-client.js';
export type { SkillApiRequestOptions, SkillFinderApiClientOptions } from './api-client.js';

export { SkillSearchService } from './skill-search.js';
export type { SkillSearchServiceOptions } from './skill-search.js';

export { DEFAULT_REF, DEFAULT_SKILL_FINDER_VERSION, SkillFinderManager } from './skill-finder-manager.js';
export type { SkillFinderManagerOptions } from './skill-finder-manager.js';

import { SkillFinderManager } from './skill-finder-manager.js';

const SKILL_FINDER_MANAGER_KEY = Symbol.for('unigen.singleton.skillFinderManager');

/**
 * 进程级单例。
 * 使用 `Symbol.for` 注册到 `globalThis`，可以防止打包器在 tree-shake / 热更新时重复构造实例，
 * 也保证不同模块路径 import 到的是同一个实例。
 *
 * 需要不同配置的实例（测试、多租户、自定义 token）时，请自行
 * `new SkillFinderManager({ ... })`，不要复用这个单例。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const skillFinderManager: SkillFinderManager = ((globalThis as any)[SKILL_FINDER_MANAGER_KEY] ??=
    new SkillFinderManager());