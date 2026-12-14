// packages/main/src/libs/tooldb/tools/proc/shared.ts
//
// 内建 proc 工具的公共包装：懒安装 + 等待就绪。
//
// 【工作顺序】
//   1. 工具 execute 入口先调用
//      `appLife.coderuntime.ensureEngineReadyOrThrow(engineId, { input })`；
//   2. 该函数内部先走 `assertReady()` 快路径：
//        - 已就绪：直接返回，不申请任何权限；
//        - 未就绪：才申请「配置权限」，批准后自动启用并按需安装；
//   3. 就绪后执行原始 `execute`。
//
// 【关于 input 透传】
//   权限确认窗口里需要展示“本次要执行什么”。具体展示逻辑收敛在
//   `lazy-ensure.ts#summarizeInputForPermission`：只看 input 里与
//   “动作”相关的字段（command / code / script_path / url / args / path），
//   **不碰** headers / env / dependencies，避免泄露 token 或引入大段
//   无关内容。本文件只负责把 input 原样透传给 `ensureEngineReadyOrThrow`。
//
// 【为什么权限不放在本文件】
//   权限申请必须发生在“确认未就绪”之后。若放在本包装层无条件申请，
//   会出现：
//     - 已就绪的工具仍然弹权限；
//     - `proc/shared.ts` 与 `lazy-ensure.ts` 对同一次调用重复申请权限。
//   因此权限申请统一收口到 `ensureEngineReadyOrThrow()` 的慢路径。
//
// 【权限 scope】
//   运行本地软件属于“配置”类操作（自动启用 / 首次安装都会改动本机
//   环境），因此懒安装内部申请 `config` 权限，而非 `code`。
//
// 【与 `exec` 工具的关系】
//   与 `exec` 等本地执行类工具复用同一 `config` scope，
//   确保“一次授权、多工具复用”。
//
// 【依赖倒置】
//   本文件不 import `coderuntime/manager`，也不 import
//   `lazy-ensure`（避免重新引入循环）。它只依赖
//   `appLife.coderuntime` 注册表：真实 service 在应用启动编排阶段由
//   外部赋值 `appLife.coderuntime = codeRuntimeManager`。

import type { ToolDefinition } from "$libs/tooldb/type.js";
import { appLife } from "$libs/utils/tapable/applife.js";

/**
 * 为 spec 生成的工具包上：
 *   1. 懒检查 / 懒安装（未就绪时才申请权限并安装）；
 *   2. 原始 `execute`。
 *
 * **input 透传**：取出 `args[0]`（= `ToolDefinition.execute` 的第一个参数，
 * 即 Zod 校验后的 input），作为 `ensureEngineReadyOrThrow` 的 `input`
 * 传入，用于权限窗口展示“本次要执行什么”。`execute` 的剩余参数原样
 * 转发给底层 `def.execute(...args)`，不改变其行为。
 */
export function wrapWithLazyEnsure(
    tools: Array<ToolDefinition<unknown, unknown>>,
    engineId: string,
): Array<ToolDefinition<unknown, unknown>> {
    return tools.map((def) => ({
        ...def,
        execute: (async (
            ...args: Parameters<typeof def.execute>
        ) => {
            // ① 先检查是否就绪；未就绪才申请权限、启用并安装。
            //    `args[0]` 是本工具的 input；`makeExecute` 只使用第一个参数，
            //    这里按此约定透传，避免引入对 ToolDefinition 签名的额外假设。
            const input = args[0] as unknown;
            await appLife.coderuntime.ensureEngineReadyOrThrow(engineId, { input });

            // ② 原样执行 spec 生成的 `execute`。
            return def.execute(...args);
        }) as typeof def.execute,
    }));
}