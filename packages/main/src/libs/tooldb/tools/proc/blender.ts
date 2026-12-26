// packages/main/src/libs/tooldb/tools/proc/blender.ts
//
// 内建 Blender 工具的永久注册入口。
//
// 【依赖倒置】
//   通过 `appLife.coderuntime` 访问运行时能力，不再直接 import
//   `coderuntime/manager`。

import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { blenderSpec } from "$libs/toolspec/programmatic/blender.js";
import {
    createToolsFromSpec,
    type ToolFactoryHooks,
} from "$libs/toolspec/tool-factory.js";
import {
    appLife,
} from "$libs/utils/tapable/applife.js";
import { wrapWithLazyEnsure } from "./shared.js";

export function createBlenderTools(): Array<
    ToolDefinition<unknown, unknown>
> {
    const hooks: ToolFactoryHooks = assembleBuiltinHooks();

    const raw = createToolsFromSpec({
        spec: blenderSpec,
        resolveRuntime: () => appLife.coderuntime.assertReady("blender"),
        buildEnv: () => ({}),
        hooks,
    });

    return wrapWithLazyEnsure(raw, "blender");
}