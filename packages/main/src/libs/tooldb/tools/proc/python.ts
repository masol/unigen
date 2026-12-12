// packages/main/src/libs/tooldb/tools/proc/python.ts
//
// 内建 Python（uv）工具的永久注册入口。

import {
    codeRuntimeManager,
} from "$libs/coderuntime/manager/index.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { pythonSpec } from "$libs/toolspec/programmatic/python.js";
import { buildUvEnv } from "$libs/toolspec/programmatic/python.runtime.js";
import {
    createToolsFromSpec,
    type ToolFactoryHooks,
} from "$libs/toolspec/tool-factory.js";
import { wrapWithLazyEnsure } from "./shared.js";

export function createPythonTools(): Array<
    ToolDefinition<unknown, unknown>
> {
    const hooks: ToolFactoryHooks = assembleBuiltinHooks();

    const raw = createToolsFromSpec({
        spec: pythonSpec,
        resolveRuntime: () => codeRuntimeManager.assertReady("python"),
        // uv 环境（PYPI / PYTHON_BUILD_STANDALONE 镜像、缓存目录）
        // 都集中在 `buildUvEnv`；spec 里 envProvider === "uv"，
        // `createToolsFromSpec` 会把它原样交给这里。
        buildEnv: (provider) => {
            if (provider === "uv" || provider === "python") {
                return buildUvEnv();
            }
            return {};
        },
        hooks,
    });

    return wrapWithLazyEnsure(raw, "python");
}