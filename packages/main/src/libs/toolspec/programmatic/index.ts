// packages/main/src/libs/toolspec/programmatic/index.ts
//
// 代码预置的 spec 汇总。
//
// 优先级低于 external、高于 builtin —— 一份外部 JSON 可以覆盖同 id 的
// 程序预置；一份内建 JSON 若声明了同 id，会被这里的覆盖率覆盖（实际上
// 不会发生：builtin 与 programmatic 的 id 集合应保持不重叠）。

import type { ToolSpec } from "../types.js";
import { aria2Spec } from "./aria2.js";
import { bashSpec } from "./bash.js";
import { blenderSpec } from "./blender.js";
import { ffmpegSpec } from "./ffmpeg.js";
import { gimpSpec } from "./gimp.js";
import { godotSpec } from "./godot.js";
import { nodejsSpec } from "./nodejs.js";
import { pythonSpec } from "./python.js";

export async function loadProgrammaticSpecs(): Promise<ToolSpec[]> {
    return [
        nodejsSpec,
        pythonSpec,
        bashSpec,
        aria2Spec,
        ffmpegSpec,
        blenderSpec,
        gimpSpec,
        godotSpec,
    ];
}