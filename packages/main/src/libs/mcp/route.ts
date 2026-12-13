// packages/main/src/libs/mcp/route.ts
import { appLife } from "$libs/utils/tapable/applife.js";
import type {
    McpProcessPoolStats,
    McpServiceStats
} from "$types/shared/mcp.js";
import Logger from "electron-log/main.js";
import type { CatalogEntry } from "./catalog/index.js";
import { getCatalogEntry, listCatalogEntries } from "./catalog/store.js";
import { McpConnectionPool } from "./connection.js";
import {
    PrerequisitePool,
} from "./prerequisite-pool.js";
import type {
    McpConnectionLease,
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
 * - 配置管理（不连接）：init / setServers / upsertServer / removeServer
 * - 显式发现（连接）：discoverTools
 * - 真实调用（惰性连接）：acquire / callTool
 * - 自动配置（catalog / 凭证 / 安装）：ensureServer / ensureTool
 * - catalog 查询：listCatalog / getCatalog
 * - 运行时统计：
 *     - `getServiceStats`（连接维度，`mcp-service`）；
 *     - `getProcessStats`（前置进程维度，`mcp-process`）。
 * - 生命周期：close / listServerTools
 *
 * 与 `tooldb` 的协作由 `$libs/mcp-sync` 编排，本层不依赖 tooldb。
 *
 * 与通知（`notify.ts`）的边界：
 *   - 状态广播（`mcp-service` / `mcp-process`）与 warning toast 均由
 *     `notify.ts` **直接消费**；连接池与前置进程池内部引用它，
 *     本门面不再挂 `#onPoolEvent`；
 *   - 构造时注册 `appLife.beforeQuit`：应用退出时先关连接池、
 *     再关前置进程池，保证清理顺序。
 *
 * 为什么不做单例/全局状态：
 *   - `mcpRoute = globalThis` 已有；本类不持有额外模块级单例，
 *     便于测试时自建实例。
 */

const LIFECYCLE_HOOKED = Symbol.for(
    "unigen.mcpRoute.lifecycleHooked",
);

export class McpRoute {
    readonly #prerequisitePool: PrerequisitePool;
    readonly #pool: McpConnectionPool;

    constructor() {
        this.#prerequisitePool = new PrerequisitePool();
        this.#pool = new McpConnectionPool({
            prerequisitePool: this.#prerequisitePool,
        });

        const self = this as unknown as Record<symbol, boolean>;
        if (!self[LIFECYCLE_HOOKED]) {
            self[LIFECYCLE_HOOKED] = true;
            appLife.beforeQuit.tapPromise("McpRoute", () => this.close());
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
     * 连接维度统计。
     *
     * 用途：renderer 首次挂载 / 重新挂载时同步初始基线。
     * 广播 `mcp-service` 覆盖「增量变化」；本方法覆盖「全量基线」。
     */
    getServiceStats(): McpServiceStats {
        return this.#pool.getStats();
    }

    /**
     * 前置进程维度统计。
     *
     * 与 `getServiceStats` 互补：连接池只反映「谁在用」，本方法
     * 反映「本机实际跑了几个前置进程 / 每个进程的 PID 与引用计数」。
     *
     * 用途：renderer 状态条 / 详情面板；与 `mcp-process` 广播配合。
     */
    getProcessStats(): McpProcessPoolStats {
        return this.#prerequisitePool.getStats();
    }

    /**
     * 应用退出前的清理：
     *   1. 关闭连接池（触发所有 Entry 的 `#closeEntry`，
     *      关闭 MCP 客户端、释放前置租约）；
     *   2. 关闭前置进程池（终止任何残留进程，即便引用未归零）。
     *
     * 先关连接池后关进程池的顺序是**有意的**：避免先停前置进程
     * 导致 MCP 客户端被动超时。
     */
    async close(): Promise<void> {
        try {
            await this.#pool.close();
        } catch (e) {
            Logger.warn(`[MCP] 关闭连接池异常:`, e);
        }
        try {
            await this.#prerequisitePool.close();
        } catch (e) {
            Logger.warn(`[MCP] 关闭前置进程池异常:`, e);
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