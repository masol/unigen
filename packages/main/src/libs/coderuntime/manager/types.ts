// packages/main/src/libs/coderuntime/manager/types.ts
//
// manager 子模块共享的内部类型与常量。
//
// 本文件仅依赖共享类型（类型层面无根依赖），可被任意子模块 import，
// **不**持有任何运行时状态。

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
    /** 手动安装模式的下载页 URL（stepValidate 填充）。 */
    manualDownloadUrl?: string;
    /** 下载后的归档路径（stepDownload 填充）。 */
    savePath?: string;
    /** 定位后的全部 executable 路径（stepLocate / runInstaller 填充）。 */
    executables?: ReadyRuntimeExecutables;
    /** 主入口路径（stepLocate / runInstaller 填充）。 */
    executablePath?: string;
    /** 实际安装根目录；安装器可能安装在 rootDir 之外。 */
    installedRoot?: string;
    /** 版本描述（stepVerify 填充）。 */
    version?: string;
}

/** Windows MAX_PATH 260；预留 buffer，超过则预警。 */
export const WINDOWS_MAX_SAFE_PATH = 200;

/**
 * 内部进度持久化节流间隔（毫秒）。
 */
export const PROGRESS_PERSIST_INTERVAL_MS = 1_500;

/**
 * 允许持久化的最小进度变化（百分比）。
 */
export const PROGRESS_PERSIST_MIN_DELTA = 1;

/** 大跳变阈值（百分比）：无论距上次多久，Δ 达到该值即立刻持久化。 */
export const PROGRESS_PERSIST_INSTANT_DELTA = 10;

/** 下载前对候选源并发测速的超时（每源，毫秒）。 */
export const DOWNLOAD_PROBE_TIMEOUT_MS = 8_000;

// ── 解压阶段进度参数 ──────────────────────────────────────────
export const EXTRACT_PROGRESS_BASE = 60;
export const EXTRACT_PROGRESS_CAP = 80;
export const EXTRACT_PROGRESS_BYTES_PER_TICK = 5 * 1024 * 1024;
export const EXTRACT_HEARTBEAT_INTERVAL_MS = 2_000;
export const EXTRACT_HEARTBEAT_IDLE_MS = 5_000;
export const EXTRACT_HEARTBEAT_STEP = 0.5;

// ── 后处理阶段（applyPostExtract）进度参数 ────────────────────
export const POST_EXTRACT_PROGRESS_BASE = EXTRACT_PROGRESS_CAP; // 80
export const POST_EXTRACT_PROGRESS_CAP = 92;
export const POST_EXTRACT_EXPECTED_MS = 60 * 60 * 1_000;
export const POST_EXTRACT_HEARTBEAT_INTERVAL_MS = 1_000;