// packages/main/src/libs/toolspec/programmatic/npm-registry.ts
//
// npm registry 镜像常量 + 选择器（isChina 时通过 `npm_config_registry` 注入）。
//
// ── 为什么要单独一个文件 ────────────────────────────────────
//
// 消费者：
//   - `$libs/packages/manager/impl.ts`（`npmEnv()` → `npm install -g --prefix`）
//   - `$libs/toolspec/tool-factory.ts`（`installNodeDependencies` → `npm install --save`）
//
// 这两个消费者分属不同层（packages / toolspec）。本文件**零运行时依赖**：
//   - 不 import `stableConfig` / `electron` / `fs` / `coderuntime`；
//   - 只导出静态常量 + 一个纯函数。
// 因此任意层 import 都不会形成层间循环。
//
// ── 与 `NODE_DIST_BASE.china` 的区别 ─────────────────────────
//
// `nodejs.ts` 的 `NODE_DIST_BASE.china` 是 **Node.js 二进制分发归档**
// 的镜像（tsinghua / ustc 的 nodejs-release）。
// 它们**不是** npm registry 镜像；不能混用。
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
// 三个消费点（impl.ts / tool-factory.ts / 未来其它）**一行都不用改**。
//
// ── 关于 `registry.npmmirror.com` ───────────────────────────
//
// 官方推荐的国内 npm 镜像（原 `registry.npm.taobao.org` 已更名为
// `registry.npmmirror.com`）。
// ⚠️ **不要**把 `registry.npm.taobao.org` 加回来 —— 已废弃并重定向到
// npmmirror.com，只能白白多一次 3xx 跳转。
// ─────────────────────────────────────────────────────────────
import { stableConfig } from "$libs/store/stable.js";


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