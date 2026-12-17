// packages/main/src/libs/mcp/connection.ts
//
// MCP 连接池：以 serverId 为键管理配置与连接。
//
// 懒加载 + idle 超时、前置进程池化、warning 去重 —— 语义与旧实现一致。
//
// ── 自愈语义（诉求 3 连接层落地，不变） ─────────────────────
//
//   连接失败时会按错误分类给出提示，并可选地触发 `ensureServer` 自愈。
//   详见 `McpConnectionPoolOptions.autoHealOnConnectFailure` 与
//   `#connectEntry` 的注释。
//
// ── 本次改动 ───────────────────────────────────────────────
//
//   - `discoverTools(serverId, options?)` 支持 `options.silent`：
//       连接失败时**不**触发 warning toast（供 ensure 侧在
//       "尝试 → 收集凭证 → 重试"链路中调用，避免"错误先弹、
//       对话框后弹"的交互错位）；
//   - silent 模式下失败仍会 throw（调用方需要感知结果），
//     只是不向外 emit warning；
//   - silent 只影响"失败 warning"，**不影响** `connected` 广播、
//     不影响自愈（自愈本身无用户可见噪音）。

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
    McpDiscoverToolsOptions,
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

/**
 * 判断错误是否由"stdio 子进程启动后立即退出"引起。
 *
 * 背景：
 *   `@ai-sdk/mcp` 的 `StdioMCPTransport` 在子进程退出时抛出的错误
 *   通常只是 "Connection closed" —— 它**不**捕获 stderr 尾部（有别于
 *   `prerequisite.ts` 对前置进程做的那种 stderrTail + 诊断）。
 *   结果就是：像 excel-mcp-server 这种"缺少必需 argv 而直接打印 usage
 *   退出"的场景，用户从日志里只能看到抽象的 "Connection closed"，
 *   完全无从下手。
 *
 * 命中该模式时，我们不再给"该服务暂时不可用"这类含糊 hint，
 * 而是直接指向"请检查 command / args / argvTemplate"，让用户一眼
 * 定位问题所在。
 */
function isLikelySubprocessClosed(text: string): boolean {
    if (!text) return false;
    return (
        /connection closed/i.test(text) ||
        /process exited/i.test(text) ||
        /stdio.*(?:closed|exit)/i.test(text)
    );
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

    async discoverTools(
        serverId: string,
        options?: McpDiscoverToolsOptions,
    ): Promise<McpToolDescriptor[]> {
        return this.#queue.add(async () => {
            if (this.#closed) throw new McpRouteClosedError();
            const entry = await this.#ensureEntry(serverId, options);
            this.#armIdleTimerIfIdle(entry);
            return entry.descriptors;
        });
    }

    async #connectEntry(
        cfg: McpServerConfig,
        key: string,
        options?: McpDiscoverToolsOptions,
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
                // stdio 子进程启动后立即退出 —— 典型如"缺少必需 argv"。
                // `@ai-sdk/mcp` 只抛 "Connection closed"，看不到 stderr；
                // 这里明确指向"检查 command / args / argvTemplate"，
                // 让用户一眼就能定位到参数问题（而不是怀疑连接层）。
                if (
                    cfg.transport.type === "stdio" &&
                    isLikelySubprocessClosed(detail)
                ) {
                    return {
                        message:
                            `MCP 服务「${name}」连接失败：本地子进程启动后立即退出。` +
                            `常见原因：catalog / 配置里缺少必需的 argv` +
                            `（例如 server 要求子命令 / transport 类型）；` +
                            `command 与可执行文件不匹配；或环境变量缺失。` +
                            `请检查 command 与 args（argvTemplate）；` +
                            `可在 debug 日志中查看本 server 的 stdio 完整启动参数` +
                            `（"[MCP] [${name}] stdio 启动: ..."）。` +
                            `（原始错误：${detail}）`,
                        canHeal: false,
                    };
                }
                return {
                    message:
                        `MCP 服务「${name}」连接失败：${detail}。` +
                        `该服务的工具将暂时不可用。`,
                    canHeal: false,
                };
            })();

            // silent：由 ensure 的"尝试 → 收集凭证 → 重试"链路触发，
            // 失败时不应立即弹 warning toast，避免"错误 toast 先于
            // 凭证对话框弹出"的交互错位。用户能看到凭证对话框（弹窗），
            // 若最终放弃，由 ensure 显式 notifyMcpWarning 报警。
            if (options?.silent === true) {
                Logger.debug(
                    `[MCP] [${cfg.id}] 连接失败（silent，抑制 warning toast）: ${hint.message}`,
                );
            } else {
                this.#emitWarning(cfg.id, hint.message);
            }

            // 可选自愈（默认关闭）。silent 不抑制自愈——
            // 自愈是后台异步、无用户可见噪音。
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

    async #ensureEntry(
        serverId: string,
        options?: McpDiscoverToolsOptions,
    ): Promise<Entry> {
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

        const entry = await this.#connectEntry(
            cfg.cfg,
            cfg.key,
            options,
        );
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