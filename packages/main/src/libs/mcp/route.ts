// packages/main/src/libs/mcp/route.ts
import { broadcast } from "$libs/utils/rpcevt.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { toast } from "$libs/utils/ui/toast.js";
import type { McpServiceBroadcastPayload } from "$types/shared/mcp.js";
import Logger from "electron-log/main.js";
import type { CatalogEntry } from "./catalog/index.js";
import { getCatalogEntry, listCatalogEntries } from "./catalog/store.js";
import {
    McpConnectionPool,
    type McpConnectionPoolEvent,
} from "./connection.js";
import type {
    McpConnectionLease,
    McpEnsureOptions,
    McpServerConfig,
    McpServerToolSnapshot,
    McpServiceStats,
    McpToolBinding,
    McpToolCallOptions,
    McpToolDescriptor,
    SetServersResult,
} from "./type.js";

export {
    McpLeaseReleasedError,
    McpRouteClosedError,
    McpRouteError,
    McpServerDisabledError,
    McpServerNotConfiguredError,
    McpToolNotExecutableError,
    McpToolNotFoundError
} from "./errors.js";

export type {
    McpConnectionPoolEvent,
    McpConnectionPoolEventKind,
    McpConnectionPoolOptions
} from "./connection.js";

/**
 * `toast(prj, ...)` 的第一个参数类型。
 *
 * 直接使用 `Parameters<typeof toast>[0]` 而非 import IProjectContext，
 * 避免在 mcp 层硬编码 project 类型的物理路径；`toast` 签名变化时
 * 这里会自动跟随。
 */
type ToastProject = Parameters<typeof toast>[0];

/**
 * MCP 路由门面。
 *
 * - 配置管理（不连接）：init / setServers / upsertServer / removeServer
 * - 显式发现（连接）：discoverTools
 * - 真实调用（惰性连接）：acquire / callTool
 * - 自动配置（catalog / 凭证 / 安装）：ensureServer / ensureTool
 * - catalog 查询：listCatalog / getCatalog
 * - 运行时统计：getServiceStats（供 UI 主动拉取，broadcast 之外的兜底）
 * - 生命周期：close / listServerTools
 *
 * 与 tooldb 的协作由 `$libs/mcp-sync` 编排，本层不依赖 tooldb。
 *
 * 运行时状态广播：
 *   每当连接建立 / 关闭 / 配置变化，connection pool 通过 onEvent
 *   通知本门面；本门面组装全量快照并通过 `broadcast({ name: "mcp-service" })`
 *   推送给 renderer，用于状态条展示。
 *
 * 警告提醒：
 *   前置进程失败 / MCP 连接失败视为「警告」（工具暂时不可用，非任务终止）。
 *   通过 `getRunnerContextWithNull()?.prj` 取得当前项目上下文后，调用
 *   `toast(prj, "warning", msg, "MCP中心")` 在状态条问题区呈现。
 *   若当前无活动项目（返回 null / prj 缺失），降级为纯日志，不打扰用户。
 *
 * 生命周期：构造时注册 `appLife.beforeQuit`，应用退出时自动 `close()`。
 */
const LIFECYCLE_HOOKED = Symbol.for(
    "unigen.mcpRoute.lifecycleHooked",
);

const MCP_SERVICE_BROADCAST_NAME = "mcp-service";
const TOAST_FROM = "MCP中心";

export class McpRoute {
    readonly #pool: McpConnectionPool;

    constructor() {
        this.#pool = new McpConnectionPool({
            onEvent: (ev) => this.#onPoolEvent(ev),
        });

        const self = this as unknown as Record<symbol, boolean>;
        if (!self[LIFECYCLE_HOOKED]) {
            self[LIFECYCLE_HOOKED] = true;
            appLife.beforeQuit.tapPromise("McpRoute", () => this.close());
        }
    }

    // ── 事件接线（broadcast + toast） ────────────────────────

    #onPoolEvent(ev: McpConnectionPoolEvent): void {
        if (ev.kind === "warning") {
            void this.#notifyWarning(ev.serverId, ev.message);
            return;
        }
        void this.#broadcastServiceState(ev);
    }

    async #broadcastServiceState(
        ev: McpConnectionPoolEvent,
    ): Promise<void> {
        try {
            const stats = this.#pool.getStats();
            const payload: McpServiceBroadcastPayload = {
                kind:
                    ev.kind === "connected"
                        ? "connected"
                        : ev.kind === "disconnected"
                            ? "disconnected"
                            : "config-changed",
                ...(ev.serverId ? { serverId: ev.serverId } : {}),
                stats,
                timestamp: Date.now(),
            };
            broadcast({
                name: MCP_SERVICE_BROADCAST_NAME,
                srcId: -1,
                payload,
            });
        } catch (e) {
            Logger.warn(`[MCP] 广播 mcp-service 失败:`, e);
        }
    }

    async #notifyWarning(
        serverId: string | undefined,
        message: string | undefined,
    ): Promise<void> {
        if (!message) return;

        // 无论 prj 是否存在，都先落主进程日志 —— 便于排查。
        Logger.warn(`[MCP] [${serverId ?? "?"}] ${message}`);

        // 动态 import 以维持 "mcp 层不静态引用 project 层" 的约定；
        // warning 属于冷路径，重复 import 命中 ESM 缓存，成本接近零。
        let prj: ToastProject | undefined;
        try {
            const { getRunnerContextWithNull } = await import(
                "$libs/project/controllers/runner.js"
            );
            prj = getRunnerContextWithNull()?.prj;
        } catch (e) {
            Logger.warn(`[MCP] 获取项目上下文失败，跳过 toast:`, e);
            return;
        }

        // 无活动项目 → 不打扰用户（与产品策略一致）。
        if (!prj) return;

        try {
            toast(prj, "warning", message, TOAST_FROM);
        } catch (e) {
            Logger.warn(`[MCP] 触发 toast 失败:`, e);
        }
    }

    // ── 配置 / 生命周期 ──────────────────────────────────────

    init(servers: McpServerConfig[] = []): Promise<SetServersResult> {
        return this.#pool.init(servers);
    }

    setServers(servers: McpServerConfig[]): Promise<SetServersResult> {
        return this.#pool.setServers(servers);
    }

    upsertServer(cfg: McpServerConfig): Promise<{ changed: boolean }> {
        return this.#pool.upsertServer(cfg);
    }

    removeServer(serverId: string): Promise<void> {
        return this.#pool.removeServer(serverId);
    }

    discoverTools(serverId: string): Promise<McpToolDescriptor[]> {
        return this.#pool.discoverTools(serverId);
    }

    acquire(serverId: string): Promise<McpConnectionLease> {
        return this.#pool.acquire(serverId);
    }

    callTool(
        serverId: string,
        toolName: string,
        args: unknown,
        options?: McpToolCallOptions,
    ): Promise<unknown> {
        return this.#pool.callTool(serverId, toolName, args, options);
    }

    listServerTools(): Promise<McpServerToolSnapshot[]> {
        return this.#pool.listServerTools();
    }

    /**
     * 主动拉取运行时统计。
     *
     * 用途：renderer 首次挂载 / 重新挂载时同步初始状态。
     * broadcast 覆盖「增量变化」；本方法覆盖「全量基线」。
     */
    getServiceStats(): McpServiceStats {
        return this.#pool.getStats();
    }

    close(): Promise<void> {
        return this.#pool.close();
    }

    // ── catalog：预置 MCP 服务查询 ───────────────────────────

    async listCatalog(): Promise<CatalogEntry[]> {
        return listCatalogEntries();
    }

    async getCatalog(id: string): Promise<CatalogEntry | undefined> {
        return getCatalogEntry(id);
    }

    // ── 自动配置：catalog → 就绪 ─────────────────────────────

    /**
     * ensure 一个 server 就绪。
     *
     * 覆盖场景：
     *   - 配置缺失 → catalog 构建（含凭证 / 安装）→ 写入 ConfigService；
     *   - 配置存在但 enabled=false → 申请 config 权限 → 启用；
     *   - 配置存在且 enabled=true → 幂等 upsert，不做额外动作。
     */
    async ensureServer(
        serverId: string,
        options?: McpEnsureOptions,
    ): Promise<void> {
        const { ensureMcpServer } = await import("./ensure.js");
        return ensureMcpServer(serverId, options);
    }

    /**
     * ensure 一个 MCP identifier 并返回可直接使用的绑定。
     *
     * 支持形态（与 `local/ensure.ts` 的 `isMcpIdentifier` / `extractServerId`
     * 完全一致）：
     *
     *   - 单工具 · 完整：`mcp::<sid>::<name>`  → 返回该工具的 binding；
     *   - 单工具 · 标准：`mcp:<sid>:<name>`    → 返回该工具的 binding；
     *   - server 批量：  `mcp:<sid>:*`         → 走标准启用/禁用路径
     *     `ensureMcpServer(serverId)` 完成"配置 + 安装 + 启用 + 下游同步"；
     *     **返回 null**（无法表达"server 全部工具"）；调用方随后自行
     *     `discoverTools(serverId)`。
     *
     * 不支持（返回 null）：`mcp:<name>` 简写（无法反推 serverId）、
     * `mcpq:*:*` 正则（loader 侧已拦截）。
     */
    async ensureTool(
        identifier: string,
        options?: McpEnsureOptions,
    ): Promise<McpToolBinding | null> {
        const { ensureMcpToolByIdentifier } = await import("./ensure.js");
        return ensureMcpToolByIdentifier(identifier, options);
    }
}

const KEY = Symbol.for("unigen.singleton.mcpRoute");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const mcpRoute: McpRoute = ((globalThis as any)[KEY] ??=
    new McpRoute());