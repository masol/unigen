// packages/main/src/libs/mcp/connection.ts
//
// MCP 连接池：以 serverId（或 serverId@cwd）为实例键管理连接。
//
// ── 本轮改动 ────────────────────────────────────────────────
//
//   1. ✨ **`projectScoped` 实例隔离**（上一轮）。
//   2. ✨ **stdio 瞬态 startup 重试**（上一轮）。
//   3. ✨ **本轮：`||cwd||` 在 env 侧也替换**：
//      - `substituteStdioCwd` 一次性替换 stdio 的 `transport.args` 与
//        `transport.env` 里的 `||cwd||`；
//      - http/sse 的 `prerequisiteCommand` 的 `transport.env` 也做同样替换
//        （此前只替换 command 字符串，未替换 env）；
//      - 触发条件与之前一致：catalog 条目 `projectScoped: true` 且解析到
//        项目 cwd；不满足则占位符原样透传（向后兼容）；
//      - 让 `argvTemplate:["--root","||cwd||"]` +
//        `env: { SCULTA_MCP_ROOT: "||cwd||" }` 这种配置能在连接期
//        一起改成项目 cwd。
//   4. 其它逻辑（projectScoped / 错误分类 / warning 去重 / auto-heal /
//      idle 计时器 / SerializedQueue / 租约生命周期）保持完全不变。

import {
    CWD_PLACEHOLDER_TOKEN,
    replaceCwdPlaceholder,
    replaceCwdPlaceholders,
} from "$libs/packages/env-placeholder.js";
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
import { sleepMs } from "./prerequisite.js";
import { resolveMcpProjectCwd } from "./project-cwd.js";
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
const WARNING_DEDUPE_WINDOW_MS = 60_000;

/**
 * stdio 瞬态 startup 重试参数。
 *
 * 背景：`@ai-sdk/mcp` 的 `StdioMCPTransport` 在**没有 prerequisite** 的
 * 场景下**没有**等待 server ready 的机制——`createMCPClient` 一创建就
 * 尝试 initialize 握手。对于需要加载模块 / 读取配置的 server，可能产生
 * 时序竞争 → 第一次失败，**重试后成功**。
 */
const STDIO_MAX_ATTEMPTS = 3;
const STDIO_RETRY_DELAY_BASE_MS = 400;

interface ConfigRecord {
    cfg: McpServerConfig;
    key: string;
}

interface Entry {
    /** config id（即 serverId），用于日志 / 错误。 */
    serverId: string;
    /**
     * 实例键：
     * - 非 projectScoped：`serverId`；
     * - projectScoped：`serverId@cwd`（cwd 缺失时 `serverId@(no-cwd)`）。
     */
    key: string;
    /** 本实例解析到的 cwd（projectScoped 时才有值）。 */
    cwd?: string;
    /** 是否 projectScoped。 */
    projectScoped: boolean;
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
    autoHealOnConnectFailure?: boolean;

    /**
     * 判定某个 server 是否按当前项目 cwd 隔离实例。
     * 由 `McpRoute` 注入（从 catalog 读取 `projectScoped`）。
     */
    projectScopedResolver?: (serverId: string) => Promise<boolean>;
}

type ConnectErrorKind = "entry-missing" | "runtime-missing" | "other";

// ── 错误分类 ─────────────────────────────────────────────────

const ENTRY_MISSING_PATTERNS: readonly RegExp[] = [
    /\bENOENT\b/,
    /\bnot found\b/i,
    /\bcannot find the file\b/i,
    /\bno such file or directory\b/i,
    /\bcannot execute\b/i,
    /\bnot executable\b/i,
    /permission denied/i,
];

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

function isHealableKind(kind: ConnectErrorKind): boolean {
    return kind === "entry-missing" || kind === "runtime-missing";
}

function isLocalServer(cfg: McpServerConfig): boolean {
    const t = cfg.transport;
    if (t.type === "stdio") return true;
    return !!t.prerequisiteCommand?.trim();
}

function isLikelySubprocessClosed(text: string): boolean {
    if (!text) return false;
    return (
        /connection closed/i.test(text) ||
        /process exited/i.test(text) ||
        /stdio.*(?:closed|exit)/i.test(text)
    );
}

/**
 * 判断错误是否是「stdio 瞬态 startup 失败」。
 *
 * 命中此集合才在 `#connectEntry` 中对 stdio 做有限重试。
 */
function isTransientStdioError(err: unknown): boolean {
    const text = err instanceof Error ? err.message : String(err ?? "");
    if (!text) return false;
    return (
        /connection closed/i.test(text) ||
        /process exited/i.test(text) ||
        /stdio.*(?:closed|exit)/i.test(text) ||
        /initialize handshake/i.test(text) ||
        /handshake.*not accepted/i.test(text) ||
        /\bEOF\b/i.test(text)
    );
}

/**
 * 判断是否属于「legacy initialize 被拒 / 服务器声明使用现代协议」类错误。
 *
 * 该类错误在 `#connectEntry` 里触发**协议版本切换**（legacy → discovery），
 * 而不是单纯重试同一份配置；同时它也会命中 `isTransientStdioError` 的
 * `initialize handshake` 模式，所以判定顺序必须前置。
 */
function isProtocolVersionMismatchError(err: unknown): boolean {
    const text = err instanceof Error ? err.message : String(err ?? "");
    if (!text) return false;
    return (
        /initialize handshake.*not accepted/i.test(text) ||
        /connection is serving.*protocol/i.test(text) ||
        /-32022/.test(text)
    );
}

// ── cwd 相关的内部工具 ──────────────────────────────────────

function computeEffectiveKey(
    serverId: string,
    projectScoped: boolean,
    cwd?: string,
): string {
    if (!projectScoped) return serverId;
    if (!cwd) return `${serverId}@(no-cwd)`;
    return `${serverId}@${cwd}`;
}

function hasCwdSubstitutionContext(
    projectScoped: boolean,
    cwd?: string,
): cwd is string {
    return projectScoped && typeof cwd === "string" && cwd.length > 0;
}

/**
 * 替换一组 env 值里的 `||cwd||` 占位符。
 *
 * 语义：
 *   - 入参 `env` 可以是 `undefined`（无 env 字段）；
 *   - `projectScoped && cwd` 不满足 → 原样返回；
 *   - 先做一次"是否有 token"的检测：无改动时直接返回原引用（避免 inherit
 *     模式下上百键的 env 被无谓重建）；
 *   - 有 token 时返回新对象，字符串内**所有** token 都替换（整值或嵌入均
 *     生效；与依赖占位符的"整值"语义不同）。
 *
 * 用于：
 *   - stdio 的 `transport.env`（在 `substituteStdioCwd` 内）；
 *   - http/sse 的 `transport.env`（作为前置进程 env，传入
 *     `PrerequisitePool.acquire`）。
 */
function applyCwdToEnv(
    env: Record<string, string> | undefined,
    projectScoped: boolean,
    cwd?: string,
): Record<string, string> | undefined {
    if (!env) return env;
    if (!hasCwdSubstitutionContext(projectScoped, cwd)) return env;

    let hasToken = false;
    for (const value of Object.values(env)) {
        if (value.includes(CWD_PLACEHOLDER_TOKEN)) {
            hasToken = true;
            break;
        }
    }
    if (!hasToken) return env;

    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
        out[k] = replaceCwdPlaceholder(v, cwd);
    }
    return out;
}

/**
 * 一次性替换 stdio 的 `transport.args` 与 `transport.env` 中的 `||cwd||`。
 *
 * 约束：
 *   - 只在 `cfg.transport.type === "stdio"` 与 `projectScoped && cwd` 时生效；
 *   - `args` 支持嵌入（`--root=||cwd||`）与整值（`--root ||cwd||`）两种形态；
 *   - `env` 同样对字符串内所有 token 替换；
 *   - 无改动时返回原 cfg 引用（避免上层无意中触发引用比较失效）。
 */
function substituteStdioCwd(
    cfg: McpServerConfig,
    projectScoped: boolean,
    cwd?: string,
): McpServerConfig {
    if (cfg.transport.type !== "stdio") return cfg;
    if (!hasCwdSubstitutionContext(projectScoped, cwd)) return cfg;

    const t = cfg.transport;
    const args = t.args;
    const nextArgs =
        args && args.length > 0
            ? replaceCwdPlaceholders(args, cwd)
            : undefined;
    const argsChanged =
        nextArgs !== undefined &&
        args!.some((v, i) => v !== nextArgs[i]);

    const nextEnv = applyCwdToEnv(t.env, projectScoped, cwd);
    const envChanged = nextEnv !== t.env;

    if (!argsChanged && !envChanged) return cfg;

    return {
        ...cfg,
        transport: {
            ...t,
            ...(argsChanged ? { args: nextArgs } : {}),
            ...(envChanged ? { env: nextEnv } : {}),
        },
    } as McpServerConfig;
}

/**
 * 替换 http/sse 的 `prerequisiteCommand` 上的 `||cwd||` 占位符。
 */
function substitutePrerequisiteCommandCwd(
    command: string,
    projectScoped: boolean,
    cwd?: string,
): string {
    if (!hasCwdSubstitutionContext(projectScoped, cwd)) return command;
    return replaceCwdPlaceholder(command, cwd);
}

// ── Pool 主体 ────────────────────────────────────────────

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
    readonly #autoHealInflight = new Set<string>();
    readonly #warningAt = new Map<string, number>();
    readonly #projectScopedResolver: (serverId: string) => Promise<boolean>;
    readonly #projectScopedCache = new Map<string, boolean>();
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
        this.#projectScopedResolver =
            opts.projectScopedResolver ??
            (() => Promise.resolve(false));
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
        const unchanged = prevCfg?.key === key;

        const matchingEntries: Entry[] = [];
        for (const entry of this.#entries.values()) {
            if (entry.serverId === cfg.id) matchingEntries.push(entry);
        }

        if (unchanged) {
            if (cfg.enabled === false) {
                for (const entry of matchingEntries) {
                    await this.#retireEntry(entry);
                }
            }
            return false;
        }

        for (const entry of matchingEntries) {
            await this.#retireEntry(entry);
        }
        this.#configs.set(cfg.id, { cfg, key });
        this.#projectScopedCache.delete(cfg.id);
        return true;
    }

    async #removeNow(serverId: string): Promise<void> {
        const matching: Entry[] = [];
        for (const entry of this.#entries.values()) {
            if (entry.serverId === serverId) matching.push(entry);
        }
        for (const entry of matching) {
            await this.#retireEntry(entry);
        }
        this.#configs.delete(serverId);
        this.#projectScopedCache.delete(serverId);
    }

    // ---------- projectScoped 判定（带缓存） ----------

    async #resolveProjectScoped(
        serverId: string,
        cfg: McpServerConfig,
    ): Promise<boolean> {
        if (!isLocalServer(cfg)) return false;

        const cached = this.#projectScopedCache.get(serverId);
        if (cached !== undefined) return cached;

        try {
            const result = await this.#projectScopedResolver(serverId);
            const normalized = result === true;
            this.#projectScopedCache.set(serverId, normalized);
            return normalized;
        } catch (e) {
            Logger.warn(
                `[MCP] [${serverId}] projectScopedResolver 失败:`,
                e,
            );
            return false;
        }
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

    /**
     * 连接一个实例（含 stdio 瞬态重试 + cwd 占位符替换）。
     *
     * 本轮新增（相对上一版）：
     *   - 对 **stdio** 分支，`transport.env` 也会被 `||cwd||` 替换（由
     *     `substituteStdioCwd` 一并完成）；此前只替换 args。
     *   - 对 **http/sse** 分支前置进程，`transport.env` 也会被替换
     *     （此前只替换 prerequisiteCommand 字符串）。
     *
     * 其它不变：stdio 瞬态 startup 重试（最多 3 次）、legacy → discovery
     * 协议切换、错误分类、warning 去重、auto-heal 触发条件、租约绑定。
     */
    async #connectEntry(
        cfg: McpServerConfig,
        cfgKey: string,
        effectiveKey: string,
        ctx: {
            cwd?: string;
            projectScoped: boolean;
            options?: McpDiscoverToolsOptions;
        },
    ): Promise<Entry> {
        const { cwd, projectScoped, options } = ctx;

        const prereqCmd = extractPrerequisiteCommand(cfg);
        const prereqEnv = extractPrerequisiteEnv(cfg);

        // prerequisiteCommand 里的 cwd 占位符替换（http/sse 前置进程场景）。
        const effectivePrereqCmd =
            prereqCmd !== undefined
                ? substitutePrerequisiteCommandCwd(
                    prereqCmd,
                    projectScoped,
                    cwd,
                )
                : undefined;

        // prerequisite env 里的 cwd 占位符替换（||cwd||）。
        // 此前未做 —— 若 catalog 在 env 里用了 ||cwd||，http/sse 前置
        // 进程会拿到未替换字面量。此处补上。
        const effectivePrereqEnv = applyCwdToEnv(
            prereqEnv,
            projectScoped,
            cwd,
        );

        // stdio args + env 的 cwd 占位符替换（一并完成）。
        const effectiveCfg = substituteStdioCwd(
            cfg,
            projectScoped,
            cwd,
        );

        const effectiveCwd =
            hasCwdSubstitutionContext(projectScoped, cwd) ? cwd : undefined;

        let prerequisiteLease: PrerequisiteLease | undefined;

        try {
            if (effectivePrereqCmd) {
                prerequisiteLease = await this.#prerequisitePool.acquire(
                    effectivePrereqCmd,
                    effectivePrereqEnv,
                    effectiveCwd,
                );
            }

            // ── 对 stdio（无 prerequisite）做瞬态 startup 重试 ──
            const canRetryStdio =
                effectiveCfg.transport.type === "stdio" &&
                !effectivePrereqCmd;
            const maxAttempts = canRetryStdio ? STDIO_MAX_ATTEMPTS : 1;

            // For stdio: 默认走 legacy initialize（protocolVersionDiscovery=false）。
            // 若探测到 server 是「modern-only」，flip 到 protocolVersionDiscovery=true 重试。
            let useDiscovery = false;

            let lastError: unknown;
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                const protocolVersionDiscovery = canRetryStdio
                    ? useDiscovery
                    : undefined;
                try {
                    const { client, tools } = await this.#connect(
                        effectiveCfg,
                        prerequisiteLease?.process,
                        effectiveCwd,
                        protocolVersionDiscovery,
                    );

                    if (attempt > 1) {
                        Logger.info(
                            `[MCP] [${cfg.id}] stdio 重试成功` +
                            `（第 ${attempt}/${maxAttempts} 次，` +
                            `protocolVersionDiscovery=${protocolVersionDiscovery}）：` +
                            `瞬态失败已恢复，无需告警。`,
                        );
                    }

                    const descriptors: McpToolDescriptor[] =
                        Object.entries(tools).map(([name, raw]) => ({
                            serverId: cfg.id,
                            name,
                            description: resolveMcpToolDescription(raw),
                            configFingerprint: cfgKey,
                            tool: wrapMcpTool({
                                serverId: cfg.id,
                                name,
                                raw,
                                call: this.callTool.bind(this),
                            }),
                        }));

                    return {
                        serverId: cfg.id,
                        key: effectiveKey,
                        ...(cwd ? { cwd } : {}),
                        projectScoped,
                        cfgKey,
                        generation: ++this.#generation,
                        client,
                        tools,
                        descriptors,
                        refCount: 0,
                        state: "ready",
                        prerequisiteLease,
                    };
                } catch (e) {
                    lastError = e;

                    if (attempt >= maxAttempts) {
                        throw e;
                    }

                    // Protocol mismatch：server 拒绝 legacy initialize → flip discovery 重试。
                    if (
                        canRetryStdio &&
                        !useDiscovery &&
                        isProtocolVersionMismatchError(e)
                    ) {
                        useDiscovery = true;
                        Logger.debug(
                            `[MCP] [${cfg.id}] attempt ${attempt}/${maxAttempts}: ` +
                            `检测到 legacy initialize 被拒（protocol mismatch），` +
                            `切换到 protocolVersionDiscovery=true 重试。` +
                            `error=${e instanceof Error ? e.message : String(e)}`,
                        );
                        continue;
                    }

                    if (!isTransientStdioError(e)) {
                        throw e;
                    }

                    const delayMs = STDIO_RETRY_DELAY_BASE_MS * attempt;
                    const detail =
                        e instanceof Error ? e.message : String(e ?? "未知错误");
                    Logger.debug(
                        `[MCP] [${cfg.id}] stdio 瞬态失败` +
                        `（第 ${attempt}/${maxAttempts} 次，` +
                        `protocolVersionDiscovery=${protocolVersionDiscovery}）：` +
                        `${detail} → ${delayMs}ms 后重试`,
                    );
                    if (effectiveCwd) {
                        Logger.debug(
                            `[MCP] [${cfg.id}] 重试 cwd=${effectiveCwd}`,
                        );
                    }
                    await sleepMs(delayMs);
                }
            }
            throw lastError ??
            new Error("[MCP] 连接失败（for 循环意外结束）");
        } catch (e) {
            prerequisiteLease?.release();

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

            if (options?.silent === true) {
                Logger.debug(
                    `[MCP] [${cfg.id}] 连接失败（silent，抑制 warning toast）: ${hint.message}`,
                );
            } else {
                this.#emitWarning(cfg.id, hint.message);
            }

            if (
                this.#autoHealOnConnectFailure &&
                hint.canHeal
            ) {
                void this.#maybeTriggerEnsureServer(cfg.id);
            }
            throw e;
        }
    }

    async #maybeTriggerEnsureServer(serverId: string): Promise<void> {
        if (this.#closed) return;
        if (this.#autoHealInflight.has(serverId)) return;
        this.#autoHealInflight.add(serverId);

        try {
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
        const cfgRec = this.#configs.get(serverId);
        if (!cfgRec) throw new McpServerNotConfiguredError(serverId);
        if (cfgRec.cfg.enabled === false) {
            throw new McpServerDisabledError(serverId);
        }

        const isProjectScoped = await this.#resolveProjectScoped(
            serverId,
            cfgRec.cfg,
        );
        const cwdInfo = isProjectScoped
            ? await resolveMcpProjectCwd()
            : ({ cwd: undefined, source: "none" } as const);
        const cwd = cwdInfo.cwd;

        if (isProjectScoped && !cwd) {
            const nm = cfgRec.cfg.name?.trim() || serverId;
            const src = cwdInfo.source === "task_dir" ? "task_dir" : "";
            this.#emitWarning(
                serverId,
                `MCP 服务「${nm}」已启用 projectScoped（按项目隔离实例），` +
                `但当前无法解析到项目的工作目录` +
                `（project.path 与 task_dir 均为空${src ? `；当前来源=${src}` : ""}）。` +
                `本次将继续以「无 cwd」模式启动；` +
                `不同项目之间将不会按 cwd 隔离实例，` +
                `且 argvTemplate / env 中的 \`||cwd||\` 占位符不会被替换。` +
                `请检查项目上下文 / task_dir 配置后重试。`,
            );
        }

        const effectiveKey = computeEffectiveKey(
            serverId,
            isProjectScoped,
            cwd,
        );

        const existing = this.#entries.get(effectiveKey);
        if (
            existing &&
            existing.cfgKey === cfgRec.key &&
            existing.state === "ready"
        ) {
            return existing;
        }
        if (existing) await this.#retireEntry(existing);

        const entry = await this.#connectEntry(
            cfgRec.cfg,
            cfgRec.key,
            effectiveKey,
            { cwd, projectScoped: isProjectScoped, options },
        );
        this.#entries.set(effectiveKey, entry);
        Logger.debug(
            `[MCP] [${serverId}] 已连接（懒加载；key=${effectiveKey}` +
            (cwd ? `, cwd=${cwd}` : "") +
            `）。`,
        );
        this.#emit({ kind: "connected", serverId: effectiveKey });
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
                        `[MCP] [${entry.key}] idle 关闭失败:`,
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

        Logger.debug(
            `[MCP] [${entry.key}] idle 超时（${this.#idleTimeoutMs}ms），关闭连接。`,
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
                serverId: entry.key,
                generation: entry.generation,
                tools: entry.tools,
                callTool: async (
                    toolName: string,
                    args: unknown,
                    options?: McpToolCallOptions,
                ) => {
                    if (released) {
                        throw new McpLeaseReleasedError(entry.key);
                    }
                    return this.#invoke(entry, toolName, args, options);
                },
                release: () => {
                    if (released) return;
                    released = true;
                    void this.#queue
                        .add(() => this.#releaseEntry(entry))
                        .catch((e) => {
                            Logger.warn(
                                `[MCP] [${entry.key}] release 失败:`,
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
        if (this.#entries.get(entry.key) === entry) {
            this.#entries.delete(entry.key);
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
                await this.#close(entry.key, entry.client);
            } finally {
                entry.prerequisiteLease?.release();
            }
        })();
        await entry.closePromise;
        this.#emit({ kind: "disconnected", serverId: entry.key });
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
            const snapshots: McpServerToolSnapshot[] = [];
            for (const [serverId] of this.#configs) {
                let connectedEntry: Entry | undefined;
                for (const entry of this.#entries.values()) {
                    if (entry.serverId === serverId && entry.state === "ready") {
                        connectedEntry = entry;
                        break;
                    }
                }
                snapshots.push({
                    serverId,
                    connected: !!connectedEntry,
                    tools: connectedEntry?.descriptors ?? [],
                });
            }
            return snapshots;
        });
    }

    getStats(): McpServiceStats {
        const servers: McpServiceInfo[] = [];
        const serverIdCovered = new Set<string>();

        for (const entry of this.#entries.values()) {
            if (entry.state !== "ready") continue;
            const cfgRec = this.#configs.get(entry.serverId);
            if (!cfgRec) continue;

            const cfg = cfgRec.cfg;
            const enabled = cfg.enabled !== false;
            const transportType = cfg.transport.type;
            const usesLocalProcess =
                transportType === "stdio" ||
                !!cfg.transport.prerequisiteCommand?.trim();

            servers.push({
                serverId: entry.key,
                ...(cfg.name ? { name: cfg.name } : {}),
                transport: transportType,
                enabled,
                connected: true,
                usesLocalProcess,
            });
            serverIdCovered.add(entry.serverId);
        }

        for (const [serverId, rec] of this.#configs) {
            if (serverIdCovered.has(serverId)) continue;

            const cfg = rec.cfg;
            const enabled = cfg.enabled !== false;
            const transportType = cfg.transport.type;
            const usesLocalProcess =
                transportType === "stdio" ||
                !!cfg.transport.prerequisiteCommand?.trim();

            servers.push({
                serverId,
                ...(cfg.name ? { name: cfg.name } : {}),
                transport: transportType,
                enabled,
                connected: false,
                usesLocalProcess,
            });
        }

        let enabledServers = 0;
        for (const rec of this.#configs.values()) {
            if (rec.cfg.enabled !== false) enabledServers++;
        }

        let connectedServers = 0;
        let localProcessCount = 0;
        for (const entry of this.#entries.values()) {
            if (entry.state !== "ready") continue;
            connectedServers++;
            const cfgRec = this.#configs.get(entry.serverId);
            if (cfgRec) {
                const transportType = cfgRec.cfg.transport.type;
                const usesLocalProcess =
                    transportType === "stdio" ||
                    !!cfgRec.cfg.transport.prerequisiteCommand?.trim();
                if (usesLocalProcess) localProcessCount++;
            }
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
            this.#projectScopedCache.clear();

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