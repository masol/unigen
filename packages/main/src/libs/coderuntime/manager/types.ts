// packages/main/src/libs/coderuntime/manager/types.ts
//
// manager 子模块共享的内部类型与常量。
//
// 本文件仅依赖共享类型（类型层面无根依赖），可被任意子模块 import，
// **不**持有任何运行时状态。

import type { ToolDefinition } from "$libs/tooldb/type.js";
import type { ToolSpec } from "$libs/toolspec/types.js";
import type {
    CodeRuntimeEngineConfig,
    CodeRuntimeEngineState,
} from "$types/appconfig.js";
import type {
    EngineRuntimeHandler,
    ReadyRuntimeExecutables,
} from "../types.js";

/**
 * 状态补丁。
 *
 * 使用 `null` 表示**显式清除**字段；`undefined`（不传）表示保留旧值。
 */
export interface StatusPatch {
    state?: CodeRuntimeEngineState;
    installedRoot?: string | null;
    executablePath?: string | null;
    lastError?: string | null;
    phase?: string | null;
    message?: string | null;
    progress?: number | null;
    verifiedVersion?: string | null;
}

/**
 * Pipeline 执行期间在 step 之间传递的上下文。
 *
 * 所有 step 接收同一个 `PipelineContext`，不互相依赖返回值类型；
 * 便于新增 step 或单测时 stub 后续 step。
 */
export interface PipelineContext {
    engineId: string;
    spec: ToolSpec;
    engineCfg: CodeRuntimeEngineConfig;
    handler: EngineRuntimeHandler;
    taskId: string;
    rootDir: string;
    downloadDir: string;
    signal: AbortSignal;
    controller: AbortController;
    /** 已排序的下载 URL（stepProbe 填充）。 */
    orderedUrls?: string[];
    /** 下载后的归档路径（stepDownload 填充）。 */
    savePath?: string;
    /** 定位后的全部 executable 路径（stepLocate 填充）。 */
    executables?: ReadyRuntimeExecutables;
    /** 主入口路径（stepLocate 填充）。 */
    executablePath?: string;
    /** 版本描述（stepVerify 填充）。 */
    version?: string;
}

export type RegisterToolFn = (
    def: ToolDefinition<unknown, unknown>,
) => Promise<unknown>;

/** Windows MAX_PATH 260；预留 buffer，超过则预警。 */
export const WINDOWS_MAX_SAFE_PATH = 200;

/** 内部进度持久化节流间隔（毫秒）。 */
export const PROGRESS_PERSIST_INTERVAL_MS = 3_000;

/** 下载前对候选源并发测速的超时（每源，毫秒）。 */
export const DOWNLOAD_PROBE_TIMEOUT_MS = 8_000;