// packages/main/src/libs/tooldb/tools/proc/godot.ts
//
// 内建 Godot 工具的永久注册入口。
//
// 与 nodejs / ffmpeg 一致：通过 `appLife.coderuntime` 访问运行时能力，
// 不直接 import manager；工具执行前由 `wrapWithLazyEnsure` 触发
// `ensureEngineReadyOrThrow("godot")`（manual 策略会在首次调用时走
// 浏览器下载 → confirm → 路径验证流程）。

import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { godotSpec } from "$libs/toolspec/programmatic/godot.js";
import {
    createToolsFromSpec,
    type ToolFactoryHooks,
} from "$libs/toolspec/tool-factory.js";
import {
    appLife,
} from "$libs/utils/tapable/applife.js";
import { wrapWithLazyEnsure } from "./shared.js";

export function createGodotTools(): Array<
    ToolDefinition<unknown, unknown>
> {
    const hooks: ToolFactoryHooks = assembleBuiltinHooks();

    const raw = createToolsFromSpec({
        spec: godotSpec,
        resolveRuntime: () => appLife.coderuntime.assertReady("godot"),
        buildEnv: () => ({}),
        hooks,
    });

    return wrapWithLazyEnsure(raw, "godot");
}