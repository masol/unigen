// packages/main/src/libs/blueprint/capability/local/helpers.ts
//
// PAC 全局 helper 集合（process-wide，但**不**做全局注册）。
//
// 与 template.ts 中按 run 注入的闭包 helper 不同，本文件的 helper 归入
// 一个不可变集合 PAC_GLOBAL_HELPERS，由 template.ts 在每次渲染时合并进
// per-render helpers。因此：
//   - 不再调用 Handlebars.registerHelper：全局注册是模块加载期的副作用，
//     在 tree-shake / 多打包入口 / HMR 场景下可能被多次执行而重复注册，
//     明确不推荐；
//   - 幂等：多次 import、多次渲染只是展开同一个不可变对象，无副作用；
//   - tree-shake 安全：只有显式 import PAC_GLOBAL_HELPERS 的模块才会包含它。
//
// 适用范围：
//   - 不依赖运行期 ctx / state / compiled 的纯函数 helper；
//   - 通用语义工具（布尔归一化、字符串处理、格式化等）。
//
// 反例（不要放在这里）：
//   - 需要 ctx / state / compiled 的 helper（如 {{storage}} / {{history}}），
//     它们必须按 run 隔离，注册在 template.ts 的 createHelpers 中；
//   - 与内置 helper 同名、会覆盖全局语义的 helper（例如自定义 `if` / `each`），
//     合并时会遮蔽 Handlebars 内置实现，污染所有模板。
//
// 新增 helper 的步骤：
//   1. 在本文件下方实现纯函数并 export（便于单测）；
//   2. 用 HelperDelegate 包裹（Handlebars 会在参数末尾追加 HelperOptions；
//      无参调用时该 options 会顶在第一个位置，必须显式丢弃以区分"无参"）；
//   3. 加入 PAC_GLOBAL_HELPERS 对象；
//   4. 更新《PAC 定义文件说明书》§4 的 helper 清单与 §10 校验项。

import type { HelperDelegate } from "handlebars";

/**
 * 将任意值归一化为严格布尔。
 *
 * 归一化规则（按优先级）：
 *   1. `boolean`  → 原样返回；
 *   2. `number`   → 遵循 JS truthiness：`0` / `-0` / `NaN` 为 false，
 *                   其余（含 `±Infinity`）为 true；
 *   3. `string`   → 去首尾空白 + 忽略大小写后：
 *                    - `"true"` / `"yes"` → true（优先匹配）；
 *                    - `"false"` / `"no"`  → false；
 *                    - 其他非空字符串 → true（遵循 JS「非空字符串为 truthy」的默认）；
 *                    - 空字符串 → false；
 *   4. `null` / `undefined`          → false；
 *   5. `object` / `array` / `function` → true（JS 默认 truthiness）。
 *
 * 为什么需要它：
 *   PrjDB 的 KV 存储（`{{storage}}`）中持久化的"开关"常以字符串
 *   `"true"` / `"false"` 落盘。直接用 `{{#if (storage "flag")}}` 判定时，
 *   字符串 `"false"` 是非空字符串 → truthy → 判定错误。
 *   改用 `{{#if (isTruthyFlag (storage "flag"))}}` 能稳定归一化。
 */
export function isTruthyFlag(value: unknown): boolean {
    if (typeof value === "boolean") return value;

    if (typeof value === "number") {
        // 与 Boolean(value) 对齐：0 / -0 / NaN 为 false，其余（含 ±Infinity）为 true。
        return value !== 0 && !Number.isNaN(value);
    }

    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (normalized === "true" || normalized === "yes") return true;
        if (normalized === "false" || normalized === "no") return false;
        return normalized.length > 0;
    }

    return Boolean(value);
}

/**
 * `{{isTruthyFlag <value>}}` 的 Handlebars 包装。
 *
 * 调用形态：
 *   - `{{isTruthyFlag x}}`                      → 输出 "true" / "false"
 *   - `{{#if (isTruthyFlag x)}}...{{/if}}`      → 作为条件
 *   - `{{#if (isTruthyFlag (storage "k"))}}`    → 结合 storage 使用
 *
 * 无参调用 `{{isTruthyFlag}}` 时返回 false（防呆，不抛错）：
 *   Handlebars 对无参 helper 会把 HelperOptions 作为**第一个**参数传入，
 *   若不丢弃，会把一个对象当作 value 归一化为 true。因此这里固定 pop 掉
 *   末尾参数——有参时是 HelperOptions；无参时它是该次调用唯一的参数。
 */
export const isTruthyFlagHelper: HelperDelegate = (...args: unknown[]) => {
    void args.pop(); // 丢弃 Handlebars 追加的 HelperOptions
    return isTruthyFlag(args[0]);
};

/**
 * PAC 全局 helper 集合（不可变）。
 *
 * template.ts 在每次渲染时以如下顺序合并（后者覆盖前者）：
 *   { ...Handlebars.helpers, ...PAC_GLOBAL_HELPERS, ...perRenderHelpers }
 *
 * 不可变 + 无注册副作用，因此：
 *   - 多次 import / 多次打包入口都不会重复注册；
 *   - 可安全参与 tree-shake（未引用则不打包）。
 *
 * 注意：键名不要与 Handlebars 内置 helper（if / unless / each / with /
 * lookup / log / helperMissing / blockHelperMissing）同名。
 */
export const PAC_GLOBAL_HELPERS: Readonly<Record<string, HelperDelegate>> =
    Object.freeze({
        isTruthyFlag: isTruthyFlagHelper,
    });