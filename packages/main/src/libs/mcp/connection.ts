// packages/main/src/libs/mcp/connection.ts
//
// MCP 连接池：以 serverId 为键管理配置与连接。
//
// 懒加载 + idle 超时、前置进程池化、warning 去重 —— 语义与旧实现一致。
//
// ── 本次改动（诉求 3 连接层落地） ─────────────────────────────
//
//   原实现：`#connectEntry` 失败 → `notifyMcpWarning` → `throw`。
//          用户无从得知"包丢了 / 入口不存在"，只能自己猜。
//
//   新实现：
//     1. **分类错误**：`classifyConnectError` 把错误分成三类：
//        - "entry-missing"：入口文件不存在 / ENOENT / not found /
//          cannot execute / no such file —— **可自愈**；
//        - "runtime-missing"：node / npm / uv 找不到 —— **可自愈**；
//        - "other"：网络超时 / 握手失败 / 4xx —— **不可自愈**。
//     2. **自愈触发条件**（**仅本地 stdio 或带 prerequisiteCommand**）：
//        - 错误类别为 "entry-missing" 或 "runtime-missing"；
//        - `autoHealOnConnectFailure === true`（**默认关闭**）；
//        - 同一 serverId 无正在进行的自愈（`#autoHealInflight` 去重）；
//        - 未关闭。
//     3. **自愈动作**：fire-and-forget `appLife.mcpRoute.ensureServer(serverId)`。
//        成功后，用户**下一次**调用 tool 时会走 `#ensureEntry`，能连上。
//        本次调用**仍然**失败，抛原始错误（不阻塞用户）。
//
//   为什么"默认关闭"：
//     - 生产环境，连接失败 99% 是网络 / 用户临时关服务 / 用户配置错误；
//       静默 reinstall 会产生大量后台 IO、日志噪音、甚至覆盖用户当前
//       正在编辑的包；
//     - 更安全的路径是：用户主动 `ensureTool` 时由 `ensure.ts` 做自愈
//       （那条路径**已经实现**且是**用户明确意图**触发的）；
//     - 若产品需要"连接失败即自愈"，在 `McpRoute` 构造时注入
//       `{ autoHealOnConnectFailure: true }` 即可。
//
//   为什么错误分类放这里而非 `ensure.ts`：
//     - 只有连接池**知道**错误原因（抛什么异常 / 怎么失败）；
//     - `ensure.ts` 只看"配置是否存在"，它不知道运行时到底碰到了什么；
//     - 分类后用 `#emitWarning` 把人类可读提示给到用户，比自动动作更
//       安全、更符合"用户可感知"的容错原则。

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
/** 同一 (serverId, message) 的 warning 在这一时间窗内不重复 emit。 */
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
    idleTimer?: ReturnType<typeof setTimeout>;
    prerequisiteLease?: PrerequisiteLease;
}

export type McpConnectionPoolEventKind =
    | "connected"
    | "disconnected"
    | "config-changed"
    | "warning";

export interface McpConnectionPoolEvent {
    kind: McpConnectionPoolEventKind;
    serverId?: string;
    message?: string;
}

export interface McpConnectionPoolOptions {
    connect?: typeof connectMcpServer;
    close?: typeof closeMcpClient;
    idleTimeoutMs?: number;
    prerequisitePool?: PrerequisitePool;
    onEvent?: (event: McpConnectionPoolEvent) => void;

    /**
     * 连接失败时是否尝试一次自愈（`mcpRoute.ensureServer`）。
     *
     * 语义：
     *   - 仅对**本地 stdio** server 或**带 prerequisiteCommand** 的
     *     server 生效（远端纯网络 server 失败无意义重装本地包）；
     *   - 只在错误分类为 "entry-missing" / "runtime-missing" 时触发；
     *   - **异步** fire-and-forget，不阻塞本次调用，本次仍抛原始错误；
     *   - 同一 serverId 同时最多一次自愈尝试（`#autoHealInflight` 去重）；
     *   - 自愈成功后，用户**下次**调用时能连上；本次调用依旧失败。
     *
     * 默认 `false` —— 生产默认应与旧行为一致（不悄悄重装）。
     * 若启用，建议在 `McpRoute` 构造时注入，而非全局打开。
     */
    autoHealOnConnectFailure?: boolean;
}

/**
 * 连接错误的分类结果。
 *
 * - "entry-missing"  ：入口文件不存在（如用户手删了 npm bin / uv bin）；
 * - "runtime-missing"：node / npm / uv 等运行时找不到；
 * - "other"          ：远程网络 / 握手 / 用户配置错误 —— 不建议自愈。
 */
type ConnectErrorKind = "entry-missing" | "runtime-missing" | "other";

// ── 错误分类 ─────────────────────────────────────────────────

/**
 * 常见的"入口丢失"错误特征（大小写不敏感）。
 *
 * 选词理由：
 *   - 均为 Node.js `child_process.spawn` / `StdioMCPTransport` 抛的
 *     **典型**错误字符串；不误伤"超时" / "connection refused" 这类
 *     远程错误；
 *   - `cannot find the file` 是 Windows 上 `spawn(cmd, ...)` 的典型提示；
 *   - `command not found` 是 POSIX shell 场景下的典型提示（如
 *     `prerequisiteCommand` 内部的 `npx` 消失）；
 *   - `no such file or directory` 是 POSIX spawn ENOENT 的提示。
 */
const ENTRY_MISSING_PATTERNS: readonly RegExp[] = [
    /\bENOENT\b/,
    /\bnot found\b/i,
    /\bcannot find the file\b/i,
    /\bno such file or directory\b/i,
    /\bcannot execute\b/i,
    /\bnot executable\b/i,
    /permission denied/i,
];

/**
 * "运行时丢失"特征：与 entry-missing 有重叠，靠额外关键词优先判定。
 *
 * 之所以单列，是因为 runtime-missing 的**根因**通常不是"某个文件丢了"，
 * 而是"用户禁用了 python / nodejs 引擎"。二者自愈语义相同（都走
 * `ensureServer`），但给用户看的提示文案应该不同。
 */
const RUNTIME_MISSING_PATTERNS: readonly RegExp[] = [
    /\buv:?\s*command not found\b/i,
    /\bnpm:?\s*command not found\b/i,
    /\bnode:?\s*command not found\b/i,
    /\bnodejs 运行时缺少 npm\b/i,
    /\b运行时就绪但缺少可执行文件\b/i,
];

function classifyConnectError(err: unknown): ConnectErrorKind {
    const text = err instanceof Error ? err.message : String(err ?? "");
    if (!text) return "other";

    for (const re of RUNTIME_MISSING_PATTERNS) {
        if (re.test(text)) return "runtime-missing";
    }
    for (const re of ENTRY_MISSING_PATTERNS) {
        if (re.test(text)) return "entry-missing";
    }
    return "other";
}

// /**
//  * 该错误分类是否值得自愈（触发 `ensureServer`）。
//  */
function isHealableKind(kind: ConnectErrorKind): boolean {
    return kind === "entry-missing" || kind === "runtime-missing";
}

/**
 * 该 server 配置是否**本地**（自愈才有意义）。
 *
 * - stdio：依赖本地进程，可自愈；
 * - http/sse + prerequisiteCommand：依赖本地前置进程，可自愈；
 * - http/sse 无前置：纯网络，自愈无意义。
 */
function isLocalServer(cfg: McpServerConfig): boolean {
    const t = cfg.transport;
    if (t.type === "stdio") return true;
    return !!t.prerequisiteCommand?.trim();
}

// ── Pool 主体 ────────────────────────────────────────────────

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
    readonly #autoHealOnConnectFailure: boolean;
    /** 进行中的自愈 serverId 集合；防止同一 server 并发多次 ensureServer。 */
    readonly #autoHealInflight = new Set<string>();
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
        this.#autoHealOnConnectFailure = opts.autoHealOnConnectFailure === true;
    }

    // ---------- 事件 ----------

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
            this.#armIdleTimerIfIdle(entry);
            return entry.descriptors;
        });
    }

    async #connectEntry(
        cfg: McpServerConfig,
        key: string,
    ): Promise<Entry> {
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

            // ── 错误分类 + 提示 + 可选自愈 ──
            const kind = classifyConnectError(e);
            const name = cfg.name?.trim() || cfg.id;
            const detail =
                e instanceof Error ? e.message : String(e ?? "未知错误");

            type Hint = { message: string; canHeal: boolean };
            const hint: Hint = (() => {
                if (!isLocalServer(cfg)) {
                    return {
                        message:
                            `MCP 服务「${name}」连接失败：${detail}。` +
                            `该服务的工具将暂时不可用。`,
                        canHeal: false,
                    };
                }
                if (kind === "entry-missing") {
                    return {
                        message:
                            `MCP 服务「${name}」连接失败：入口文件不存在。` +
                            `可能原因：包被手动删除 / 换了机器 / 目录被清理。` +
                            `请下次使用该工具（或重启应用）时自动重装，` +
                            `或在「软件」页面手动重新安装。` +
                            `（原始错误：${detail}）`,
                        canHeal: true,
                    };
                }
                if (kind === "runtime-missing") {
                    return {
                        message:
                            `MCP 服务「${name}」连接失败：运行时缺失（node / npm / uv）。` +
                            `请在「代码运行时」中启用对应运行时后重试。` +
                            `（原始错误：${detail}）`,
                        canHeal: true,
                    };
                }
                return {
                    message:
                        `MCP 服务「${name}」连接失败：${detail}。` +
                        `该服务的工具将暂时不可用。`,
                    canHeal: false,
                };
            })();

            this.#emitWarning(cfg.id, hint.message);

            // 可选自愈（默认关闭）。
            if (
                this.#autoHealOnConnectFailure &&
                hint.canHeal
            ) {
                void this.#maybeTriggerEnsureServer(cfg.id);
            }

            throw e;
        }
    }

    /**
     * 触发一次 `ensureServer(serverId)`（**异步**、fire-and-forget）。
     *
     * 语义：
     *   - 同一 serverId 同时只允许一次（`#autoHealInflight`）；
     *   - 失败只 warn，不抛；
     *   - 成功后**不**主动重连本次调用 —— 让用户下次调用触发懒加载，
     *     保证幂等且不会在失败现场反复打转。
     */
    async #maybeTriggerEnsureServer(serverId: string): Promise<void> {
        if (this.#closed) return;
        if (this.#autoHealInflight.has(serverId)) return;
        this.#autoHealInflight.add(serverId);

        try {
            // 动态 import：连接池不静态依赖 ensure.ts（保持层间单向）。
            const { ensureMcpServer } = await import("./ensure.js");
            await ensureMcpServer(serverId, { reason: "auto-heal" });
            Logger.info(
                `[MCP] [${serverId}] 自愈完成；下次调用将使用新安装的依赖。`,
            );
        } catch (e) {
            Logger.warn(
                `[MCP] [${serverId}] 自愈失败（忽略）: ${e instanceof Error ? e.message : String(e)
                }`,
            );
        } finally {
            this.#autoHealInflight.delete(serverId);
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
        timer.unref?.();
        entry.idleTimer = timer;
    }

    async #maybeCloseIdle(entry: Entry): Promise<void> {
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
            await this.#closeEntry(entry);
        } else if (entry.state === "ready") {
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

        try {
            return await (
                execute as (
                    input: unknown,
                    options: typeof execOptions,
                ) => Promise<unknown>
            )(args, execOptions);
        } catch (e) {
            // ── 工具调用失败后的自愈（不阻塞本次调用） ────────────────
            //
            // 与 `#connectEntry` 里的自愈互补：
            //   - `#connectEntry` 覆盖 "连接从未建立" 的场景（首次 / 重建）；
            //   - `#invoke`       覆盖 "连接建立后进程被杀 / bin 被删 / 前置
            //                     进程崩溃" 的场景——此时 `entry` 已是 ready
            //                     快照，错误只会从 `execute` 抛出。
            //
            // 触发条件（与 `#connectEntry` 完全一致，保证行为对称）：
            //   - `autoHealOnConnectFailure === true`（默认 false，语义不变）；
            //   - 当前 server 是本地（stdio / 带前置命令）；
            //   - 错误分类为 entry-missing / runtime-missing；
            //   - `#maybeTriggerEnsureServer` 内部做 inflight 去重。
            //
            // 拿配置必须走 `#configs`——`Entry` 只持有 `cfgKey`（指纹字符串），
            // 不持有原始 `cfg`。serverId 是 `Entry` 上唯一稳定的业务键。
            if (this.#autoHealOnConnectFailure) {
                const kind = classifyConnectError(e);
                const rec = this.#configs.get(entry.serverId);
                if (rec && isLocalServer(rec.cfg) && isHealableKind(kind)) {
                    Logger.debug(
                        `[MCP] [${entry.serverId}] 工具调用失败（${kind}），` +
                        `触发后台自愈：${toolName}`,
                    );
                    void this.#maybeTriggerEnsureServer(entry.serverId);
                }
            }
            throw e;
        }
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

            await pMap(entries, (entry) => this.#retireEntry(entry), {
                concurrency: CLOSE_CONCURRENCY,
            });

            if (this.#ownsPrerequisitePool) {
                await this.#prerequisitePool.close();
            }
        });
    }
}

// ─────────────────────────────────────────────────────────────
// 内部工具
// ─────────────────────────────────────────────────────────────

function extractPrerequisiteCommand(
    cfg: McpServerConfig,
): string | undefined {
    const t = cfg.transport;
    if (t.type !== "http" && t.type !== "sse") return undefined;
    const cmd = t.prerequisiteCommand?.trim();
    return cmd && cmd.length > 0 ? cmd : undefined;
}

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