// packages/main/src/libs/mcp/prerequisite-pool.ts
//
// 前置进程池：以「前置命令 + env 指纹」为 key 复用进程。
//
// 解决的问题：
//   - 同一前置命令被多个 MCP server 共享（例如两个本地服务共用一个
//     `npm start` 代理）——原实现会重复 spawn 多个进程；
//   - 不同 server 使用**同一命令但不同 env**（如 api key / port 不同）
//     时，必须视为**两个独立进程**；不能误共享。
//   - 前置进程与 MCP 连接一一绑定后，idle 超时 / 配置变更时无法统一回收
//     与统计；
//   - UI 拿不到"当前有几个前置进程 / 谁在占用"。
//
// 设计（与 `McpConnectionPool` 对齐）：
//   - **懒加载**：`acquire` 时才 spawn；
//   - **引用计数**：acquire 后 refCount++，release 时 refCount--；
//   - **idle 关闭**：引用归零后启动 idle 计时器（默认 5 分钟），
//     超时 `terminate()` 进程；再次 acquire 会取消计时器并复用；
//   - **状态查询**：`getStats()` 返回全量快照（命令 / PID / 运行 /
//     refCount / 聚合计数），不走 SerializedQueue（与连接池一致）；
//   - **事件**：通过 `notify.ts` 广播 `mcp-process`。
//
// 生命周期：
//   - 进程 **退出**（自然退出 / 崩溃）：从索引剔除；
//     若仍有引用 → 通过 `notifyMcpWarning` 通知用户；随后广播 `exited`；
//   - 进程 **idle 超时**：`terminate()` 后由退出回调统一广播 `exited`；
//   - `close()`：终止所有剩余进程（无论 refCount），广播最终快照；
//     应用退出前必须调用。
//
// 与 `McpConnectionPool` 的边界：
//   - 本池只管"进程"；连接池在 `#connectEntry` 中 acquire，
//     并把 lease 存到 Entry 上，`#closeEntry` 时 release。
//   - 本池不感知 MCP 协议；不感知 `McpServerConfig`。
//   - 并发：所有状态变更走 `SerializedQueue` 串行化。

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

/** 引用归零后的默认 idle 超时。 */
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const CLOSE_CONCURRENCY = 4;

// ─────────────────────────────────────────────────────────────
// 公共类型
// ─────────────────────────────────────────────────────────────

/**
 * 进程租约。
 *
 * - `acquire` 后引用计数 +1；
 * - 调用方必须在 `finally` 中 `release()`；
 * - `process` 在租约有效期内是同一对象；`exited` 可能因外部原因变为 true，
 *   调用方需通过 `process.exitPromise` / `process.exited` 自行感知；
 * - 多次 `release()` 调用是幂等的；
 * - `key` 是 `command + env` 复合指纹，用于同 command 不同 env 场景下
 *   的稳定区分；上层若只关心命令，可用 `command`。
 */
export interface PrerequisiteLease {
    readonly command: string;
    readonly key: string;
    readonly process: PrerequisiteProcess;
    release(): void;
}

export type PrerequisitePoolEventKind = "started" | "exited";

export interface PrerequisitePoolEvent {
    kind: PrerequisitePoolEventKind;
    command: string;
    /** 复合 key（`command + env 指纹`）。 */
    key: string;
    pid?: number;
}

export interface PrerequisitePoolOptions {
    /** 测试注入点，默认走真实 spawn。 */
    launch?: typeof launchPrerequisite;
    /**
     * 引用归零后的空闲超时（毫秒）。默认 5 分钟。
     * 设为 0 或负数表示不超时（不推荐；仅调试 / 特殊场景）。
     */
    idleTimeoutMs?: number;
    /**
     * 状态变化回调（覆盖默认 `notify.ts` 消费）。
     *
     * 契约与 `McpConnectionPoolOptions.onEvent` 一致：
     *   - 同步调用；回调异常不得影响池状态机；
     *   - 不保证顺序；可能在任何时点触发；
     *   - **生产环境应留空**（默认走 `notify.ts`）；
     *   - 测试场景注入以替代真实广播。
     */
    onEvent?: (event: PrerequisitePoolEvent) => void;
}

// ─────────────────────────────────────────────────────────────
// 内部结构
// ─────────────────────────────────────────────────────────────

interface Entry {
    /** 复合 key（command + env 指纹）；用于区分同 command 不同 env。 */
    key: string;
    /** 原始命令字符串；人类可读、供 UI 展示。 */
    command: string;
    /** 该命令声明的自定义 env；仅在首次 spawn 时使用。 */
    env?: Readonly<Record<string, string>>;
    process: PrerequisiteProcess;
    refCount: number;
    state: "ready" | "closed";
    /** 引用归零后启动的 idle 计时器；再次 acquire 会清除。 */
    idleTimer?: ReturnType<typeof setTimeout>;
}

/**
 * 组合出池内 key。
 *
 * - `env` 为空 / 未声明 → 直接返回 `command`（与旧版行为完全等价）；
 * - 否则 `command + "\0" + stableStringify(env)`。
 *   `\0` 是任务分隔符，正常命令行中不可能出现；用来防止
 *   "command 末尾 + env 内容" 边界歧义（例如 command="a" + env 空 vs
 *   command="" + env={a: ...} 的歧义）。
 */
function makeEntryKey(
    command: string,
    env?: Readonly<Record<string, string>>,
): string {
    if (!env || Object.keys(env).length === 0) return command;
    return `${command}\u0000${stableStringify(env)}`;
}

// ─────────────────────────────────────────────────────────────
// Pool
// ─────────────────────────────────────────────────────────────

/**
 * 以「命令 + env 指纹」为 key 的前置进程池。
 *
 * 并发：所有状态变更（acquire / release / ensure / close）经
 * `SerializedQueue` 串行化，避免同一命令被并发 spawn 两次；
 * `getStats` 是只读快照，不排队（与 `McpConnectionPool.getStats` 一致）。
 */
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

    /** 默认事件消费：通过 `notify.ts` 广播 `mcp-process`。 */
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
     * 取一个前置进程的租约。
     *
     * - 若同一 `command + env` 已有运行中的进程 → 复用，refCount++；
     * - 否则 → spawn 新进程，启动成功后 refCount = 1；
     * - 同 `command` 但 `env` 不同 → **视为不同进程**（各自独立）；
     * - **不等待进程"就绪"**：就绪由连接层在 `connectMcpServer` 中判定；
     *   如果进程在连接层判定前退出，连接层会自行检测并报错；
     * - 调用方必须在 `finally` 中 `release()`。
     */
    async acquire(
        command: string,
        env?: Readonly<Record<string, string>>,
    ): Promise<PrerequisiteLease> {
        const trimmed = command.trim();
        if (!trimmed) {
            throw new Error("[MCP] 前置命令不能为空。");
        }
        const key = makeEntryKey(trimmed, env);

        return this.#queue.add(async () => {
            if (this.#closed) throw new McpPrerequisitePoolClosedError();
            const entry = await this.#ensureEntry(key, trimmed, env);
            // 即将被引用，取消 idle 计时。
            this.#clearIdleTimer(entry);
            entry.refCount++;

            let released = false;
            return {
                command: trimmed,
                key,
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

    /**
     * 当前池的运行时快照（供 renderer 主动拉取初始基线）。
     *
     * 不走 SerializedQueue：状态只读，允许瞬时不一致
     * （"正 spawn 中"的条目最多晚一拍进入快照，下一次广播即可纠正）。
     *
     * 每个条目都带 `key`（`command + env 指纹`）—— 同 command 不同 env 的
     * 场景下客户端用 `key` 才能唯一定位；纯展示用 `command` 即可。
     */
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

    /**
     * 关闭池：终止所有剩余进程（无论 refCount）。
     *
     * 应用退出前必须调用；之后再 `acquire` 会抛
     * `McpPrerequisitePoolClosedError`。
     */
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
            // 进程已退出 / 已被替换：让旧的租约自然终止，不再复用。
            this.#entries.delete(key);
            this.#clearIdleTimer(existing);
            existing.state = "closed";
        }

        const process = this.#launch(command, env);
        const entry: Entry = {
            key,
            command,
            ...(env ? { env } : {}),
            process,
            refCount: 0,
            state: "ready",
        };

        // 监听进程退出：统一在队列中处理（避免在 getter 上做副作用）。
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

        // 若仍有引用：用户正在使用这个进程，必须明确告知"已坏"。
        // 这里用 `notifyMcpWarning` 走与连接池一致的 toast / 日志通道。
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

        // 已被替换 / 已从索引移除：无需再管。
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
        // 让计时器不阻塞进程退出。
        timer.unref?.();
        entry.idleTimer = timer;
    }

    async #maybeCloseIdle(entry: Entry): Promise<void> {
        // 期间可能被 acquire / 替换 / 已关闭，重新校验。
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