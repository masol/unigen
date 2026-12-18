// packages/main/src/libs/mcp/route.ts
import { appLife } from "$libs/utils/tapable/applife.js";
import type {
    McpProcessPoolStats,
    McpServiceStats
} from "$types/shared/mcp.js";
import Logger from "electron-log/main.js";
import type { McpRouteService } from "./api.js";
import type { CatalogEntry } from "./catalog/index.js";
import { getCatalogEntry, listCatalogEntries } from "./catalog/store.js";
import { McpConnectionPool } from "./connection.js";
import {
    PrerequisitePool,
} from "./prerequisite-pool.js";
import type {
    McpConnectionLease,
    McpDiscoverToolsOptions,
    McpEnsureOptions,
    McpServerConfig,
    McpServerToolSnapshot,
    McpToolBinding,
    McpToolCallOptions,
    McpToolDescriptor,
    SetServersResult,
} from "./type.js";

export {
    McpLeaseReleasedError,
    McpPrerequisitePoolClosedError,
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
 * MCP 路由门面。
 *
 * ── 本轮改动（相对上一版）──────────────────────────────────
 *
 *   1. ✨ `#connectionPool` 的创建**注入 `projectScopedResolver`**：
 *      - 从 catalog 读取 `projectScoped` 字段（是否为 true）；
 *      - 仅当 catalog entry 为 `kind: "local"` 时可能为 true；
 *      - 其它情况（catalog 缺失 / web / 字段未设置）→ false；
 *      - 该 resolver 结果在连接池内部 per-serverId 缓存，配置变更 / 删除
 *        时自动清缓存。
 *
 *   2. 其它行为（配置 / 生命周期 / catalog 查询 / ensureServer /
 *      ensureTool / syncAllTools / getServiceStats / getProcessStats）
 *      完全不变。
 *
 * ── 能力契约 ──────────────────────────────────────────────
 *
 * 能力契约见 `./api.ts` 的 `McpRouteService`：
 * 上层建议依赖接口 + `appLife.mcpRoute` 注入位，避免为了拿到 MCP
 * 能力而直接 import 本模块（从而把 `connection / prerequisite-pool /
 * notify` 等重量级依赖一并拉入依赖图）。
 *
 * - 配置管理（不连接）：init / setServers / upsertServer / removeServer
 * - 显式发现（连接）：discoverTools
 * - 真实调用（惰性连接）：acquire / callTool
 * - 自动配置（catalog / 凭证 / 安装）：ensureServer / ensureTool
 * - catalog 查询：listCatalog / getCatalog
 * - 工具目录全量修复：syncAllTools
 * - 运行时统计：getServiceStats（连接）/ getProcessStats（前置进程）
 * - 生命周期：close / listServerTools
 *
 * 与 `tooldb` 的协作由 `$libs/mcp-sync`（即 `./sync.ts`）编排，本层
 * 不静态依赖 tooldb。
 *
 * 惰性创建运行池（模块求值期不实例化 PrerequisitePool / McpConnectionPool），
 * 首次使用（init / acquire / getStats ...）时才创建。
 */

export class McpRoute implements McpRouteService {
    #prerequisitePool?: PrerequisitePool;
    #pool?: McpConnectionPool;

    constructor() {
        appLife.beforeQuit.tapPromise("McpRoute", () => this.close());
    }

    /** 惰性创建共享的前置进程池（连接池与统计接口共用）。 */
    get #processPool(): PrerequisitePool {
        return (this.#prerequisitePool ??= new PrerequisitePool());
    }

    /**
     * 惰性创建连接池，并注入共享前置进程池与 `projectScopedResolver`。
     *
     * ✨ 本轮新增 `projectScopedResolver`：决定某 server 是否按当前项目 cwd
     * 隔离实例。
     *
     * 语义：
     *   - 从 catalog 读 `projectScoped` 字段；
     *   - 仅 `kind: "local"` 且 `projectScoped === true` 时返回 true；
     *   - catalog 缺失（entry 为 undefined）→ false（保持旧行为）；
     *   - catalog 变更后的缓存刷新由连接层在 `upsertServer` / `removeServer`
     *     时启动（本函数不需要感知）；
     *   - 注：连接池内部会再做一层"仅对本地 server 调用 resolver"的过滤，
     *     所以即使本函数返回 true 也不会污染 web server —— 但为了更早
     *     短路，catalog lookup 之前还是加一个 `kind === "local"` 判断。
     */
    get #connectionPool(): McpConnectionPool {
        return (this.#pool ??= new McpConnectionPool({
            prerequisitePool: this.#processPool,
            projectScopedResolver: async (serverId) => {
                const entry = await getCatalogEntry(serverId);
                if (!entry) return false;
                if (entry.kind !== "local") return false;
                return entry.projectScoped === true;
            },
        }));
    }

    // ── 配置 / 生命周期 ──────────────────────────────────────

    init(servers: McpServerConfig[] = []): Promise<SetServersResult> {
        return this.#connectionPool.init(servers);
    }

    setServers(servers: McpServerConfig[]): Promise<SetServersResult> {
        return this.#connectionPool.setServers(servers);
    }

    upsertServer(cfg: McpServerConfig): Promise<{ changed: boolean }> {
        return this.#connectionPool.upsertServer(cfg);
    }

    removeServer(serverId: string): Promise<void> {
        return this.#connectionPool.removeServer(serverId);
    }

    discoverTools(
        serverId: string,
        options?: McpDiscoverToolsOptions,
    ): Promise<McpToolDescriptor[]> {
        return this.#connectionPool.discoverTools(serverId, options);
    }

    acquire(serverId: string): Promise<McpConnectionLease> {
        return this.#connectionPool.acquire(serverId);
    }

    callTool(
        serverId: string,
        toolName: string,
        args: unknown,
        options?: McpToolCallOptions,
    ): Promise<unknown> {
        return this.#connectionPool.callTool(
            serverId,
            toolName,
            args,
            options,
        );
    }

    listServerTools(): Promise<McpServerToolSnapshot[]> {
        return this.#connectionPool.listServerTools();
    }

    getServiceStats(): McpServiceStats {
        return this.#connectionPool.getStats();
    }

    getProcessStats(): McpProcessPoolStats {
        return this.#processPool.getStats();
    }

    async syncAllTools(): Promise<{ failed: string[] }> {
        const { syncAllMcpToolsFromConfig } = await import("./sync.js");
        return syncAllMcpToolsFromConfig(this);
    }

    async close(): Promise<void> {
        const pool = this.#pool;
        if (pool) {
            try {
                await pool.close();
            } catch (e) {
                Logger.warn(`[MCP] 关闭连接池异常:`, e);
            }
        }

        const processPool = this.#prerequisitePool;
        if (processPool) {
            try {
                await processPool.close();
            } catch (e) {
                Logger.warn(`[MCP] 关闭前置进程池异常:`, e);
            }
        }
    }

    // ── catalog：预置 MCP 服务查询 ───────────────────────────

    async listCatalog(): Promise<CatalogEntry[]> {
        return listCatalogEntries();
    }

    async getCatalog(id: string): Promise<CatalogEntry | undefined> {
        return getCatalogEntry(id);
    }

    // ── 自动配置：catalog → 就绪 ─────────────────────────────

    async ensureServer(
        serverId: string,
        options?: McpEnsureOptions,
    ): Promise<void> {
        const { ensureMcpServer } = await import("./ensure.js");
        return ensureMcpServer(serverId, options);
    }

    async ensureTool(
        identifier: string,
        options?: McpEnsureOptions,
    ): Promise<McpToolBinding | null> {
        const { ensureMcpToolByIdentifier } = await import("./ensure.js");
        return ensureMcpToolByIdentifier(identifier, options);
    }
}