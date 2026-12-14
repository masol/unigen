// packages/main/src/libs/tooldb/tools/proc/bash.ts
//
// 内建 bash 工具（Windows 下为 MSYS2）的永久注册入口。
//
// 设计要点：
//   - 复用 `toolspec/programmatic/bash.ts` 的 spec（single source of truth）；
//   - 通过 `createToolsFromSpec` 生成 `ToolDefinition`（与既有实现完全一致，
//     不重复描述 inputSchema / exec 模板）；
//   - 统一委托给 `./shared.js` 的 `wrapWithLazyEnsure`：
//       * 先申请「代码权限」（未获批则中止，不触发任何安装副作用）；
//       * 再懒安装（未就绪时按需下载 / 解压）；
//       * 最后执行原始 `execute`；
//   - 保留 `builtin-hooks.ts` 里的 MSYS2 rewrite hook（Windows 特化）。
//
// 【依赖倒置】
//   通过 `appLife.coderuntime` 访问运行时能力，不再直接 import
//   `coderuntime/manager` —— 打断 `tools/proc` 与 `coderuntime` 之间的
//   循环依赖。

import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { bashSpec } from "$libs/toolspec/programmatic/bash.js";
import {
    createToolsFromSpec,
    type ToolFactoryHooks,
} from "$libs/toolspec/tool-factory.js";
import {
    appLife,
} from "$libs/utils/tapable/applife.js";
import { wrapWithLazyEnsure } from "./shared.js";

/**
 * 组装 bash 的工具定义。
 *
 * 该函数**不**注册到 `globalToolDB`，由调用方（`/proc/index.ts` 或
 * 启动编排）统一注册，避免多个入口重复注册。
 */
export function createBashTools(): Array<
    ToolDefinition<unknown, unknown>
> {
    const hooks: ToolFactoryHooks = assembleBuiltinHooks();

    const raw = createToolsFromSpec({
        spec: bashSpec,
        resolveRuntime: () => appLife.coderuntime.assertReady("bash"),
        // bash 本身不需要 uv 环境；envProvider 在 spec 里是 "none"。
        buildEnv: () => ({}),
        hooks,
    });

    return wrapWithLazyEnsure(raw, "bash");
}