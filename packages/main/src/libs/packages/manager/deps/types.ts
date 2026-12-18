// packages/main/src/libs/packages/manager/deps/types.ts
//
// 依赖解析器契约。
//
// ── 概述 ─────────────────────────────────────────────────────
//
// 某些包在「可用」之前需要若干**前置依赖**（如 agent-browser 需要先有
// 一个浏览器）。这些依赖的路径不是静态可知的（取决平台 / 用户环境），
// 因而用环境变量占位符让管理服务在 ensure 时解析。
//
// 约定：
//   - 环境变量**整值**形如 `||<key>||`（如 `||browser||`）时，视为待解析
//     占位符；
//   - `<key>` 在 `DEPENDENCY_RESOLVERS` 中查找对应实现；
//   - 解析结果应为一个**真实路径**（resolver 内部完成 `fs.stat` 文件检查）；
//   - 解析结果**持久化回 `PackageSpec.env`** —— 下次启动自动使用，不再
//     重跑解析命令；
//   - `PackageSpec.envDeps` 记录 `env key → <key>` 的映射，供「路径失效后
//     自愈重解析」用。
//
// ── 占位符语法的真相源 ───────────────────────────────────────
//
// `PLACEHOLDER_ENV_RE` 的 canonical 定义在
// `$libs/packages/env-placeholder.ts`（**唯一**，另有 `hasPlaceholderEnvValue`
// helper）；本文件**re-export** 它，让既有 `import { PLACEHOLDER_ENV_RE }
// from "./deps/types.js"` 的消费者**无需改动**。
//
// 目的：避免 mcp 层与 packages 层各 copy 一份正则造成
// "两处真相源"。新增 key / 变更语法，只改 env-placeholder.ts 一处。
//
// ── 新增依赖的做法 ───────────────────────────────────────────
//
//   1. 在本目录建 `mykey.ts`，实现 `DependencyResolver`；
//   2. 在 `index.ts` 的 `DEPENDENCY_RESOLVERS` 中注册；
//   3. 若要在 catalog / MCP 层的 env 里使用，无需任何代码改动 ——
//      catalog 写 `||mykey||` 即可。
//
// ── 设计约束 ────────────────────────────────────────────────
//
//   - **只支持整值匹配**（`^||<key>||$`）—— 不支持「混合嵌入」
//     （如 `prefix||browser||suffix`），语义更明确、解析更简单。
//     若未来要支持嵌入，改 `PLACEHOLDER_ENV_RE`（改一处即 propagation
//     到 mcp / packages 两端）+ 同步更新 `#finalizeEnv` 的遍历逻辑。
//   - **不**以「部分成功」为正当化理由：`#finalizeEnv` 内按
//     placeholder 唯一去重（同一 placeholder 只调一次 resolver），
//     同一结果回填所有 key —— 避免 N 次重复下载。

import type {
    PackageProgressReporter,
    PackageSpec,
} from "../../types.js";

/**
 * 占位符语法（**整值**匹配）。
 *
 * canonical 定义在 `$libs/packages/env-placeholder.ts`；此处 re-export
 * 以保持既有 `from "./deps/types.js"` 的 import 兼容。
 *
 * 语义：
 *   - 必须以 `||` 开头、`||` 结尾；
 *   - key：小写字母开头，可含数字 / `_` / `-`；
 *   - **整值**匹配（前后不允许其它字符）。
 */
export { PLACEHOLDER_ENV_RE } from "../../env-placeholder.js";

/**
 * 解析回调上下文。
 */
export interface DependencyContext {
    /** 正在解析 env 依赖的 `PackageSpec`（只读；resolver **不要**改它）。 */
    spec: PackageSpec;
    /** AbortSignal，用于取消 / 超时。 */
    signal?: AbortSignal;
    /** 进度回调（用于心跳 / UI 上报）。 */
    onProgress?: PackageProgressReporter;
}

/**
 * 依赖解析器契约。
 *
 * 实现要求：
 *   - `key` 必须与占位符内层名相同（如 `"browser"` 对应 `||browser||`）；
 *   - `resolve` 返回**真实路径**（浏览器可执行文件 / 工具）；返回值应通过
 *     **文件存在性检查**（`fs.stat().isFile()`）—— 若目标不存在应**抛错**
 *     （而非返回空串 / undefined）；
 *   - 抛错 → ensure 失败，`spec.env` 里的占位符**保留**（下次会重试）；
 *   - 幂等：已就绪时快速返回（跳过下载、不重复 `npx install`）；
 *   - `onProgress` 是可选回调；调用方 `#finalizeEnv` 会把它桥接到
 *     manager 的 `emit`，由 `ProgressTicker` 负责心跳。
 */
export interface DependencyResolver {
    /** 与占位符内层名相同的标识（如 `"browser"`）。 */
    readonly key: string;

    /**
     * 解析真实值（通常是可执行文件的绝对路径）。
     */
    resolve(ctx: DependencyContext): Promise<string>;
}