// packages/main/src/libs/packages/env-placeholder.ts
//
// env 占位符的**单一真相源**：正则 + 判定 helper。
//
// ── 为什么单列一个文件 ────────────────────────────────────────
//
// 这边被两组消费者同时引用：
//   1. `$libs/packages/manager/*`（packages 层，解析占位符用 `PLACEHOLDER_ENV_RE.exec`）；
//   2. `$libs/mcp/ensure.ts`（MCP 层，判定 config / state 的 env 里是否还有占位符，
//      供 `migrateEnvIfPlaceholder` / `resolveEffectiveEnv` 的迁移路径使用）。
//
// 如果各自 copy 一份正则，就形成**两处真相源**：一处改了另一处漏改，
// 判定与解析静默分歧。集中到本文件后：
//   - grep `PLACEHOLDER_ENV_RE` 一眼看出全局唯一出处；
//   - 语义变更（比如放宽为嵌入式占位符）只需动 1 处。
//
// ── 为什么可以放在 packages 根下、被 mcp 层 import ────────────
//
// 本文件**零运行时依赖**：不 import electron / fs / store / 任何 $libs。
// 被 mcp 层 ↔ packages 层同时 import 时，都不会引入跨层循环：
//   - `mcp/ensure.ts` **不**经过 `packages/index.ts` 直接 import 本文件；
//     `packages/index.ts` 只导类型，即便走了也无害；
//   - `packages/manager/*` 只 import 本文件（`../env-placeholder.js`），
//     与已有依赖方向一致（packages 内部相对路径）。
//
// ── 占位符语法（整值匹配）─────────────────────────────────────
//
//   `||<key>||`
//
//   - **必须是整值**（前后不能有其它字符），避免误伤 `"prefix||browser||suffix"`；
//   - `<key>`：小写字母开头，可含数字 / `_` / `-`；
//   - 当前只认 `browser`（见 `$libs/packages/manager/deps/index.ts` 的
//     `DEPENDENCY_RESOLVERS`）；新增 key 时在那边注册 → 本文件无需改。
//
// 若将来要支持"嵌入值"（例如 `"PATH=/opt/||browser||:$PATH"`），把
// `PLACEHOLDER_ENV_RE` 改成全局扫描（g 标志）+ 把 `hasPlaceholderEnvValue`
// 的 `.test()` 语义改为"任一位置出现即命中"。**改动会同时影响两端**——
// 这正是集中到本文件的目的。

/**
 * env 占位符语法（**整值**匹配）。
 *
 * 捕获组 `1` 为 key（如 `browser`）。
 */
export const PLACEHOLDER_ENV_RE = /^\|\|([a-z][a-z0-9_-]*)\|\|$/;

/**
 * 判断一组 env 值中是否**至少有一个**是占位符（`||<key>||` 整值）。
 *
 * 用途：
 *   - `mcp/ensure.ts` 判定 MCP config 的 env 是否需要迁移（旧 config 里
 *     还残留占位符的场景）；
 *   - `mcp/ensure.ts` 判定 state 里的 `spec.env` 是否已 resolved。
 */
export function hasPlaceholderEnvValue(
    env: Readonly<Record<string, string>>,
): boolean {
    for (const value of Object.values(env)) {
        if (PLACEHOLDER_ENV_RE.test(value)) return true;
    }
    return false;
}