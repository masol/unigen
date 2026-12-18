// packages/main/src/libs/mcp/connection.ts
//
// MCP 连接池：以 serverId（或 serverId@cwd）为实例键管理连接。
//
// ── 本轮改动 ────────────────────────────────────────────────
//
//   1. ✨ **`projectScoped` 实例隔离**：
//      - 注入 `projectScopedResolver`（由 McpRoute 提供），按 catalog 判定
//        该 server 是否启用项目级隔离；
//      - 启用时实例 key = `serverId@cwd`（cwd 缺失时 `serverId@(no-cwd)`），
//        让同一 server 在不同项目下各自独立启动实例，不混用；
//      - 未启用（默认）时 key = serverId，向后兼容；
//      - `cwd` 来自 `resolveMcpProjectCwd()`（`acquireProjectWithNull().path
//        ?? task_dir`）；缺失时不打断执行，只 warn via `#emitWarning`（toast）；
//      - `transport.args`（stdio）与 `transport.prerequisiteCommand`
//        （http/sse）里的 `||cwd||` 会被替换为解析到的 cwd；
//      - `connectMcpServer(cfg, prereq, cwdOverride)` / `PrerequisitePool.acquire(cmd, env, cwd)`
//        都收到 cwd，作为子进程 spawn 的 cwd；
//      - `#entries` map 以 `entry.key` 为键；`entry.serverId` 仍记录 config id；
//      - 配置变更 / 删除时，遍历 `#entries` 中所有匹配 serverId 的实例
//        一并 retire（跨 cwd 全部清理）；
//      - 广播 / 统计使用 `entry.key`（对非 projectScoped 等同于 serverId，
//        UI 无感；对 projectScoped 含 cwd，前端可据此识别实例）。
//
//   2. ✨ **`#resolveProjectScoped` + 缓存**：只在「本地启动进程型」server
//      上生效（stdio 或带 prerequisiteCommand 的 http/sse）；非本地不调用
//      注入的 resolver。per-serverId 缓存；配置变更 / 删除时清缓存。
//
//   3. ✨ **`substituteStdioArgsCwd` / `replaceCwdPlaceholder`**：仅对
//      `||cwd||` 占位符生效；占位符定义在 `$libs/packages/env-placeholder.js`
//      （唯一真相源）。
//
//   4. 其它逻辑（包含错误分类、warning 去重、auto-heal、idle 计时器、
//      SerializedQueue 串行化、租约生命周期）保持完全不变。
//
// ── 自愈语义（不变）─────────────────────────────────────────
//
//   连接失败时会按错误分类给出提示，并可选地触发 `ensureServer` 自愈。
//
// ── silent 语义（不变）──────────────────────────────────────
//
//   `discoverTools(serverId, { silent: true })` 抑制 warning toast；失败仍 throw。

import { replaceCwdPlaceholder, replaceCwdPlaceholders } from "$libs/packages/env-placeholder.js";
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

interface ConfigRecord {
    cfg: McpServerConfig;
    key: string;
}

interface Entry {
    /** config id（即 serverId），用于日志 / 错误。 */
    serverId: string;
    /**
     * ✨ 本轮新增：实例键。
     * - 非 projectScoped：`serverId`；
     * - projectScoped：`serverId@cwd`（cwd 缺失时 `serverId@(no-cwd)`）。
     * 用于 `#entries` map 的 key、广播 / 统计的 serverId 字段。
     */
    key: string;
    /** ✨ 本轮新增：本实例解析到的 cwd（projectScoped 时才有值）。 */
    cwd?: string;
    /** ✨ 本轮新增：是否 projectScoped。 */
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
     * ✨ 本轮新增：判定某个 server 是否按当前项目 cwd 隔离实例。
     *
     * 由 `McpRoute` 注入（从 catalog 读取 `projectScoped`）。
     *
     * 语义：
     *   - 只有「本地启动进程型」server 才会调用此 resolver（stdio 或带
     *     `prerequisiteCommand` 的 http/sse）；非本地直接返回 false，不调用；
     *   - 同 serverId 结果缓存，配置变更 / 删除时清理缓存；
     *   - 缺省：`() => Promise.resolve(false)`（**完全向后兼容**旧行为）。
     */
    projectScopedResolver?: (serverId: string) => Promise<boolean>;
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

// ── 本轮新增：cwd 相关的内部工具 ────────────────────────────

/** 本轮新增：解析 `projectScoped` 后的实例键计算。 */
function computeEffectiveKey(
    serverId: string,
    projectScoped: boolean,
    cwd?: string,
): string {
    if (!projectScoped) return serverId;
    if (!cwd) return `${serverId}@(no-cwd)`;
    return `${serverId}@${cwd}`;
}

/** 本轮新增：是否需要在 argv / 命令中替换 `||cwd||`（仅在 projectScoped 且 cwd 存在时替换）。 */
function hasCwdSubstitutionContext(
    projectScoped: boolean,
    cwd?: string,
): cwd is string {
    return projectScoped && typeof cwd === "string" && cwd.length > 0;
}

/**
 * 本轮新增：对 stdio transport 的 args 数组做 `||cwd||` 替换。
 *
 * 返回新对象（不修改入参）。当无需替换（未启用 projectScoped 或 cwd 为空）
 * 时返回入参引用（调用方**不得**依赖"返回新对象"这一事实）。
 */
function substituteStdioArgsCwd(
    cfg: McpServerConfig,
    projectScoped: boolean,
    cwd?: string,
): McpServerConfig {
    if (cfg.transport.type !== "stdio") return cfg;
    if (!hasCwdSubstitutionContext(projectScoped, cwd)) return cfg;
    const args = cfg.transport.args;
    if (!args || args.length === 0) return cfg;

    const nextArgs = replaceCwdPlaceholders(args, cwd);
    // 检查是否真有变化 —— 若原 args 不含占位符，不必拷贝对象
    let changed = false;
    for (let i = 0; i < args.length; i++) {
        if (args[i] !== nextArgs[i]) {
            changed = true;
            break;
        }
    }
    if (!changed) return cfg;

    return {
        ...cfg,
        transport: {
            ...cfg.transport,
            args: nextArgs,
        },
    } as McpServerConfig;
}

// ── Pool 主体 ────────────────────────────────────────────

export class McpConnectionPool {
    readonly #queue = new SerializedQueue();
    readonly #configs = new Map<string, ConfigRecord>();
    /** 本轮：以 `entry.key` 为键（兼容非 projectScoped 场景 = serverId）。 */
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
    /** 本轮新增：projectScopedResolver 传入（默认恒 false）。 */
    readonly #projectScopedResolver: (serverId: string) => Promise<boolean>;
    /** 本轮新增：per-serverId 缓存，配置变更 / 删除 / close 时清理。 */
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

    /** 本轮：改为遍历 `#entries` 中所有 `serverId === cfg.id` 的实例（跨 cwd）。 */
    async #upsertNow(cfg: McpServerConfig): Promise<boolean> {
        const key = stableStringify(cfg);
        const prevCfg = this.#configs.get(cfg.id);
        const unchanged = prevCfg?.key === key;

        // 本轮：collect all entries for this serverId (projectScoped may have multiple)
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
            // 配置没变但 cache 可能已过期（如 catalog 变更）？-> 保持缓存，跳过。
            // 若需要强制刷新：调用方在配置变化路径会走 `#upsertNow` 的 changed 分支。
            return false;
        }

        for (const entry of matchingEntries) {
            await this.#retireEntry(entry);
        }
        this.#configs.set(cfg.id, { cfg, key });
        // 本轮：清 projectScoped 缓存，以便下次走 resolver 重查 catalog
        this.#projectScopedCache.delete(cfg.id);
        return true;
    }

    /** 本轮：同 `#upsertNow`，跨 cwd 全部清理。 */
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

    // ---------- 本轮新增：projectScoped 判定（带缓存） ----------

    /**
     * 判定该 server 当前是否按 projectScoped 启用。
     *
     * 语义：
     *   - 非本地（纯 http/sse 无 prerequisiteCommand）→ 直接 false，不查 cache / resolver；
     *   - 命中 cache → 直接返回；
     *   - 否则调 resolver；resolve 失败按 false 处理（不影响主流程）；
     *   - 结果写入 cache。
     */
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
            // 按 false 处理，且不缓存（留给下次尝试）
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
     * 本轮重写：`#connectEntry(cfg, cfgKey, effectiveKey, ctx)`
     *
     * ctx：
     *   - cwd            ：projectScoped 解析到的项目 cwd（无则 undefined）；
     *   - projectScoped  ：是否 projectScoped；
     *   - options        ：供 caller 传递 `silent`；
     *
     * 行为：
     *   - **`||cwd||` 替换**：仅当 `projectScoped=true` 且 `cwd` 有效时；
     *   - **PrerequisitePool.acquire**：注入 `cwd`（仅 projectScoped 且 cwd 有效）；
     *   - **connectMcpServer**：注入 `cwdOverride=cwd`（仅 projectScoped 且 cwd 有效）；
     *     其余场景传 undefined（让 connect 用自己的 `t.cwd`，保持旧行为）。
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

        // 本轮：为 prerequisiteCommand 做 `||cwd||` 替换（仅 projectScoped）
        const effectivePrereqCmd = (() => {
            if (!prereqCmd) return undefined;
            if (!hasCwdSubstitutionContext(projectScoped, cwd)) return prereqCmd;
            return replaceCwdPlaceholder(prereqCmd, cwd);
        })();

        // 本轮：为 stdio args 做 `||cwd||` 替换（仅 projectScoped）
        const effectiveCfg = substituteStdioArgsCwd(cfg, projectScoped, cwd);

        // 本轮：cwd 传给 prerequisite pool 与 connect 时统一条件
        const effectiveCwd =
            hasCwdSubstitutionContext(projectScoped, cwd) ? cwd : undefined;

        let prerequisiteLease: PrerequisiteLease | undefined;

        try {
            if (effectivePrereqCmd) {
                prerequisiteLease = await this.#prerequisitePool.acquire(
                    effectivePrereqCmd,
                    prereqEnv,
                    effectiveCwd,
                );
            }

            const { client, tools } = await this.#connect(
                effectiveCfg,
                prerequisiteLease?.process,
                effectiveCwd,
            );

            const descriptors: McpToolDescriptor[] = Object.entries(tools).map(
                ([name, raw]) => ({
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
                }),
            );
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
            prerequisiteLease?.release();

            // ── 错误分类 + 提示 + 可选自愈（与上一版一致）──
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

    /**
     * 本轮重写：以 `effectiveKey` 定位 / 创建实例。
     *
     * 逻辑顺序：
     *   1. config 存在 / enabled；
     *   2. `#resolveProjectScoped` → isProjectScoped；
     *   3. 若 projectScoped → `resolveMcpProjectCwd()` 得 cwd；
     *      - 无 cwd → `#emitWarning`（toast），并继续（用 `@(no-cwd)`）；
     *   4. 计算 effectiveKey；
     *   5. 若 `#entries.get(effectiveKey)` 命中且 cfgKey 相同且 ready → 复用；
     *   6. 否则 → retire 旧同 key，`#connectEntry` 创建新实例。
     */
    async #ensureEntry(
        serverId: string,
        options?: McpDiscoverToolsOptions,
    ): Promise<Entry> {
        const cfgRec = this.#configs.get(serverId);
        if (!cfgRec) throw new McpServerNotConfiguredError(serverId);
        if (cfgRec.cfg.enabled === false) {
            throw new McpServerDisabledError(serverId);
        }

        // 1) projectScoped
        const isProjectScoped = await this.#resolveProjectScoped(
            serverId,
            cfgRec.cfg,
        );

        // 2) cwd（仅 projectScoped 时解析）
        const cwdInfo = isProjectScoped
            ? await resolveMcpProjectCwd()
            : ({ cwd: undefined, source: "none" } as const);
        const cwd = cwdInfo.cwd;

        // 3) 无 cwd → warn（仅 projectScoped 且解析失败）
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
                `且 argvTemplate 中的 \`||cwd||\` 占位符不会被替换。` +
                `请检查项目上下文 / task_dir 配置后重试。`,
            );
        }

        // 4) effectiveKey
        const effectiveKey = computeEffectiveKey(
            serverId,
            isProjectScoped,
            cwd,
        );

        // 5) 命中 cache → 复用
        const existing = this.#entries.get(effectiveKey);
        if (
            existing &&
            existing.cfgKey === cfgRec.key &&
            existing.state === "ready"
        ) {
            return existing;
        }
        if (existing) await this.#retireEntry(existing);

        // 6) 新建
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
        // 本轮：按 key 匹配（非 projectScoped 时等同 serverId）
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
                // 本轮：lease.serverId 使用 effectiveKey（非 projectScoped 等同 serverId）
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

    /** 本轮：按 `entry.key` 移除（非 projectScoped 时等同 serverId）。 */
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
                // 本轮：传 entry.key 作为日志标识（非 projectScoped 时等同 serverId）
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

    /**
     * 本轮重写：以 `serverId` 为主键（tooldb 全局，不按 cwd 拆分）。
     * 多 projectScoped 实例时，取**第一个**已连接 entry 的 tools 快照。
     */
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

    /**
     * 本轮重写：按**实例粒度**输出 `servers` 列表。
     *
     * - 对每个 connected entry，输出一条 `McpServiceInfo`，其 `serverId`
     *   = `entry.key`（projectScoped 含 cwd；非 projectScoped = serverId）；
     * - 对未连接的 config，输出一条 `McpServiceInfo`（`serverId` = 原 id，
     *   `connected=false`）；
     * - 统计字段口径：
     *     - `totalServers` / `enabledServers`：按 `#configs`（不变，向后兼容）
     *     - `connectedServers` / `localProcessCount`：按 connected entries
     *       （projectScoped 多实例时按实例数计，反映真实运行状态）
     */
    getStats(): McpServiceStats {
        const servers: McpServiceInfo[] = [];
        const serverIdCovered = new Set<string>();

        // 1) 先输出 connected instances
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

        // 2) 再输出未连接的 configs（config 存在但没有 ready entry）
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

        // 3) 统计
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