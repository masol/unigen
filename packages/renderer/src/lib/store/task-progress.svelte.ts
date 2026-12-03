import { safeApi } from "$lib/utils/api";
import evtbus from "$lib/utils/evtbus";
import type {
    TaskSnapshot,
    TaskWarning,
} from "@app/main/types";
import Logger from "electron-log/renderer";

/**
 * 按 warning.id 合并两份增量警告列表。
 *
 * 主进程 `report(...)` 的 `warnings` 是**增量**语义（每次只带"本次新增"），
 * 客户端必须按 id 累积；否则后一次 report 会把前一次的警告整体覆盖掉，
 * 与主进程注释中的约定不一致。
 *
 * 同一 id 重复出现时用新值覆盖旧值（主进程侧称为幂等重发，内容一致）。
 */
function mergeWarnings(
    prev: ReadonlyArray<TaskWarning>,
    next: ReadonlyArray<TaskWarning>,
): TaskWarning[] {
    if (next.length === 0) return [...prev];
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const map = new Map<string, TaskWarning>();
    for (const w of prev) map.set(w.id, w);
    for (const w of next) map.set(w.id, w);
    return [...map.values()];
}

/**
 * 通用任务进度 store。
 *
 * 使用方式（Svelte 5）：
 *   - 组件读某一任务：`const startup = $derived(taskProgressStore.get("startup"))`
 *   - 状态栏读聚合：`const digest = $derived(taskProgressStore.digest)`
 *   - 事件订阅只在 `taskProgressStore.init()` 内做一次：
 *       `await taskProgressStore.init()`
 *
 * 关于"是否需要给每个 id 返回 store"：
 *   不需要。Svelte 5 的 `$state` 本身就是细粒度响应式的（在 .svelte.ts 中
 *   对 `Record` 赋值是 key 级触发）。`get(id)` 读取 `#tasks[id]` 会把依赖
 *   绑定到该 key 上；放进 `$derived` / `$effect` 就会自动重新求值。
 *   若额外返回一个"每 id 的 store 对象"，除了多一层封装与生命周期管理，
 *   无法带来任何响应性增益，反而在跨组件共享时不必要地增加心智负担。
 */
class TaskProgressStore {
    #tasks = $state<Record<string, TaskSnapshot>>({});
    #inited = false;

    #onTaskUpdate = (snapshot: TaskSnapshot): void => {
        this.apply(snapshot);
    };

    get all(): TaskSnapshot[] {
        return Object.values(this.#tasks);
    }

    get(id: string): TaskSnapshot | undefined {
        return this.#tasks[id];
    }

    /**
     * 负责监听 evtbus 中的 task:update 事件（由主进程发送），并在订阅后
     * 立即通过 API 拉取一次主进程侧的短期缓存，补齐"订阅之前已发生"
     * 的任务快照（典型场景：startup 任务在 setupEvt 完成前就已结束）。
     *
     * 多次调用是幂等的。
     */
    async init(): Promise<void> {
        if (this.#inited) return;
        this.#inited = true;
        Logger.debug(
            "[task-progress-store] init: subscribing to task:update",
        );
        evtbus.on("task:update", this.#onTaskUpdate);

        // 主动补拉历史快照。
        //
        // 主进程侧 `publishTask` 会保留一份短期 TTL 缓存
        // （见 packages/main/src/libs/utils/task-progress.ts），
        // renderer 在订阅后一次性拉取便可拿到 startup 等早于订阅的任务
        // 的"当前状态"。
        try {
            const snapshots = await safeApi().system.getAllTS() as TaskSnapshot[] | undefined;
            if (Array.isArray(snapshots)) {
                for (const s of snapshots) this.apply(s);
                Logger.debug(
                    `[task-progress-store] initial pull applied: ${snapshots.length} snapshot(s)`,
                );
            } else {
                Logger.debug(
                    "[task-progress-store] initial pull returned non-array",
                    snapshots,
                );
            }
        } catch (e) {
            Logger.warn("[task-progress-store] initial pull failed", e);
        }
    }

    /**
     * 汇总告警信息，用于 status bar 之类的全局组件。
     * 只统计 warn / error；info 级可能由业务自行取用。
     */
    get digest(): { total: number; errorCount: number; warnCount: number } {
        let total = 0;
        let errorCount = 0;
        let warnCount = 0;
        for (const snap of Object.values(this.#tasks)) {
            for (const w of snap.warnings) {
                total++;
                if (w.level === "error") errorCount++;
                else if (w.level === "warn") warnCount++;
            }
        }
        return { total, errorCount, warnCount };
    }

    /**
     * 应用来自主进程的最新快照。
     *
     * - warnings 按 id 增量合并（不覆盖历史），其余字段以最新快照为准；
     * - 对非法 payload 做防御：如果 evtbus 传的是 envelope 或结构不符，
     *   直接丢弃并打日志，避免以 `undefined` 作为 key 污染 store。
     */
    apply(snapshot: TaskSnapshot): void {
        if (!snapshot || typeof snapshot.id !== "string") {
            Logger.debug(
                "[task-progress-store] ignore invalid task:update payload",
                snapshot,
            );
            return;
        }

        const incomingWarnings = Array.isArray(snapshot.warnings)
            ? snapshot.warnings
            : [];

        const prev = this.#tasks[snapshot.id];
        const merged: TaskSnapshot = prev
            ? {
                ...snapshot,
                warnings: mergeWarnings(prev.warnings, incomingWarnings),
            }
            : {
                ...snapshot,
                warnings: [...incomingWarnings],
            };

        this.#tasks[snapshot.id] = merged;
    }

    remove(id: string): void {
        if (!(id in this.#tasks)) return;
        const next = { ...this.#tasks };
        delete next[id];
        this.#tasks = next;
    }

    clearFinished(): void {
        const next: Record<string, TaskSnapshot> = {};
        let changed = false;
        for (const [id, snap] of Object.entries(this.#tasks)) {
            if (snap.status === "completed" || snap.status === "cancelled") {
                changed = true;
                continue;
            }
            next[id] = snap;
        }
        if (changed) this.#tasks = next;
    }

    /** 某任务的全部告警（无任务时返回空数组，便于模板分支渲染） */
    warningsOf(id: string): ReadonlyArray<TaskWarning> {
        return this.#tasks[id]?.warnings ?? [];
    }
}

const KEY = Symbol.for("unigen.renderer.taskProgress");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const taskProgressStore: TaskProgressStore = ((globalThis as any)[KEY] ??=
    new TaskProgressStore());

export type { TaskSnapshot, TaskWarning };
