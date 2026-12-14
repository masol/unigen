// packages/main/src/libs/mcp/connection.ts
import { SerializedQueue } from "$libs/utils/async-queue.js";
import type {
    McpServiceInfo,
    McpServiceStats,
} from "$types/shared/mcp.js";
import type { Tool } from "ai";
import Logger from "electron-log/main.js";
import { randomUUID } from "node:crypto";
import pMap from "p-map";
import {
    closeMcpClient,
    connectMcpServer,
    resolveMcpToolDescription,
    type McpClient,
} from "./client.js";
import {
    McpLeaseReleasedError,
    McpRouteClosedError,
    McpServerDisabledError,
    McpServerNotConfiguredError,
    McpToolNotExecutableError,
    McpToolNotFoundError,
} from "./errors.js";
import { broadcastMcpService, notifyMcpWarning } from "./notify.js";
import {
    PrerequisitePool,
    type PrerequisiteLease,
} from "./prerequisite-pool.js";
import { stableStringify } from "./stable.js";
import type {
    McpConnectionLease,
    McpServerConfig,
    McpServerToolSnapshot,
    McpToolCallOptions,
    McpToolDescriptor,
    SetServersResult,
} from "./type.js";
import { wrapMcpTool } from "./wrap.js";

const CLOSE_CONCURRENCY = 4;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/** 同一 (serverId, message) 的 warning 在这一时间窗内不重复 emit（毫秒）。 */
const WARNING_DEDUPE_WINDOW_MS = 60_000;

interface ConfigRecord {
    cfg: McpServerConfig;
    key: string;
}

interface Entry {
    serverId: string;
    cfgKey: string;
    generation: number;
    client: McpClient;
    tools: Record<string, Tool>;
    descriptors: McpToolDescriptor[];
    refCount: number;
    state: "ready" | "draining" | "closed";
    closePromise?: Promise<void>;
    /** 引用归零后启动的 idle 计时器；再次 acquire 会清除。 */
    idleTimer?: ReturnType<typeof setTimeout>;
    /** 池化路径下由 `PrerequisitePool.acquire` 取得的前置进程租约。 */
    prerequisiteLease?: PrerequisiteLease;
}

/**
 * 连接池对外事件。
 *
 * 默认消费路径（两者都在 `notify.ts` 中实现）：
 *   - `warning` → `notifyMcpWarning`（同步触发 toast + 日志）；
 *   - 其它      → `broadcastMcpService`（`mcp-service` 全量快照）。
 *
 * 如需在测试或旁路场景中拦截，可注入 `onEvent` 覆盖默认行为。
 */
export type McpConnectionPoolEventKind =
    | "connected"
    | "disconnected"
    | "config-changed"
    | "warning";

export interface McpConnectionPoolEvent {
    kind: McpConnectionPoolEventKind;
    /** 与本次动作相关的 serverId（warning 必有）。 */
    serverId?: string;
    /** 仅 kind === "warning"：面向用户的、无堆栈的人话消息。 */
    message?: string;
}

export interface McpConnectionPoolOptions {
    /** 测试注入点，默认走真实连接。 */
    connect?: typeof connectMcpServer;
    /** 测试注入点，默认走真实关闭。 */
    close?: typeof closeMcpClient;
    /**
     * 引用归零后的空闲超时（毫秒）。超时后自动关闭连接，
     * 下次真实调用会重新连接（懒加载）。默认 5 分钟。
     * 设为 0 或负数表示不超时（不推荐）。
     */
    idleTimeoutMs?: number;
    /**
     * 前置进程池。默认 `new PrerequisitePool()`（连接池自持、自关闭）。
     * **推荐**：由 `McpRoute` 注入共享实例（便于路由暴露
     * `getProcessStats()` 与统一 `close()`）。
     */
    prerequisitePool?: PrerequisitePool;
    /**
     * 状态变化回调，覆盖默认 `notify.ts` 的消费逻辑。
     *
     * 契约：
     *   - 由 pool 在状态变更点**同步**调用；回调本身的异步/异常不得
     *     影响 pool 的状态机，调用方须自行 catch / fire-and-forget；
     *   - 不保证按调用顺序串行（pool 内部的 SerializedQueue 会串行
     *     状态变更，但 onEvent 立即返回，不与状态变更同频）；
     *   - 可能在最早期（init）或最末期（close）触发，订阅方须容忍；
     *   - **生产环境应留空**（默认走 `notify.ts`；测试场景注入假事件
     *     接收器以避免真实广播 / toast）。
     */
    onEvent?: (event: McpConnectionPoolEvent) => void;
}

/**
 * MCP 连接池：以 serverId 为键管理配置与连接。
 *
 * 懒加载 + idle 超时：
 *   - init / setServers 只管理配置，不连接；
 *   - discoverTools / acquire / callTool 触发惰性连接；
 *   - 连接被引用期间（refCount > 0）不关闭；
 *   - 引用归零后启动 idle 计时器，超时关闭；再次 acquire 取消计时器并复用。
 *
 * 前置进程：
 *   - 在 `#connectEntry` 中按 `transport.prerequisiteCommand`
 *     + `transport.env` 向 `PrerequisitePool` acquire，并把租约挂在
 *     Entry 上；
 *   - `#closeEntry` 中先关 MCP 客户端、再释放租约；
 *   - 池的 idle 关闭与连接池的 idle 关闭各自独立：
 *     连接池 idle → 释放前置租约 → 进程池 idle 后再 close 进程；
 *     多个 server 共享同一前置命令时，refCount 保证不会被过早关闭。
 *
 * 状态机：
 *   ready    ── retire ──▶ draining ── refCount==0 ──▶ closed
 *   ready    ── retire ──▶ closed    （refCount==0 时立即关闭）
 *   ready    ── idle 超时 ─▶ closed  （refCount==0 时由计时器触发）
 *
 * 并发：
 *   - 所有状态变更经过 SerializedQueue 串行化；
 *   - close() 中多个独立 entry 用 p-map 并发关闭。
 */
export class McpConnectionPool {
    readonly #queue = new SerializedQueue();
    readonly #configs = new Map<string, ConfigRecord>();
    readonly #entries = new Map<string, Entry>();
    readonly #connect: typeof connectMcpServer;
    readonly #close: typeof closeMcpClient;
    readonly #idleTimeoutMs: number;
    readonly #onEvent?: (event: McpConnectionPoolEvent) => void;
    readonly #prerequisitePool: PrerequisitePool;
    readonly #ownsPrerequisitePool: boolean;
    /** 相同 (serverId, message) 的 warning 去重。 */
    readonly #warningAt = new Map<string, number>();
    #closed = false;
    #generation = 0;

    constructor(opts: McpConnectionPoolOptions = {}) {
        this.#connect = opts.connect ?? connectMcpServer;
        this.#close = opts.close ?? closeMcpClient;
        this.#idleTimeoutMs =
            opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
        this.#onEvent = opts.onEvent;
        this.#ownsPrerequisitePool = !opts.prerequisitePool;
        this.#prerequisitePool =
            opts.prerequisitePool ?? new PrerequisitePool();
    }

    // ---------- 事件 ----------

    /** 默认消费路径：`onEvent` 有值走覆盖，否则走 `notify.ts`。 */
    #emit(event: McpConnectionPoolEvent): void {
        try {
            if (this.#onEvent) {
                this.#onEvent(event);
                return;
            }
            this.#defaultNotify(event);
        } catch (e) {
            Logger.warn(`[MCP] emit 异常:`, e);
        }
    }

    #defaultNotify(event: McpConnectionPoolEvent): void {
        if (event.kind === "warning") {
            void notifyMcpWarning(
                event.serverId ?? "?",
                event.message,
            );
            return;
        }
        const kind =
            event.kind === "connected"
                ? "connected"
                : event.kind === "disconnected"
                    ? "disconnected"
                    : "config-changed";
        broadcastMcpService({
            kind,
            ...(event.serverId ? { serverId: event.serverId } : {}),
            stats: this.getStats(),
            timestamp: Date.now(),
        });
    }

    /**
     * 触发一次 warning（会自动去重）。
     *
     * 去重策略：同一 (serverId, message 前 120 字符) 在
     * WARNING_DEDUPE_WINDOW_MS 内只 emit 一次 —— 目的：
     * idle 超时后的反复重连、多次 tool 调用同时打同一 server、
     * 崩溃重启时的雪崩式 toast。
     */
    #emitWarning(serverId: string, message: string): void {
        const key = `${serverId}:${message.slice(0, 120)}`;
        const now = Date.now();
        const last = this.#warningAt.get(key);
        if (last && now - last < WARNING_DEDUPE_WINDOW_MS) return;
        this.#warningAt.set(key, now);
        this.#emit({ kind: "warning", serverId, message });
    }

    // ---------- 配置对齐（不连接） ----------

    async init(servers: McpServerConfig[] = []): Promise<SetServersResult> {
        return this.#queue.add(async () => {
            this.#closed = false;
            const result = await this.#setServersNow(servers);
            this.#emit({ kind: "config-changed" });
            return result;
        });
    }

    async setServers(servers: McpServerConfig[]): Promise<SetServersResult> {
        return this.#queue.add(async () => {
            if (this.#closed) throw new McpRouteClosedError();
            const result = await this.#setServersNow(servers);
            this.#emit({ kind: "config-changed" });
            return result;
        });
    }

    async #setServersNow(
        servers: McpServerConfig[],
    ): Promise<SetServersResult> {
        if (this.#closed) throw new McpRouteClosedError();

        const byId = new Map(servers.map((s) => [s.id, s]));
        const desired = new Set(byId.keys());

        const removed: string[] = [];
        for (const id of [...this.#configs.keys()]) {
            if (!desired.has(id)) {
                await this.#removeNow(id);
                removed.push(id);
            }
        }

        const changed: string[] = [];
        const unchanged: string[] = [];
        for (const cfg of byId.values()) {
            const configChanged = await this.#upsertNow(cfg);
            if (cfg.enabled === false) {
                if (configChanged) removed.push(cfg.id);
                else unchanged.push(cfg.id);
            } else if (configChanged) {
                changed.push(cfg.id);
            } else {
                unchanged.push(cfg.id);
            }
        }
        return { changed, removed, unchanged };
    }

    async upsertServer(cfg: McpServerConfig): Promise<{ changed: boolean }> {
        return this.#queue.add(async () => {
            if (this.#closed) throw new McpRouteClosedError();
            const changed = await this.#upsertNow(cfg);
            if (changed) this.#emit({ kind: "config-changed" });
            return { changed };
        });
    }

    async removeServer(serverId: string): Promise<void> {
        return this.#queue.add(async () => {
            if (this.#closed) throw new McpRouteClosedError();
            await this.#removeNow(serverId);
            this.#emit({ kind: "config-changed" });
        });
    }

    async #upsertNow(cfg: McpServerConfig): Promise<boolean> {
        const key = stableStringify(cfg);
        const prevCfg = this.#configs.get(cfg.id);
        const prevEntry = this.#entries.get(cfg.id);
        const unchanged = prevCfg?.key === key;

        if (unchanged) {
            if (cfg.enabled === false && prevEntry) {
                await this.#retireEntry(prevEntry);
            }
            return false;
        }

        if (prevEntry) await this.#retireEntry(prevEntry);
        this.#configs.set(cfg.id, { cfg, key });
        return true;
    }

    async #removeNow(serverId: string): Promise<void> {
        const entry = this.#entries.get(serverId);
        if (entry) await this.#retireEntry(entry);
        this.#configs.delete(serverId);
    }

    // ---------- 惰性连接 ----------

    async discoverTools(serverId: string): Promise<McpToolDescriptor[]> {
        return this.#queue.add(async () => {
            if (this.#closed) throw new McpRouteClosedError();
            const entry = await this.#ensureEntry(serverId);
            // discover 不持有引用，若本次新建则立即进入 idle 计时，
            // 若已有连接且 refCount 为 0 则刷新计时器。
            this.#armIdleTimerIfIdle(entry);
            return entry.descriptors;
        });
    }

    async #connectEntry(
        cfg: McpServerConfig,
        key: string,
    ): Promise<Entry> {
        // 前置进程：仅 http/sse 且声明 prerequisiteCommand 时启用。
        // 由 `PrerequisitePool` 池化；本层只持有租约，不负责 spawn / terminate。
        const prereqCmd = extractPrerequisiteCommand(cfg);
        const prereqEnv = extractPrerequisiteEnv(cfg);
        let prerequisiteLease: PrerequisiteLease | undefined;

        try {
            if (prereqCmd) {
                prerequisiteLease =
                    await this.#prerequisitePool.acquire(
                        prereqCmd,
                        prereqEnv,
                    );
            }

            const { client, tools } = await this.#connect(
                cfg,
                prerequisiteLease?.process,
            );
            const descriptors: McpToolDescriptor[] = Object.entries(tools).map(
                ([name, raw]) => ({
                    serverId: cfg.id,
                    name,
                    description: resolveMcpToolDescription(raw),
                    configFingerprint: key,
                    tool: wrapMcpTool({
                        serverId: cfg.id,
                        name,
                        raw,
                        call: this.callTool.bind(this),
                    }),
                }),
            );
            return {
                serverId: cfg.id,
                cfgKey: key,
                generation: ++this.#generation,
                client,
                tools,
                descriptors,
                refCount: 0,
                state: "ready",
                prerequisiteLease,
            };
        } catch (e) {
            prerequisiteLease?.release();
            const name = cfg.name?.trim() || cfg.id;
            const detail =
                e instanceof Error ? e.message : String(e ?? "未知错误");
            this.#emitWarning(
                cfg.id,
                `MCP 服务「${name}」连接失败：${detail}。该服务的工具将暂时不可用。`,
            );
            throw e;
        }
    }

    async #ensureEntry(serverId: string): Promise<Entry> {
        const cfg = this.#configs.get(serverId);
        if (!cfg) throw new McpServerNotConfiguredError(serverId);
        if (cfg.cfg.enabled === false) {
            throw new McpServerDisabledError(serverId);
        }
        const existing = this.#entries.get(serverId);
        if (
            existing &&
            existing.cfgKey === cfg.key &&
            existing.state === "ready"
        ) {
            return existing;
        }
        if (existing) await this.#retireEntry(existing);

        const entry = await this.#connectEntry(cfg.cfg, cfg.key);
        this.#entries.set(serverId, entry);
        Logger.debug(`[MCP] [${serverId}] 已连接（懒加载）。`);
        this.#emit({ kind: "connected", serverId });
        return entry;
    }

    // ---------- idle 计时器 ----------

    #clearIdleTimer(entry: Entry): void {
        if (!entry.idleTimer) return;
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
    }

    #armIdleTimerIfIdle(entry: Entry): void {
        if (this.#idleTimeoutMs <= 0) return;
        if (entry.refCount !== 0) return;
        if (entry.state !== "ready") return;

        this.#clearIdleTimer(entry);
        const timer = setTimeout(() => {
            void this.#queue
                .add(() => this.#maybeCloseIdle(entry))
                .catch((e) => {
                    Logger.warn(
                        `[MCP] [${entry.serverId}] idle 关闭失败:`,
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
        if (this.#entries.get(entry.serverId) !== entry) return;

        Logger.debug(
            `[MCP] [${entry.serverId}] idle 超时（${this.#idleTimeoutMs}ms），关闭连接。`,
        );
        await this.#retireEntry(entry);
    }

    // ---------- 租约 ----------

    async acquire(serverId: string): Promise<McpConnectionLease> {
        return this.#queue.add(async () => {
            if (this.#closed) throw new McpRouteClosedError();
            const entry = await this.#ensureEntry(serverId);
            // 即将被引用，取消 idle 计时。
            this.#clearIdleTimer(entry);
            entry.refCount++;

            let released = false;
            return {
                serverId,
                generation: entry.generation,
                tools: entry.tools,
                callTool: async (
                    toolName: string,
                    args: unknown,
                    options?: McpToolCallOptions,
                ) => {
                    if (released) throw new McpLeaseReleasedError(serverId);
                    return this.#invoke(entry, toolName, args, options);
                },
                release: () => {
                    if (released) return;
                    released = true;
                    void this.#queue
                        .add(() => this.#releaseEntry(entry))
                        .catch((e) => {
                            Logger.warn(
                                `[MCP] [${serverId}] release 失败:`,
                                e,
                            );
                        });
                },
            } satisfies McpConnectionLease;
        });
    }

    async #releaseEntry(entry: Entry): Promise<void> {
        if (entry.refCount <= 0) return;
        entry.refCount--;
        if (entry.refCount !== 0) return;

        if (entry.state === "draining") {
            // 配置已变更：引用归零立即关闭。
            await this.#closeEntry(entry);
        } else if (entry.state === "ready") {
            // 配置仍有效：进入 idle 计时，超时再关闭。
            this.#armIdleTimerIfIdle(entry);
        }
    }

    async #retireEntry(entry: Entry): Promise<void> {
        if (entry.state === "closed") return;
        if (entry.state === "ready") entry.state = "draining";
        if (this.#entries.get(entry.serverId) === entry) {
            this.#entries.delete(entry.serverId);
        }
        if (entry.refCount === 0) {
            await this.#closeEntry(entry);
        }
    }

    async #closeEntry(entry: Entry): Promise<void> {
        this.#clearIdleTimer(entry);
        if (entry.state === "closed") {
            await entry.closePromise;
            return;
        }
        entry.state = "closed";
        entry.closePromise = (async () => {
            try {
                await this.#close(entry.serverId, entry.client);
            } finally {
                // 先关 MCP 客户端再释放前置租约，避免"进程没了但客户端还在等"。
                entry.prerequisiteLease?.release();
            }
        })();
        await entry.closePromise;
        this.#emit({ kind: "disconnected", serverId: entry.serverId });
    }

    // ---------- 调用 ----------

    async callTool(
        serverId: string,
        toolName: string,
        args: unknown,
        options?: McpToolCallOptions,
    ): Promise<unknown> {
        const lease = await this.acquire(serverId);
        try {
            return await lease.callTool(toolName, args, options);
        } finally {
            lease.release();
        }
    }

    async #invoke(
        entry: Entry,
        toolName: string,
        args: unknown,
        options?: McpToolCallOptions,
    ): Promise<unknown> {
        const raw = entry.tools[toolName];
        if (!raw) throw new McpToolNotFoundError(entry.serverId, toolName);

        const execute = raw.execute;
        if (typeof execute !== "function") {
            throw new McpToolNotExecutableError(entry.serverId, toolName);
        }

        const execOptions = {
            toolCallId:
                options?.toolCallId ??
                `mcp:${entry.serverId}:${toolName}:${randomUUID()}`,
            messages: options?.messages ?? [],
            abortSignal: options?.abortSignal,
        };

        return await (
            execute as (
                input: unknown,
                options: typeof execOptions,
            ) => Promise<unknown>
        )(args, execOptions);
    }

    // ---------- 查询 ----------

    async listServerTools(): Promise<McpServerToolSnapshot[]> {
        return this.#queue.add(async () => {
            return [...this.#configs.keys()].map((serverId) => {
                const entry = this.#entries.get(serverId);
                return {
                    serverId,
                    connected: entry?.state === "ready",
                    tools: entry?.descriptors ?? [],
                };
            });
        });
    }

    /**
     * 返回当前运行时统计快照（进程数 / 连接数 / 每个 server 详情）。
     *
     * 不走 SerializedQueue —— 状态是只读的，且我们希望在 pending
     * 长连接发生时也尽快返回。允许瞬时不一致（正连接中的 entry
     * 会短暂显示 connected=false，下一秒 connected 事件后即可纠正）。
     *
     * **前置进程统计**：
     *   - `localProcessCount` 仍是「占用本机进程的**已连接** server 数」
     *     （向后兼容）；
     *   - 精确的「进程数 / PID / 引用计数」由 `PrerequisitePool.getStats()`
     *     提供，路由通过 `getProcessStats()` 暴露。
     */
    getStats(): McpServiceStats {
        const servers: McpServiceInfo[] = [];
        let enabledServers = 0;
        let connectedServers = 0;
        let localProcessCount = 0;

        for (const [id, rec] of this.#configs) {
            const cfg = rec.cfg;
            const enabled = cfg.enabled !== false;
            if (enabled) enabledServers++;

            const entry = this.#entries.get(id);
            const connected = entry?.state === "ready";
            if (connected) connectedServers++;

            const transportType = cfg.transport.type;
            const usesLocalProcess =
                transportType === "stdio" ||
                !!cfg.transport.prerequisiteCommand?.trim();
            if (connected && usesLocalProcess) localProcessCount++;

            servers.push({
                serverId: id,
                ...(cfg.name ? { name: cfg.name } : {}),
                transport: transportType,
                enabled,
                connected,
                usesLocalProcess,
            });
        }

        return {
            totalServers: this.#configs.size,
            enabledServers,
            connectedServers,
            localProcessCount,
            servers,
        };
    }

    // ---------- 生命周期 ----------

    async close(): Promise<void> {
        return this.#queue.add(async () => {
            if (this.#closed) return;
            this.#closed = true;

            const entries = [...this.#entries.values()];
            this.#entries.clear();
            this.#configs.clear();

            // #closeEntry 内会清理 idleTimer 并释放 prerequisiteLease；
            // #retireEntry 也走 #closeEntry。
            await pMap(entries, (entry) => this.#retireEntry(entry), {
                concurrency: CLOSE_CONCURRENCY,
            });

            // 自持的前置进程池由本池负责关闭；外部注入的由调用方负责。
            if (this.#ownsPrerequisitePool) {
                await this.#prerequisitePool.close();
            }
        });
    }
}

// ─────────────────────────────────────────────────────────────
// 内部工具
// ─────────────────────────────────────────────────────────────

/**
 * 从 server 配置中提取前置命令（仅 http/sse 运输支持）。
 *
 * 单独抽出，便于测试与两侧（connectEntry / prerequisites）使用一致。
 */
function extractPrerequisiteCommand(
    cfg: McpServerConfig,
): string | undefined {
    const t = cfg.transport;
    if (t.type !== "http" && t.type !== "sse") return undefined;
    const cmd = t.prerequisiteCommand?.trim();
    return cmd && cmd.length > 0 ? cmd : undefined;
}

/**
 * 从 server 配置中提取前置进程使用的 env（仅 http/sse 运输支持）。
 *
 * 与 `extractPrerequisiteCommand` 一一对应：
 *   - http/sse 的 `transport.env` **只**给前置进程消费；
 *   - stdio 的 `transport.env` 由 `StdioMCPTransport` 直接消费，本函数
 *     不参与（避免双重语义）。
 *
 * `env` 为空 / 未声明 → 返回 undefined（与"未声明"等价，让 Pool 走老
 * 单 command key 分支）。
 */
function extractPrerequisiteEnv(
    cfg: McpServerConfig,
): Record<string, string> | undefined {
    const t = cfg.transport;
    if (t.type !== "http" && t.type !== "sse") return undefined;
    const env = t.env;
    if (!env) return undefined;
    if (Object.keys(env).length === 0) return undefined;
    return env;
}