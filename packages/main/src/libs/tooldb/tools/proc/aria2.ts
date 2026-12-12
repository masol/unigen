// packages/main/src/libs/tooldb/tools/proc/aria2.ts
//
// 内建 aria2 工具的永久注册入口。

import {
    codeRuntimeManager,
} from "$libs/coderuntime/manager/index.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { aria2Spec } from "$libs/toolspec/programmatic/aria2.js";
import {
    createToolsFromSpec,
    type ToolFactoryHooks,
} from "$libs/toolspec/tool-factory.js";
import { wrapWithLazyEnsure } from "./shared.js";

export function createAria2Tools(): Array<
    ToolDefinition<unknown, unknown>
> {
    const hooks: ToolFactoryHooks = assembleBuiltinHooks();

    const raw = createToolsFromSpec({
        spec: aria2Spec,
        resolveRuntime: () => codeRuntimeManager.assertReady("aria2"),
        buildEnv: () => ({}),
        hooks,
    });

    return wrapWithLazyEnsure(raw, "aria2");
}