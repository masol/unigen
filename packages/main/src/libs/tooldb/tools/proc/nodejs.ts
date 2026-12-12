// packages/main/src/libs/tooldb/tools/proc/nodejs.ts
//
// 内建 Node.js 工具的永久注册入口。

import {
    codeRuntimeManager,
} from "$libs/coderuntime/manager/index.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { nodejsSpec } from "$libs/toolspec/programmatic/nodejs.js";
import {
    createToolsFromSpec,
    type ToolFactoryHooks,
} from "$libs/toolspec/tool-factory.js";
import { wrapWithLazyEnsure } from "./shared.js";

export function createNodejsTools(): Array<
    ToolDefinition<unknown, unknown>
> {
    const hooks: ToolFactoryHooks = assembleBuiltinHooks();

    const raw = createToolsFromSpec({
        spec: nodejsSpec,
        resolveRuntime: () => codeRuntimeManager.assertReady("nodejs"),
        buildEnv: () => ({}),
        hooks,
    });

    return wrapWithLazyEnsure(raw, "nodejs");
}