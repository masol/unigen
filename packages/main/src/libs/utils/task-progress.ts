// packages/main/src/libs/utils/task-progress.ts
//
// 任务进度汇报子系统。
//
// 设计目标：
//   - 只暴露 4 个顶层函数：`publishTask` / `report` / `complete` / `fail`；
//   - **幂等**：每次调用都是一份自洽、完整、可重发的快照；
//   - **无状态**：不缓存任何任务、不维护 warnings 列表、不提供查询；
//   - **无业务 ID**：不认识 STARTUP_TASK_ID 之类的常量；id 由调用方定义；
//   - **客户端负责状态**：去重 / 累积 warnings / 记录 startedAt / 终态留存
//     全部在 renderer 完成；本模块只做"把快照扔过去"这一件事。
//
// 与客户端对齐的关键约定：
//   - `warnings` 是**增量**——每次调用只携带"本次新增"的警告；客户端
//     按 `warning.id` 去重累积。同一个 warning.id 重复广播是安全的（幂等）。
//   - `startedAt` / `updatedAt` 均填当前时间；真正的"任务开始时间"由
//     客户端首次收到某 id 时自行记录。
//   - `title` 缺省为 `id`；客户端如需人类可读标题，按 id 建立映射即可。
//
// 权威状态的查询走各子系统的专有接口（如 `appLife.coderuntime.getState`），
// `task:update` 事件只承担"变化通知"的角色。
//
// ── 短期缓存（详见下方 CACHE 注释）────────────────────────────
// 由于 renderer 的订阅（setupEvt）通常晚于主进程启动任务（如 startup）
// 的绝大部分执行，纯广播会导致早期快照被完全丢弃。因此保留一份
// **短期 TTL 缓存**，供 renderer 在 init 阶段一次性拉取，弥补订阅
// 竞态带来的信息缺口。缓存不改变"广播是唯一变化通知"的语义——
// 它只是让客户端可以补历史，而不是替代实时通道。
//
// renderer 完成初始化并开始自行维护任务状态后，应调用
// `stopTaskProgressCache()`：停止写入缓存、清空历史快照，并释放
// globalThis 上的缓存对象。此后本模块只广播，不再保留任何任务状态。

import type {
    TaskSnapshot,
    TaskStatus,
    TaskWarning,
} from "$types/shared/task-progress.js";
import { broadcast } from "./rpcevt.js";

export type { TaskSnapshot, TaskStatus, TaskWarning };

/**
 * 短期 TTL 缓存的结构。
 *
 * 用 `Symbol.for` + `globalThis` 单例承载，避免主进程多入口 / 多 chunk
 * 加载本模块时各自持有一份 `CACHE` 引用导致"写一边读另一边"的问题。
 * 参考仓库中 `Symbol.for("unigen.singleton.splashState")` 的既有做法。
 */
interface TaskProgressCache {
    snapshots: Map<string, TaskSnapshot>;
    timestamps: Map<string, number>;
}

const CACHE_KEY = Symbol.for("unigen.singleton.taskProgressCache");
const CACHE_DISABLED_KEY = Symbol.for(
    "unigen.singleton.taskProgressCacheDisabled",
);
const CACHE_TTL_MS = 60_000;

const g = globalThis as unknown as Record<
    symbol,
    TaskProgressCache | boolean | undefined
>;

function isCacheDisabled(): boolean {
    return g[CACHE_DISABLED_KEY] === true;
}

function getCache(): TaskProgressCache {
    const existing = g[CACHE_KEY];
    if (existing !== undefined && typeof existing === "object") {
        return existing;
    }

    const cache: TaskProgressCache = {
        snapshots: new Map(),
        timestamps: new Map(),
    };
    g[CACHE_KEY] = cache;
    return cache;
}

function purgeExpired(cache: TaskProgressCache): void {
    const now = Date.now();
    for (const [id, ts] of cache.timestamps) {
        if (now - ts > CACHE_TTL_MS) {
            cache.snapshots.delete(id);
            cache.timestamps.delete(id);
        }
    }
}

function cloneSnapshot(s: TaskSnapshot): TaskSnapshot {
    return {
        ...s,
        warnings: s.warnings.map((w) => ({ ...w })),
    };
}

/**
 * 唯一出口：把一份任务快照广播给客户端。
 *
 * 幂等；在缓存启用期间同时更新短期缓存，供 renderer 首帧补拉。
 * 调用 `stopTaskProgressCache()` 后只广播，不再缓存。
 */
export function publishTask(snap: TaskSnapshot): void {
    if (!isCacheDisabled()) {
        const cache = getCache();
        cache.snapshots.set(snap.id, cloneSnapshot(snap));
        cache.timestamps.set(snap.id, Date.now());
        purgeExpired(cache);
    }

    broadcast({
        name: "task:update",
        srcId: -1, //getCurrentProject()?.wid ?? -1,
        payload: snap,
    });
}

/**
 * 停止短期缓存并释放全局缓存对象。
 *
 * renderer 完成初始化、开始自行维护任务状态后调用。调用后：
 *   - 不再写入任何新的任务快照；
 *   - 清空并删除 globalThis 上的缓存对象；
 *   - 查询接口返回空结果。
 *
 * 幂等；停止后不可在本进程内重新启用缓存。
 */
export function stopTaskProgressCache(): void {
    g[CACHE_DISABLED_KEY] = true;

    const cache = g[CACHE_KEY];
    if (cache !== undefined && typeof cache === "object") {
        cache.snapshots.clear();
        cache.timestamps.clear();
    }
    delete g[CACHE_KEY];
}

/**
 * 返回当前缓存中未过期的全部快照（供 rpc handler 使用）。
 *
 * 对外返回克隆后的快照（含 warnings 数组及 warning 对象），避免调用方
 * 意外修改到缓存本体。缓存停止后返回空数组。
 */
export function getAllTaskSnapshots(): TaskSnapshot[] {
    if (isCacheDisabled()) return [];

    const cache = getCache();
    purgeExpired(cache);
    return Array.from(cache.snapshots.values(), cloneSnapshot);
}

/** 按 id 取当前缓存中的快照（供 rpc handler 使用；返回克隆） */
export function getTaskSnapshot(id: string): TaskSnapshot | undefined {
    if (isCacheDisabled()) return undefined;

    const cache = getCache();
    purgeExpired(cache);
    const s = cache.snapshots.get(id);
    return s ? cloneSnapshot(s) : undefined;
}

function clamp(n: number): number {
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, Math.round(n)));
}

function snapshot(
    id: string,
    phase: string,
    message: string,
    progress: number,
    status: TaskStatus,
    warnings: TaskWarning[],
    finishedAt?: number,
): TaskSnapshot {
    const now = Date.now();
    const snap: TaskSnapshot = {
        id,
        title: id,
        phase,
        message,
        progress: clamp(progress),
        status,
        warnings,
        startedAt: now,
        updatedAt: now,
    };
    if (finishedAt !== undefined) snap.finishedAt = finishedAt;
    return snap;
}

/**
 * 上报任务处于执行中。
 *
 * @param id        任务标识（由调用方定义），客户端据此路由到子系统的查询接口
 * @param phase     当前阶段标识（自由字符串，仅用于 icon / i18n）
 * @param message   人类可读的通知
 * @param progress  0 ~ 100（仅作视觉参考，客户端可自行平滑）
 * @param warnings  本次新增的警告（**增量**；客户端按 id 去重累积）
 */
export function report(
    id: string,
    phase: string,
    message: string,
    progress: number,
    warnings: TaskWarning[] = [],
): void {
    publishTask(snapshot(id, phase, message, progress, "running", warnings));
}

/**
 * 上报任务已完成。
 */
export function complete(
    id: string,
    message = "完成",
    warnings: TaskWarning[] = [],
): void {
    publishTask(
        snapshot(
            id,
            "completed",
            message,
            100,
            "completed",
            warnings,
            Date.now(),
        ),
    );
}

/**
 * 上报任务已失败。
 *
 * 失败信息自动附带一条 error 级警告；客户端沿用"按 id 累积 warnings"的规则。
 */
export function fail(id: string, message: string, detail?: string): void {
    const now = Date.now();
    const warning: TaskWarning = {
        id: `${id}.failed`,
        level: "error",
        code: `${id}.failed`,
        message,
        detail,
        timestamp: now,
    };
    publishTask(
        snapshot(id, "failed", message, 0, "failed", [warning], now),
    );
}