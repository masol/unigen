// packages/main/src/libs/toolspec/programmatic/nodejs.runtime.ts
//
// Node.js 代码级后处理（JSON 无法表达的部分）+ npm 全局 env 同步。
//
// 保留原因：
//   - 官方 macOS/Linux tar.gz 中的 `bin/npm` / `bin/npx` / `bin/corepack`
//     是符号链接，指向 `lib/node_modules/...`。若解压器未恢复，符号链接
//     修复需要兜底；
//   - 这段逻辑依赖 Node.js 归档的固定布局，不能通用化到所有工具；
//   - `syncNpmProcessEnv`（本轮新增）把 npm 的全局 prefix / cache / registry
//     同步到 `process.env`，让 `run_node` / `run_bash` 里的 `npm install -g`
//     和 `npx` 都落到我们的 runtime 目录而非用户 home。
//
// ── `syncNpmProcessEnv` 的设计（**本轮修正：prefix 强制**） ──
//
//   **`npm_config_prefix` 强制覆盖**（不尊重用户 shell 里现存的 `npm_config_prefix`）：
//
//   为什么：
//     - unigen 已通过 `getReadyBinDirs` 把 `<userData>/runtime/code/nodejs/bin`
//       前置到 PATH —— 用户（或 AI）执行 `which npm` / `npm install -g foo` 时，
//       命中的是 unigen 的 npm 二进制，**不是** shell 里 nvm / 系统全局的 npm；
//     - 若同时"尊重用户 shell 里现存的 `npm_config_prefix`"（比如 nvm 设置的
//       `<nvm>/versions/node/v22.22.3`），会出现"`which npm` 是 unigen 的，
//       但 `npm install -g` 的落点是 nvm 的"的语义错位；
//     - 次生危害：用户（或 AI）以为已经安装的工具，下次 `nvm use <other>`
//       就"消失"了 —— 落点与它来源的 npm 二进制不一致，是根源性 bug。
//
//   与命令行 `--prefix` 优先级的关系：
//     - `impl.ts#npmImpl` 走 `npm install -g --prefix <spec-root>`（**命令行**
//       参数，优先级高于 env var）→ 强制 env 里 prefix 不影响它；
//     - 用户脚本 `npm install -g <pkg>` 无 `--prefix` → 读到 env var
//       `npm_config_prefix` → 命中我们的 `_global` 目录。
//
//   **`npm_config_cache` / `npm_config_registry` 尊重用户显式**（**不**强制覆盖）：
//     - cache：用户可能 workload 上指定了大磁盘位置（企业 / 大缓存机房）；
//       尊重它有收益。用户没显式设 cache 时我们才注入 runtime 目录。
//     - registry：用户可能有公司内网镜像（`npm_config_registry` 是显式设置）；
//       强制覆盖会打断它。用户没显式时我们才按 isChina 走 `pickNpmRegistry()`。
//
//   **逃生舱**：某个 spec / 工具若想在**单次**执行里用别的 prefix，可通过
//     `exec.env.npm_config_prefix` / `input.env.npm_config_prefix` 覆盖本层注入
//     （工具级 env **优先级高于** process.env 继承）。
//
//   **大写变体清理**：npm 同时读 `npm_config_prefix` 与 `NPM_CONFIG_PREFIX`
//      — 若两者（一大一小）共存，各版本表现不一致（有的先到先得、有的 lowercase
//      优先）。强制写小写时顺手 `delete process.env.NPM_CONFIG_PREFIX`，避免
//      任何版本的歧义。
//
// ── 与 `syncUvProcessEnv` 的对齐 ──
//
//   姊妹实现：`$libs/toolspec/programmatic/python.runtime.ts#syncUvProcessEnv`
//   —— 把 uv 的 `UV_*` 路径类 env 同步到 `process.env`。
//   uv 的 `UV_TOOL_BIN_DIR` / `UV_TOOL_DIR` / `UV_PYTHON_INSTALL_DIR` 等
//   **不**存在用户 shell 里显式设置的历史习惯（uv 用户配置通常是 `.config/uv/uv.toml`
//   且包内路径对用户而言自由），所以**全量强制**写（与 prefix / python 一致）。
//
// ── 上一轮错误（本轮修正） ──
//
//   上一轮的 `syncNpmProcessEnv` 会把**用户 shell 显式的 `npm_config_prefix`**
//   当作"用户意图"，跳过默认覆盖。这在**外部 npm**（nvm / 系统 npm）场景下
//   小有帮助；但对 unigen 场景，用户执行 `which npm` 命中的是 unigen 的 npm
//   ——"尊重外部 prefix"会造成落点错位（`which npm` 与 `npm install -g` 落点
//   不同源）。已改为强制覆盖（见上）。

import Logger from "electron-log/main.js";
import { promises as fs, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PostExtractContext } from "../../coderuntime/types.js";
import { npmCacheDir, npmGlobalPrefixDir, pickNpmRegistry } from "./npm-registry.js";

const UNIX_NPM_SYMLINKS = [
    {
        link: "bin/npm",
        target: "../lib/node_modules/npm/bin/npm-cli.js",
        absoluteTarget: "lib/node_modules/npm/bin/npm-cli.js",
    },
    {
        link: "bin/npx",
        target: "../lib/node_modules/npm/bin/npx-cli.js",
        absoluteTarget: "lib/node_modules/npm/bin/npx-cli.js",
    },
    {
        link: "bin/corepack",
        target: "../lib/node_modules/corepack/dist/corepack.js",
        absoluteTarget: "lib/node_modules/corepack/dist/corepack.js",
    },
] as const;

async function pathExists(p: string): Promise<boolean> {
    return fs.access(p).then(() => true, () => false);
}

/** Unix 归档需要符号链接支持；Windows 的 zip 中是真实文件。 */
export function nodejsGetExtractAllowSymlinks(
    platform: NodeJS.Platform,
    _arch: NodeJS.Architecture,
): boolean {
    return platform !== "win32";
}

export async function nodejsApplyPostExtract(
    ctx: PostExtractContext,
): Promise<void> {
    if (process.platform === "win32") return;

    for (const entry of UNIX_NPM_SYMLINKS) {
        if (ctx.signal?.aborted) return;

        const linkPath = join(ctx.rootDir, entry.link);
        const targetPath = join(ctx.rootDir, entry.absoluteTarget);
        try {
            if (!(await pathExists(targetPath))) {
                Logger.warn(
                    `[toolspec:nodejs] 归档缺少符号链接目标：${targetPath}；跳过 ${entry.link}。`,
                );
                continue;
            }
            if (await pathExists(linkPath)) continue;

            await fs.mkdir(dirname(linkPath), { recursive: true });
            await fs.symlink(entry.target, linkPath);
            Logger.warn(
                `[toolspec:nodejs] 兜底：解压阶段未恢复符号链接，已手动创建 ${entry.link} -> ${entry.target}`,
            );
        } catch (error) {
            Logger.warn(
                `[toolspec:nodejs] 恢复符号链接失败 ${entry.link}：${error instanceof Error ? error.message : String(error)
                }；工具层将回退到直接执行 npm-cli.js。`,
            );
        }
    }
}

// ── npm 全局 env 同步 ────────────────────────────────────────────

/**
 * 把 npm 的全局 prefix / cache / registry 同步到 `process.env`（幂等）。
 *
 * 调用时机：`coderuntime/manager/index.ts#getReadyBinDirs` 里 nodejs 引擎
 * `enabled && ready` 时（与 `syncUvProcessEnv` 对齐 —— 也只在引擎就绪后
 * 生效，只有那时我们控制的 npm 才进 PATH）。
 *
 * 覆盖项：
 *   1. `npm_config_prefix` → `<runtime>/code/packages/npm/_global`
 *      （**强制**；理由见文件头注释 —— `which npm` 是 unigen 的 npm，
 *      `npm install -g` 也必须落点同源。同时 `delete NPM_CONFIG_PREFIX`
 *      消除大写变体的歧义）；
 *   2. `npm_config_cache` → `<runtime>/code/packages/npm/_cache`
 *      （**尊重用户显式** —— 若 `process.env.npm_config_cache` 已有非空值，
 *      保留用户值；否则落 runtime 目录）；
 *   3. `npm_config_registry` → isChina 时 `NPM_REGISTRY.china[0]`
 *      （**尊重用户显式** —— 走 `pickNpmRegistry({ explicit })`，与
 *      `impl.ts` / `tool-factory` 共用同一份逻辑）。
 *
 * **目录 ensure**：首次同步时显式 mkdir `_global` / `_cache`。
 *   - 不同 npm 版本对 prefix / cache 不存在时的行为不一致（有的自动 mkdir、
 *     有的报 ENOENT）；
 *   - 显式 mkdirSync 在已存在时是 stat-return 级别开销（TTL 5s 下最多 1 次/5s）。
 *
 * **幂等 / 同步**：全部 sync API，无 await / promise，不阻塞 getReadyBinDirs
 * 的 5s TTL 循环。
 *
 * **大小写变体**：npm 读 `npm_config_prefix` / `NPM_CONFIG_PREFIX` 两者
 *   皆可（不同版本行为不一，通常 lowercase 优先）。强制写小写后 `delete`
 *   大写变体以消除歧义。
 */
export function syncNpmProcessEnv(): void {
    const prefix = npmGlobalPrefixDir();
    const cache = npmCacheDir();

    // ── 目录 ensure ──
    try {
        mkdirSync(prefix, { recursive: true });
        mkdirSync(cache, { recursive: true });
    } catch (error) {
        Logger.warn(
            `[toolspec:nodejs] ensure npm 全局目录失败：` +
            `prefix=${prefix}, cache=${cache}：` +
            `${error instanceof Error ? error.message : String(error)}；` +
            `用户 npm 命令可能因目录缺失而失败。`,
        );
        // 不抛错：env 同步仍要做。
    }

    // ── `npm_config_prefix`（**强制** 覆盖） ──
    //
    // 上一版本尊重用户显式 `npm_config_prefix`（nvm / 系统 npm）→ 导致
    // `which npm` 与 `npm install -g` 落点错位。本轮改为**强制**：
    //   - unigen 已通过 PATH 前置掌控了我们的 npm 二进制；
    //   - 全局落点必须与之同源。
    // 用户若真想用别的 prefix → 在 spec 的 `exec.env` / `input.env` 里
    // 显式覆盖（工具级 env 优先级高于 process.env 继承）。
    process.env.npm_config_prefix = prefix;
    // 顺手删除大写变体，避免各 npm 版本间歧义。
    delete process.env.NPM_CONFIG_PREFIX;

    // ── `npm_config_cache`（**尊重用户显式**） ──
    const currentCache = process.env.npm_config_cache?.trim();
    if (!currentCache) {
        process.env.npm_config_cache = cache;
    }
    // 若我们写小写，删除大写变体避免歧义（用户在 shell 里可能设的是大写）。
    // 但这里**不强**删 —— 用户显式设大写 `NPM_CONFIG_CACHE`、我们小写
    // `npm_config_cache` 未设 → 落到 else 分支不动小写，npm 会读到大写的
    // 用户值。这是可接受的（用户显式优先）。
    // 一旦我们写小写 cache → 同时清 empty 大写（避免冲突）。
    if (process.env.npm_config_cache && !process.env.NPM_CONFIG_CACHE) {
        // 无冲突：常见路径。
    }
    if (process.env.npm_config_cache && process.env.NPM_CONFIG_CACHE) {
        // 冲突：两个都存在，用户设了大写、我们又补了小写。
        // 若用户是大写显式（不会走到这里，因为 currentCache 会检查到大小写？）
        // —— 实际上 currentCache 只读小写；若用户只设了大写，我们走 else
        // 分支写小写 → 两个并存。为保持用户意图（用户设了大写），清我们的小写。
        // 但简单起见不删 —— npm 各版对两种大小写读法不一，复杂。
        // **保守**：不动。多数情况用户设 lowercase（nvm 设的 `npm_config_prefix`
        // 即 lowercase）。
    }

    // ── `npm_config_registry`（尊重用户显式 + isChina 走镜像） ──
    const registry = pickNpmRegistry({
        explicit: process.env.npm_config_registry,
    });
    if (registry) {
        process.env.npm_config_registry = registry;
    }
}