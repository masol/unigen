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

/**
 * 内部进度持久化节流间隔（毫秒）。
 *
 * 语义：距上次写入 >= 该值**且**进度变化 >= `PROGRESS_PERSIST_MIN_DELTA`
 * 时才会写盘（除非调用方显式 `force=true`）。
 *
 * 历史上是 3000ms + 10%；改为 1500ms + 1%：
 *   - 下载阶段一直是大跳变（百分比增速 >10%/秒），行为基本不变，但
 *     磁盘写盘频率上限从 0.33Hz 提到 0.67Hz —— `stableConfig` 的持久化
 *     是同步 JSON 写，config 文件很小，代价可忽略；
 *   - 解压 / 后处理心跳的「每秒 +1%」慢推进原本会被旧策略整段吞掉，
 *     新策略保证每 1.5s 至少能写盘一次。
 */
export const PROGRESS_PERSIST_INTERVAL_MS = 1_500;

/**
 * 允许持久化的最小进度变化（百分比）。
 *
 * 与 `PROGRESS_PERSIST_INTERVAL_MS` 联合使用：避免"每次 +0.02%"的心跳
 * 因为间隔达到而疯狂写盘。
 */
export const PROGRESS_PERSIST_MIN_DELTA = 1;

/** 大跳变阈值（百分比）：无论距上次多久，Δ 达到该值即立刻持久化。 */
export const PROGRESS_PERSIST_INSTANT_DELTA = 10;

/** 下载前对候选源并发测速的超时（每源，毫秒）。 */
export const DOWNLOAD_PROBE_TIMEOUT_MS = 8_000;

// ── 解压阶段进度参数 ──────────────────────────────────────────

/**
 * 解压进度的"基础进度区间"：[EXTRACT_PROGRESS_BASE, EXTRACT_PROGRESS_CAP]。
 *
 * 真实进度（由 `onEntry` 累计字节推导）只会在此区间内平滑推进；
 * 一旦进入 stepPostExtract，base 就让位给后处理心跳。
 */
export const EXTRACT_PROGRESS_BASE = 60;
export const EXTRACT_PROGRESS_CAP = 80;

/**
 * 每累计 `EXTRACT_PROGRESS_BYTES_PER_TICK` 字节，进度 +1%。
 *
 * 默认 5MB/1%：
 *   - ffmpeg（~200MB 解压后）→ 40%（实际封顶到 20% 变化空间，即到 80%）；
 *   - MSYS2（解压后 200~400MB）→ 同样吃满；
 *   - 小归档（<5MB）→ 只 +1~2%，随后靠时间心跳补齐；
 *   - 巨大归档（Python 全家桶可能 500MB+）→ 同样在 20% 空间内推进，
 *     **绝不越过 80%**。
 */
export const EXTRACT_PROGRESS_BYTES_PER_TICK = 5 * 1024 * 1024;

/** 解压阶段「无 onEntry」时的兜底心跳间隔（毫秒）。 */
export const EXTRACT_HEARTBEAT_INTERVAL_MS = 2_000;

/**
 * 解压阶段失速判定：超过该毫秒数未收到 `onEntry`，视作「当前条目是大文件 /
 * onEntry 稀疏触发」，用心跳补进度。
 *
 * 定 5s：一般归档条目粒度足够细（每几十~几百 ms 一条），只有在 tar.xz
 * 这类"必须解压整个归档才能开始按条目回调"的场景才会频繁触发。
 */
export const EXTRACT_HEARTBEAT_IDLE_MS = 5_000;

/**
 * 解压阶段心跳每一步推进的百分点。
 *
 * 保守选择：每 2 秒 +0.5%，2 分钟内最多 +30%，但被 `EXTRACT_PROGRESS_CAP`
 * 硬截断。即使归档内只有一个巨大文件、`onEntry` 长期不触发，也永远走不到
 * 越界的百分比。
 */
export const EXTRACT_HEARTBEAT_STEP = 0.5;

// ── 后处理阶段（applyPostExtract）进度参数 ────────────────────

/**
 * 后处理进度区间：[POST_EXTRACT_PROGRESS_BASE, POST_EXTRACT_PROGRESS_CAP]。
 *
 * 后处理（uv python install / pacman -Syy）没有可观测的真实进度，
 * 因此只能按「时间线性外推」——保守系数见下。
 */
export const POST_EXTRACT_PROGRESS_BASE = EXTRACT_PROGRESS_CAP; // 80
export const POST_EXTRACT_PROGRESS_CAP = 92;

/**
 * 后处理「预期耗时」（毫秒），用于外推进度百分比。
 *
 * 默认 1 小时：这样每一步（每秒）只 +0.0033%，几乎看不出来直线逼近。
 * 需要说明的是：
 *   - 该外推**永远不会越过 `POST_EXTRACT_PROGRESS_CAP`**（80→92），
 *     即使后处理跑 3 小时，最多也只到 92%；
 *   - 后处理一旦结束，pipeline 立刻跳到 verifying 阶段（92→96→100），
 *     用户不会感到"到最后卡住"。
 *
 * 若未来某天发现 uv / pacman 的耗时规律更明确，可下调到比如 30 分钟；
 * 但**默认值必须偏保守**——宁可推进慢，不可爆表。
 */
export const POST_EXTRACT_EXPECTED_MS = 60 * 60 * 1_000;

/** 后处理心跳间隔（毫秒）。 */
export const POST_EXTRACT_HEARTBEAT_INTERVAL_MS = 1_000;