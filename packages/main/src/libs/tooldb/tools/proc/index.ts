// packages/main/src/libs/tooldb/tools/proc/index.ts
//
// 内建工具的统一注册入口。
//
// 语义：
//   - 八个内建引擎（python / nodejs / bash / aria2 / ffmpeg / blender /
//     gimp / godot）的 tool **无条件**注册到 `globalToolDB`；
//   - 是否就绪 / 是否需要实际安装，交给每个 tool 的 `execute` 前置
//     `ensureEngineReadyOrThrow` 判断；
//   - 本函数应**幂等**，重复调用不重复注册（由 `globalToolDB.register`
//     自身的注册/覆盖语义决定 —— 若其中不允许同 id 覆盖，见下文注释）。

import type { ToolDefinition } from "$libs/tooldb/type.js";
import { createAria2Tools } from "./aria2.js";
import { createBashTools } from "./bash.js";
import { createBlenderTools } from "./blender.js";
import { createFfmpegTools } from "./ffmpeg.js";
import { createGimpTools } from "./gimp.js";
import { createGodotTools } from "./godot.js";
import { createNodejsTools } from "./nodejs.js";
import { createPythonTools } from "./python.js";

/**
 * 构建全部内建 tool 定义（不注册）。供单元测试 / 需要在注册前做过滤的
 * 场景使用。
 */
export function buildBuiltinProcTools(): Array<
    ToolDefinition<unknown, unknown>
> {
    return [
        ...createPythonTools(),
        ...createNodejsTools(),
        ...createBashTools(),
        ...createAria2Tools(),
        ...createFfmpegTools(),
        ...createBlenderTools(),
        ...createGimpTools(),
        ...createGodotTools(),
    ];
}