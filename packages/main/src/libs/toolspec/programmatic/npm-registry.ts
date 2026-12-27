// packages/main/src/libs/toolspec/programmatic/npm-registry.ts
//
// npm registry 镜像常量 + 选择器 + npm 全局目录 helper。
//
// ── 消费者 ───────────────────────────────────────────────────
//
//   - `$libs/packages/manager/impl.ts`（`npmEnv()` → `npm install -g --prefix`）
//   - `$libs/toolspec/tool-factory.ts`（`installNodeDependencies` → `npm install --save`）
//   - `$libs/toolspec/programmatic/nodejs.runtime.ts`（`syncNpmProcessEnv`）
//   - `$libs/coderuntime/manager/index.ts`（`getReadyBinDirs`）
//
// ── 依赖 ─────────────────────────────────────────────────────
//
//   - `stableConfig`（读 `isChina`）
//   - `codeRuntimePackageRoot`（拼 npm 全局 prefix / cache 路径）
//
// 不 import `electron` / `execa` / `coderuntime`，避免层间循环。
//
// ── npm 全局目录（本轮新增） ─────────────────────────────────
//
// 数据布局：
//
//   <userData>/runtime/code/packages/npm/
//     ├── _global/             ← `npm_config_prefix`（用户脚本 `npm install -g`）
//     │     ├── bin/           ← Unix 下可执行文件
//     │     └── *.cmd / *.ps1 ← Windows 下 shims（npm 直接放 prefix 根）
//     ├── _cache/              ← `npm_config_cache`（npx 的 `_npx/<hash>/` 落点）
//     └── <spec-id>/           ← `impl.ts` 的 per-spec `--prefix`（每 spec 隔离）
//
// 用下划线前缀 `_global` / `_cache` 避开 spec.id（spec.id 小写字母开头，
// 不会以 `_` 开头），避免与 `<packages>/npm/<spec-id>/` 命名空间碰撞。
//
// 为什么 npm 用户脚本的落点要走 `_global`、而不是一个 per-spec prefix：
//   - 用户脚本 `npm install -g foo` 意图并不绑定某个 spec，落点应是
//     "用户 npm 的全局目录"这个稳定概念；
//   - 系统管的包（`impl.ts`）通过命令行 `--prefix <spec-root>` 覆盖 env，
//     彼此隔离；用户脚本在 shell 层手动 `npm install -g foo` 时走 env 的
//     `npm_config_prefix` = `_global` —— 二者由命令行 vs env 优先级自然分层。
//
// ── 为什么不让 npm 用它的默认 prefix（`~/.npm-global` / `/usr/local`）──
//
//   - 用户 home 污染：安装到 `~/.npm` / `~/node_modules`，卸载应用时残留；
//   - 权限 / 系统级污染：npm 的默认全局 prefix 可能是 `/usr/local/lib`（Linux）
//     / `C:\Users\<user>\AppData\Roaming\npm`（Windows）——需要管理员 / 写入
//     用户随意目录；
//   - PATH 一致性：我们控制的 PATH 只含我们管理的目录；若 npm 落点在外面，
//     `npm install -g foo` 后 shell 里 `foo` 命令不可用（因为那目录不在 PATH）。
//
// ── 与 `syncUvProcessEnv` 的对齐 ────────────────────────────
//
// 姊妹实现：`$libs/toolspec/programmatic/python.runtime.ts#syncUvProcessEnv`
// ——把 uv 的 `UV_*` 路径类 env 同步到 `process.env`（幂等，尊重用户显式值）。
// 本文件的 prefix/cache 路径由 `nodejs.runtime.ts#syncNpmProcessEnv` 落到
// `process.env`，做法一致。
//
// ── 为什么不是"多候选测速" ───────────────────────────────────
//
// 历史上（重构前）有 `StableConfig.npmRegistryCache`（类型仍在，见
// `types/appconfig.ts`）+ 一段"装机时测速选最快并写入缓存"的逻辑。
// 重构后实现丢失，只剩类型。**本文件暂不恢复测速**——只做"isChina 时
// 取候选第一个"，保证"isChina 一定走镜像"这个核心诉求（不需要测速）。
//
// 恢复测速时，**只需改 `pickNpmRegistry()` 一处**：
//   1. 读 `stableConfig().get("npmRegistryCache")`；
//   2. 若有效（未过期 / url 非空）→ 优先返回它；
//   3. 否则按现状（`china[0]`）。
// 消费点**一行都不用改**。
//
// ── 关于 `registry.npmmirror.com` ───────────────────────────
//
// 官方推荐的国内 npm 镜像（原 `registry.npm.taobao.org` 已更名为
// `registry.npmmirror.com`）。
// ⚠️ **不要**把 `registry.npm.taobao.org` 加回来 —— 已废弃并重定向到
// npmmirror.com，只能白白多一次 3xx 跳转。
// ─────────────────────────────────────────────────────────────

import { stableConfig } from "$libs/store/stable.js";
import { codeRuntimePackageRoot } from "$libs/utils/sys/dir.js";


export const NPM_REGISTRY = {
    /** npm registry 官方源。非 isChina 时使用；也可作为 isChina 的末位兜底。 */
    official: "https://registry.npmjs.org/",
    /**
     * 国内候选（按推荐顺序）。
     *
     * 当前**只走第一个**——未来恢复测速后，可由 `npmRegistryCache.url` 覆盖。
     */
    china: [
        "https://registry.npmmirror.com/",
    ],
} as const;

/**
 * 选取"当前应该使用的 npm registry 镜像"。
 *
 * 决策顺序（优先级从高到低）：
 *   1. `explicit` —— 调用方读到的 `npm_config_registry`（来自 process.env
 *      或 `exec.env` / `input.env`）→ **用户显式优先**；
 *   2. `isChina === true` → `NPM_REGISTRY.china[0]`；
 *   3. 其余 → 返回 `undefined`（让 npm 走其内置默认 `registry.npmjs.org`）。
 *
 * **不**读取 `StableConfig.npmRegistryCache`（当前无写入方；见文件头注释）。
 * 未来恢复测速时，只需在此函数内插入"先看缓存"那一步。
 */
export function pickNpmRegistry(opts: {
    explicit?: string | undefined;
}): string | undefined {
    const explicit = opts.explicit?.trim();
    if (explicit) return explicit;
    const isChina = stableConfig().get("isChina") === true;
    if (isChina) {
        const mirror = NPM_REGISTRY.china.find((s) => s.trim());
        if (mirror) return mirror;
    }
    return undefined;
}

/**
 * npm 全局 prefix 目录（= `npm_config_prefix` 的值）。
 *
 * 对应 npm 文档的"global prefix"——所有 `npm install -g` 与 `npx` 的
 * 全局产物落点由此派生。
 *
 * 结构化目录名 `_global`（下划线前缀）用于避免与
 * `codeRuntimePackageRoot("npm", <spec-id>)` 的 per-spec 命名空间冲突。
 */
export function npmGlobalPrefixDir(): string {
    return codeRuntimePackageRoot("npm", "_global");
}

/**
 * npm 缓存目录（= `npm_config_cache` 的值）。
 *
 * `npx <pkg>` 会在 `<cache>/_npx/<hash>/` 下铺开临时包；若用默认的
 * `~/.npm/_npx`，用户 home 会持续累积残留（且难以追踪 / 清理）。
 * 统一到我们管理的 runtime 目录，随 nodejs 卸载一起清除。
 */
export function npmCacheDir(): string {
    return codeRuntimePackageRoot("npm", "_cache");
}

/**
 * 用户 `npm install -g <pkg>` 后 `<pkg>` 可执行文件实际所在目录
 * （需加入 PATH 让 shell 能直接命中）。
 *
 * 平台差异：
 *   - Linux / macOS：`<prefix>/bin/<pkg>`（npm 在 Unix 上把 bin shim 放
 *     prefix 的 `bin/` 子目录下）；
 *   - Windows：`<prefix>/<pkg>.cmd`（npm 直接放 prefix 根目录，不建 bin/）。
 *
 * **不要**在 Windows 上也返回 `<prefix>/bin` —— npm 不会在那写东西，
 * 加进 PATH 会让 `foo` 命中 shell 别名 / 其它遥远目录的同名命令（搜索
 * 顺序靠前）。
 *
 * 对**从未用过 npm `-g` 的新环境**，本目录可能还不存在 —— `syncNpmProcessEnv`
 * 会显式 mkdir；即便不存在，把一份非存在目录加进 PATH 也无害（POSIX
 * 的 PATH 语义是"跳过不存在的目录"）。
 */
export function npmGlobalBinDir(): string {
    const prefix = npmGlobalPrefixDir();
    if (process.platform === "win32") return prefix;
    return `${prefix}/bin`;
}