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
//
// ── `||cwd||` 运行期 cwd 占位符 ──────────────────────────────
//
// MCP 的 `argvTemplate` 与 `env` 支持运行期 cwd 占位符 `||cwd||`，
// 启动前按当前项目 cwd 替换。与依赖占位符（`||browser||`）的区别：
//
//   - `||cwd||` 是**运行期**占位符：它的值依赖于"此刻请求属于哪个项目"，
//     不能在 ensure 期解析并持久化（否则切项目后失效）；
//   - 由 `mcp/connection.ts` 在 `projectScoped: true` 的本地 server
//     连接期按当前项目 cwd 替换（stdio 的 `transport.args` /
//     `transport.env`；http/sse 的 `transport.prerequisiteCommand` /
//     其 `transport.env`）；
//   - `hasPlaceholderEnvValue` 会**排除** `||cwd||`（整值），避免
//     `ensure.ts` 的迁移路径误把它当成"未解析的依赖占位符"反复触发；
//   - `isRuntimeCwdPlaceholderValue` 是 `PackageManager.#finalizeEnv`
//     判定依赖占位符之前的统一排除入口。

/**
 * 依赖型占位符语法（**整值**匹配，用于 ensure 期的 resolver 解析）。
 *
 * 捕获组 `1` 为 key（如 `browser`）。
 *
 * 注意：`||cwd||` 也会被本正则匹配——调用方在用 `PLACEHOLDER_ENV_RE`
 * 判定是否需要调用 resolver 前，必须先用 `isRuntimeCwdPlaceholderValue`
 * 排除。
 */
export const PLACEHOLDER_ENV_RE = /^\|\|([a-z][a-z0-9_-]*)\|\|$/;

/**
 * 判断一组 env 值中是否**至少有一个**依赖型占位符（`||<key>||` 整值）。
 *
 * `||cwd||`（运行期 cwd 占位符）被**排除**：它依赖于"当前请求所属项目的
 * cwd"，不在 ensure 期被 resolver 解析，也不应触发迁移逻辑。
 *
 * 用途：
 *   - `mcp/ensure.ts` 判定 MCP config 的 env 是否需要迁移（旧 config 里
 *     还残留依赖占位符的场景）；
 *   - `mcp/ensure.ts` 判定 state 里的 `spec.env` 是否已 resolved。
 */
export function hasPlaceholderEnvValue(
    env: Readonly<Record<string, string>>,
): boolean {
    for (const value of Object.values(env)) {
        if (isRuntimeCwdPlaceholderValue(value)) continue;
        if (PLACEHOLDER_ENV_RE.test(value)) return true;
    }
    return false;
}

/**
 * MCP argv / env 中表示「当前项目工作目录」的占位符 token。
 *
 * 唯一真相源：所有替换逻辑都必须经过本文件，禁止在调用点手写
 * `"||cwd||"` 字符串。
 */
export const CWD_PLACEHOLDER_TOKEN = "||cwd||";

/**
 * 判断某个 env 值是否是「整值」的运行期 cwd 占位符。
 *
 * 整值判定（而不是嵌入包含）：env 值必须是完整的 `||cwd||`；嵌入形式
 * （如 `prefix-||cwd||`）在 env 侧被视为普通字符串——`#finalizeEnv`
 * 不会将它识别为运行期占位符（因为 `PLACEHOLDER_ENV_RE` 也不匹配），
 * 但因不是依赖占位符也不会报错；连接期替换仍会处理（字符串内所有
 * token 都会被替换）。
 *
 * 用途：`PackageManager.#finalizeEnv` 与 `mcp/ensure.ts` 在依赖解析
 * 判定之前先排除运行期占位符。
 */
export function isRuntimeCwdPlaceholderValue(value: string): boolean {
    return value === CWD_PLACEHOLDER_TOKEN;
}

/**
 * 将字符串中的 `||cwd||` 替换为给定 cwd。
 *
 * 语义：
 *   - `cwd` 未解析（undefined / 空串）→ 原样返回，不破坏原命令；
 *   - 字符串中不包含 token → 原样返回；
 *   - 使用 split/join 而不是 `replace`，避免 cwd 内含 `$&` 等特殊字符
 *     被当作替换模板；
 *   - 支持嵌入式（`--root=||cwd||`）与整值（`||cwd||`）两种形态。
 */
export function replaceCwdPlaceholder(
    value: string,
    cwd?: string,
): string {
    if (!cwd || !value.includes(CWD_PLACEHOLDER_TOKEN)) return value;
    return value.split(CWD_PLACEHOLDER_TOKEN).join(cwd);
}

/**
 * 批量替换 argv 中的 `||cwd||`。
 *
 * 总是返回新数组，避免调用方意外共享 / 修改原数组；
 * 未解析 cwd 时等价于浅拷贝。
 */
export function replaceCwdPlaceholders(
    values: readonly string[],
    cwd?: string,
): string[] {
    return values.map((value) => replaceCwdPlaceholder(value, cwd));
}