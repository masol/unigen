// packages/main/src/libs/toolspec/types.ts
//
// Tool Spec 的类型入口。
//
// 类型定义已迁移到 schema.ts，由 zod schema 推断；本文件只保留稳定的
// re-export 与 LoadedToolSpec，避免调用方发生迁移。

import type { ToolSpec } from "./types.schema.js";

export type {
    PlatformMap, ToolSpec, ToolSpecCwd, ToolSpecDetect, ToolSpecExec, ToolSpecExecMode, ToolSpecExecutable,
    ToolSpecInstall, ToolSpecInstallStrategy, ToolSpecJsonSchema, ToolSpecKind, ToolSpecLocateMode, ToolSpecOutput, ToolSpecPostExtractKind, ToolSpecReportMode,
    ToolSpecStdin, ToolSpecTool, ToolSpecVerify, ToolSpecVerifyParser
} from "./types.schema.js";

/** 加载后的 spec（带来源信息）。 */
export interface LoadedToolSpec {
    spec: ToolSpec;
    /**
     * 来源：
     *   - `builtin`     ：内建 JSON（`toolspec/builtin/*.json`）；
     *   - `programmatic`：代码预置（`toolspec/programmatic/*.ts`）；
     *   - `external`    ：用户新增（`<userData>/runtime/code/toolspecs/*.json`）。
     *
     * 优先级（低 → 高）：builtin < programmatic < external。
     */
    source: "builtin" | "programmatic" | "external";
    /** 外部文件路径（仅 external 有）。 */
    sourcePath?: string;
}