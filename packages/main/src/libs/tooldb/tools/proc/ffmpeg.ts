// packages/main/src/libs/tooldb/tools/proc/ffmpeg.ts
//
// 内建 FFmpeg（含 ffprobe）工具的永久注册入口。

import {
    codeRuntimeManager,
} from "$libs/coderuntime/manager/index.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { ffmpegSpec } from "$libs/toolspec/programmatic/ffmpeg.js";
import {
    createToolsFromSpec,
    type ToolFactoryHooks,
} from "$libs/toolspec/tool-factory.js";
import { wrapWithLazyEnsure } from "./shared.js";

/**
 * ffmpeg 的两个 tool（`run_ffmpeg` / `probe_media`）共享同一个 `ffmpeg`
 * 引擎；`probe_media` 通过 `exec.binaryRef = "ffprobe"` 选择子可执行文件。
 * 二者共用同一个懒安装入口。
 */
export function createFfmpegTools(): Array<
    ToolDefinition<unknown, unknown>
> {
    const hooks: ToolFactoryHooks = assembleBuiltinHooks();

    const raw = createToolsFromSpec({
        spec: ffmpegSpec,
        resolveRuntime: () => codeRuntimeManager.assertReady("ffmpeg"),
        buildEnv: () => ({}),
        hooks,
    });

    return wrapWithLazyEnsure(raw, "ffmpeg");
}