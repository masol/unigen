// packages/main/src/libs/mcp/prerequisite-pool.ts
//
// 前置进程池：以「前置命令 + env 指纹 + cwd」为 key 复用进程。
//
// ── 本轮改动 ────────────────────────────────────────────────
//
//   1. ✨ `acquire(command, env?, cwd?)` —— 新增第三参数 `cwd`。
//      key 计算规则扩为 `command` + （env 非空时）`\0<stableStringify(env)>`
//      + （cwd 非空时）`\0<cwd>`。旧调用方（不传 cwd）保持相同 key。
//   2. ✨ Entry 增加 `cwd?: string` 字段；`#ensureEntry` 将 cwd 透传给
//      `#launch(command, env, cwd)`，从而在 `spawn` 时生效。
//   3. PrerequisiteLease 增加 `cwd?: string` 字段；调用方（连接层）可用
//      它识别哪个前置进程属于哪个 cwd 实例。
//   4. 其它逻辑（refCount、idle 关闭、warning 去重、事件广播）不变。
//
// ── 为什么 key 要加 cwd ────────────────────────────────────
//
//   同一个 `prerequisiteCommand` 在不同 project cwd 下运行时，其内部
//   行为（读写文件、创建目录、日志落盘）会不同。当前实现下需要视为
//   **多个独立进程**，不能误共享。与 env 指纹同理。
//
//   注：触发此分支的前提是连接层把 projectScoped 的 cwd 传过来；
//   非 projectScoped 场景下 cwd 通常为 undefined，key 与旧版完全一致。

import { SerializedQueue } from "$libs/utils/async-queue.js";
import type { McpProcessPoolStats } from "$types/shared/mcp.js";
import Logger from "electron-log/main.js";
import pMap from "p-map";
import { McpPrerequisitePoolClosedError } from "./errors.js";
import { broadcastMcpProcess, notifyMcpWarning } from "./notify.js";
import {
    launchPrerequisite,
    type PrerequisiteProcess,
} from "./prerequisite.js";
import { stableStringify } from "./stable.js";

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const CLOSE_CONCURRENCY = 4;

// ─────────────────────────────────────────────────────────────
// 公共类型
// ─────────────────────────────────────────────────────────────

/**
 * 进程租约。
 *
 * 本轮新增 `cwd?: string`：由调用方（连接层）决定是否传入，供上层判断
 * 此 leasе 对应哪个项目目录；不传时保持旧行为。
 */
export interface PrerequisiteLease {
    readonly command: string;
    readonly key: string;
    readonly cwd?: string;
    readonly process: PrerequisiteProcess;
    release(): void;
}

export type PrerequisitePoolEventKind = "started" | "exited";

export interface PrerequisitePoolEvent {
    kind: PrerequisitePoolEventKind;
    command: string;
    /** 复合 key（command + env 指纹 + cwd）。 */
    key: string;
    pid?: number;
}

export interface PrerequisitePoolOptions {
    launch?: typeof launchPrerequisite;
    idleTimeoutMs?: number;
    onEvent?: (event: PrerequisitePoolEvent) => void;
}

// ─────────────────────────────────────────────────────────────
// 内部结构
// ─────────────────────────────────────────────────────────────

interface Entry {
    key: string;
    command: string;
    env?: Readonly<Record<string, string>>;
    /** ✨ 本轮新增：前置进程的工作目录（未指定时为 undefined，主体保持父进程 cwd）。 */
    cwd?: string;
    process: PrerequisiteProcess;
    refCount: number;
    state: "ready" | "closed";
    idleTimer?: ReturnType<typeof setTimeout>;
}

/**
 * 组合出池内 key。
 *
 * 语义：
 *   - 只有 command（旧）→ 返回 `command`（保持向后兼容）；
 *   - env 非空 → 追加 `\0<stableStringify(env)>`；
 *   - cwd 非空 → 追加 `\0<cwd>`。
 *
 * 说明：
 *   - `\0` 是字段分隔符，正常命令行不可能含此字符；
 *   - 本函数是本池"哪些进程可以共享"的唯一真相源。
 */
function makeEntryKey(
    command: string,
    env?: Readonly<Record<string, string>>,
    cwd?: string,
): string {
    const parts: string[] = [command];
    if (env && Object.keys(env).length > 0) {
        parts.push(stableStringify(env));
    }
    if (cwd) {
        parts.push(cwd);
    }
    if (parts.length === 1) return command;
    return parts.join("\u0000");
}

// ─────────────────────────────────────────────────────────────
// Pool
// ─────────────────────────────────────────────────────────────

export class PrerequisitePool {
    readonly #queue = new SerializedQueue();
    readonly #entries = new Map<string, Entry>();
    readonly #launch: typeof launchPrerequisite;
    readonly #idleTimeoutMs: number;
    readonly #onEvent?: (event: PrerequisitePoolEvent) => void;
    #closed = false;

    constructor(opts: PrerequisitePoolOptions = {}) {
        this.#launch = opts.launch ?? launchPrerequisite;
        this.#idleTimeoutMs =
            opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
        this.#onEvent = opts.onEvent;
    }

    // ---------- 事件 ----------

    #emit(event: PrerequisitePoolEvent): void {
        try {
            if (this.#onEvent) {
                this.#onEvent(event);
                return;
            }
            this.#defaultNotify(event);
        } catch (e) {
            Logger.warn(`[MCP] predecessor emit 异常:`, e);
        }
    }

    #defaultNotify(event: PrerequisitePoolEvent): void {
        broadcastMcpProcess({
            kind: event.kind,
            command: event.command,
            key: event.key,
            ...(event.pid ? { pid: event.pid } : {}),
            stats: this.getStats(),
            timestamp: Date.now(),
        });
    }

    // ---------- 公共 API ----------

    /**
     * 取一个前置进程租约。
     *
     * ✨ 本轮新增第三参 `cwd`：
     *   - 传入 → 该前置进程运行在指定目录下；
     *   - 未传入 → 沿用父进程 cwd（旧行为）。
     *
     * 语义（不传 cwd 时完全等价旧版）：
     *   - key = command（+ env，如非空）+（cwd，如非空）；
     *   - 命中则复用，未命中则 spawn；
     *   - 同 command 同 env 但不同 cwd → **视为不同进程**（各自独立）；
     *   - 不等待"就绪"。
     */
    async acquire(
        command: string,
        env?: Readonly<Record<string, string>>,
        cwd?: string,
    ): Promise<PrerequisiteLease> {
        const trimmed = command.trim();
        if (!trimmed) {
            throw new Error("[MCP] 前置命令不能为空。");
        }
        const key = makeEntryKey(trimmed, env, cwd);

        return this.#queue.add(async () => {
            if (this.#closed) throw new McpPrerequisitePoolClosedError();
            const entry = await this.#ensureEntry(key, trimmed, env, cwd);
            this.#clearIdleTimer(entry);
            entry.refCount++;

            let released = false;
            return {
                command: trimmed,
                key,
                ...(cwd ? { cwd } : {}),
                process: entry.process,
                release: () => {
                    if (released) return;
                    released = true;
                    void this.#queue
                        .add(() => this.#releaseEntry(entry))
                        .catch((e) => {
                            Logger.warn(
                                `[MCP] predecessor release 失败（${trimmed}）:`,
                                e,
                            );
                        });
                },
            } satisfies PrerequisiteLease;
        });
    }

    getStats(): McpProcessPoolStats {
        const commands: McpProcessPoolStats["commands"] = [];
        let running = 0;
        let referenced = 0;

        for (const entry of this.#entries.values()) {
            const isRunning = !entry.process.exited;
            if (isRunning) running++;
            if (entry.refCount > 0) referenced++;
            commands.push({
                command: entry.command,
                key: entry.key,
                running: isRunning,
                ...(entry.process.pid > 0 ? { pid: entry.process.pid } : {}),
                refCount: entry.refCount,
            });
        }

        return {
            totalCommands: commands.length,
            runningProcesses: running,
            referencedProcesses: referenced,
            commands,
        };
    }

    async close(): Promise<void> {
        return this.#queue.add(async () => {
            if (this.#closed) return;
            this.#closed = true;

            const entries = [...this.#entries.values()];
            this.#entries.clear();

            await pMap(
                entries,
                async (entry) => {
                    this.#clearIdleTimer(entry);
                    entry.state = "closed";
                    try {
                        await entry.process.terminate();
                    } catch (e) {
                        Logger.warn(
                            `[MCP] predecessor 终止异常（${entry.command}）:`,
                            e,
                        );
                    }
                },
                { concurrency: CLOSE_CONCURRENCY },
            );
        });
    }

    // ---------- 内部：ensure / release ----------

    async #ensureEntry(
        key: string,
        command: string,
        env?: Readonly<Record<string, string>>,
        cwd?: string,
    ): Promise<Entry> {
        const existing = this.#entries.get(key);
        if (
            existing &&
            existing.state === "ready" &&
            !existing.process.exited
        ) {
            return existing;
        }

        if (existing) {
            this.#entries.delete(key);
            this.#clearIdleTimer(existing);
            existing.state = "closed";
        }

        // ✨ 本轮：把 cwd 透传给 launch（不传则保持旧行为）
        const process = this.#launch(command, env, cwd);
        const entry: Entry = {
            key,
            command,
            ...(env ? { env } : {}),
            ...(cwd ? { cwd } : {}),
            process,
            refCount: 0,
            state: "ready",
        };

        void process.exitPromise.then(() => {
            void this.#queue
                .add(() => this.#handleProcessExit(entry))
                .catch((e) => {
                    Logger.warn(
                        `[MCP] predecessor exit 处理失败（${command}）:`,
                        e,
                    );
                });
        });

        this.#entries.set(key, entry);
        this.#emit({
            kind: "started",
            command,
            key,
            ...(process.pid > 0 ? { pid: process.pid } : {}),
        });
        return entry;
    }

    async #handleProcessExit(entry: Entry): Promise<void> {
        this.#clearIdleTimer(entry);

        const isCurrent = this.#entries.get(entry.key) === entry;
        if (isCurrent) {
            this.#entries.delete(entry.key);
        }

        if (isCurrent && entry.refCount > 0) {
            const detail = [
                `前置应用进程「${entry.command}」意外退出` +
                `（code=${entry.process.exitCode ?? "?"}, ` +
                `signal=${entry.process.exitSignal ?? "-"}）。`,
            ];
            const tail = (
                entry.process.stderrTail || entry.process.stdoutTail
            ).trim();
            if (tail) detail.push(`--- stderr/stdout 末尾 ---\n${tail}`);
            await notifyMcpWarning(entry.command, detail.join("\n"));
        }

        this.#emit({
            kind: "exited",
            command: entry.command,
            key: entry.key,
            ...(entry.process.pid > 0 ? { pid: entry.process.pid } : {}),
        });
    }

    async #releaseEntry(entry: Entry): Promise<void> {
        if (entry.refCount <= 0) return;
        entry.refCount--;
        if (entry.refCount > 0) return;

        if (this.#entries.get(entry.key) !== entry) return;

        if (entry.process.exited) {
            this.#entries.delete(entry.key);
            return;
        }

        this.#armIdleTimerIfIdle(entry);
    }

    // ---------- 内部：idle 计时器 ----------

    #clearIdleTimer(entry: Entry): void {
        if (!entry.idleTimer) return;
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
    }

    #armIdleTimerIfIdle(entry: Entry): void {
        if (this.#idleTimeoutMs <= 0) return;
        if (entry.refCount !== 0) return;
        if (entry.state !== "ready") return;
        if (entry.process.exited) return;

        this.#clearIdleTimer(entry);
        const timer = setTimeout(() => {
            void this.#queue
                .add(() => this.#maybeCloseIdle(entry))
                .catch((e) => {
                    Logger.warn(
                        `[MCP] predecessor idle 关闭失败（${entry.command}）:`,
                        e,
                    );
                });
        }, this.#idleTimeoutMs);
        timer.unref?.();
        entry.idleTimer = timer;
    }

    async #maybeCloseIdle(entry: Entry): Promise<void> {
        if (entry.state !== "ready") return;
        if (entry.refCount !== 0) return;
        if (this.#entries.get(entry.key) !== entry) return;

        if (entry.process.exited) {
            this.#entries.delete(entry.key);
            return;
        }

        Logger.debug(
            `[MCP] predecessor idle 超时（${this.#idleTimeoutMs}ms），终止: ${entry.command}`,
        );

        entry.state = "closed";
        this.#entries.delete(entry.key);
        try {
            await entry.process.terminate();
        } catch (e) {
            Logger.warn(
                `[MCP] predecessor 终止异常（${entry.command}）:`,
                e,
            );
        }
        // `exited` 广播由 `#handleProcessExit` 统一发出。
    }
}