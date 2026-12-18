// packages/main/src/libs/packages/manager/deps/index.ts
//
// 依赖解析器注册表。
//
// 目前支持：
//   - `browser`：`||browser||` → 浏览器可执行文件绝对路径。
//
// 新增依赖：
//   1. 新建 `<key>.ts` 实现 `DependencyResolver`（参见 `./types.ts`）；
//   2. 在下方 `DEPENDENCY_RESOLVERS` 中注册。
//
// `DEPENDENCY_RESOLVERS` 在这里**导出**，供 `PackageManager.#finalizeEnv`
// 查表；作为单一真源，避免各处散乱 import。

import { browserResolver } from "./browser.js";
import type { DependencyResolver } from "./types.js";

export const DEPENDENCY_RESOLVERS: Record<string, DependencyResolver> = {
    browser: browserResolver,
};

export { PLACEHOLDER_ENV_RE } from "./types.js";
export type { DependencyContext, DependencyResolver } from "./types.js";

