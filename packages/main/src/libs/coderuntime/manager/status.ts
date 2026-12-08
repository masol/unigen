// packages/main/src/libs/coderuntime/manager/status.ts
//
// 状态持久化（`codeRuntimeStatus`）的唯一入口。
//
// 职责：
//   - 读 / 写（含 `null` 显式清除语义）；
//   - 进度持久化节流；
//   - 进程重启前遗留 `installing` 收敛为 `interrupted`。
//
// 不负责：状态机判定（由调用方决定写什么）、状态外的事件广播。
//
// 【节流策略说明】
//   历史策略是「距上次 >= 3s 且 Δ >= 10%」（或 force）才写。
//   这个策略对"每秒推进 1%"的解压 / 后处理心跳完全不友好 —— 慢速心跳
//   会被整段吞掉，用户体验到的是"从 60% 突然跳到 80%"。
//
//   新策略：
//     1. force = true         → 立刻写；
//     2. Δ >= 10%             → 立刻写（大跳变如 55→60）；
//     3. 距上次 >= 1500ms 且
//        Δ >= 1%              → 写（允许慢速推进）；
//     其余情况跳过。
//
//   这样既保留「下载阶段稳定 1~2 次/秒」的写盘量级，也让解压/后处理心跳
//   能在 1.5s 内被观察到。

import { stableConfig } from "$libs/store/stable.js";
import type {
    CodeRuntimeEngineStatus,
    CodeRuntimeStatus,
} from "$types/appconfig.js";
import Logger from "electron-log/main.js";
import {
    PROGRESS_PERSIST_INSTANT_DELTA,
    PROGRESS_PERSIST_INTERVAL_MS,
    PROGRESS_PERSIST_MIN_DELTA,
    type StatusPatch,
} from "./types.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class StatusManager {
    #lastProgressPersist = new Map<
        string,
        { percent: number; time: number }
    >();

    read(engineId: string): CodeRuntimeEngineStatus {
        const all = stableConfig().get("codeRuntimeStatus");
        return all?.engines?.[engineId] ?? { state: "not_ready" };
    }

    readAll(): CodeRuntimeStatus {
        const all = stableConfig().get("codeRuntimeStatus");
        return {
            engines: { ...(all?.engines ?? {}) },
            updatedAt: all?.updatedAt ?? 0,
        };
    }

    write(engineId: string, patch: StatusPatch): CodeRuntimeEngineStatus {
        const current = this.read(engineId);
        const next: CodeRuntimeEngineStatus = {
            ...current,
            state: patch.state ?? current.state,
            lastCheckAt: Date.now(),
        };

        const apply = <K extends keyof CodeRuntimeEngineStatus>(
            key: K,
            value: CodeRuntimeEngineStatus[K] | null | undefined,
        ): void => {
            if (value === null) delete next[key];
            else if (value !== undefined) next[key] = value;
        };
        apply("installedRoot", patch.installedRoot);
        apply("executablePath", patch.executablePath);
        apply("lastError", patch.lastError);
        apply("phase", patch.phase);
        apply("message", patch.message);
        apply("progress", patch.progress);
        apply("verifiedVersion", patch.verifiedVersion);

        const all = this.readAll();
        const nextAll: CodeRuntimeStatus = {
            engines: {
                ...all.engines,
                [engineId]: next,
            },
            updatedAt: Date.now(),
        };
        try {
            stableConfig().set("codeRuntimeStatus", nextAll);
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 持久化 ${engineId} 状态失败：${errorMessage(error)}`,
            );
        }
        return next;
    }

    /**
     * 节流持久化进度。
     *
     * 触发条件（任一）：
     *   - `force === true`；
     *   - `Δ >= PROGRESS_PERSIST_INSTANT_DELTA`（10% 大跳变）；
     *   - `距上次 >= PROGRESS_PERSIST_INTERVAL_MS` **且**
     *     `Δ >= PROGRESS_PERSIST_MIN_DELTA`（1% 小步慢进）。
     *
     * 阈值是可调的；当前参数见 `types.ts` 的对应常量。
     */
    persistProgress(
        engineId: string,
        phase: string,
        message: string,
        progress: number,
        force = false,
    ): CodeRuntimeEngineStatus {
        const last = this.#lastProgressPersist.get(engineId);
        const now = Date.now();
        const delta = last ? Math.abs(progress - last.percent) : Infinity;

        if (!force) {
            if (last) {
                const elapsed = now - last.time;
                const isInstant =
                    delta >= PROGRESS_PERSIST_INSTANT_DELTA;
                const isSlowEnough =
                    elapsed >= PROGRESS_PERSIST_INTERVAL_MS &&
                    delta >= PROGRESS_PERSIST_MIN_DELTA;
                if (!isInstant && !isSlowEnough) {
                    return this.read(engineId);
                }
            }
            // last === undefined：首次永远写。
        }

        this.#lastProgressPersist.set(engineId, {
            percent: progress,
            time: now,
        });
        return this.write(engineId, {
            state: "installing",
            phase,
            message,
            progress,
        });
    }

    resetProgressThrottle(engineId: string): void {
        this.#lastProgressPersist.delete(engineId);
    }

    normalizeStale(): void {
        const all = this.readAll();
        const now = Date.now();
        const next = { ...all.engines };
        let changed = false;

        for (const [id, status] of Object.entries(next)) {
            if (!status || status.state !== "installing") continue;
            next[id] = {
                ...status,
                state: "interrupted",
                lastError: status.lastError ?? "安装被中断（进程重启）。",
                lastCheckAt: now,
            };
            changed = true;
            Logger.warn(
                `[CodeRuntime] ${id} 重启前遗留 installing 状态，标记为 interrupted。`,
            );
        }

        if (!changed) return;
        try {
            stableConfig().set("codeRuntimeStatus", {
                engines: next,
                updatedAt: now,
            });
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 收敛 interrupted 状态失败：${errorMessage(error)}`,
            );
        }
    }
}