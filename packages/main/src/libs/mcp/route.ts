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
 * - 工具目录全量修复：syncAllTools（用户主动触发，**不**在启动期自动调用）
 * - 运行时统计：
 *     - `getServiceStats`（连接维度，`mcp-service`）；
 *     - `getProcessStats`（前置进程维度，`mcp-process`）。
 * - 生命周期：close / listServerTools
 *
 * 与 `tooldb` 的协作由 `$libs/mcp-sync`（即 `./sync.ts`）编排，本层
 * 不静态依赖 tooldb；`syncAllTools` 走动态 import，运行时零循环。
 *
 * 与通知（`notify.ts`）的边界：
 *   - 状态广播（`mcp-service` / `mcp-process`）与 warning toast 均由
 *     `notify.ts` **直接消费**；连接池与前置进程池内部引用它，
 *     本门面不再挂 `#onPoolEvent`；
 *   - 构造时注册 `appLife.beforeQuit`：应用退出时先关连接池、
 *     再关前置进程池，保证清理顺序。
 *
 * 为什么要「惰性创建运行池」：
 *   模块求值期不实例化 `PrerequisitePool` / `McpConnectionPool`，
 *   首次使用（init / acquire / getStats ...）时才创建。这样即使
 *   未来再次引入跨层循环、导致本模块在 `connection.js` 尚未求值完成
 *   时被执行，构造函数也不会触碰可能仍为 `undefined` 的类绑定
 *   （历史上曾因此报 `McpConnectionPool is not a constructor`）。
 *   真正的循环由 `notify.ts` 的动态 import 消除，这里只是防御性
 *   兜底，不改变任何对外行为。
 *
 * 为什么不做单例/全局状态：
 *   - `mcpRoute = globalThis` 已有；本类不持有额外模块级单例，
 *     便于测试时自建实例。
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

    /** 惰性创建连接池，并注入共享前置进程池。 */
    get #connectionPool(): McpConnectionPool {
        return (this.#pool ??= new McpConnectionPool({
            prerequisitePool: this.#processPool,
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

    /**
     * 连接维度统计。
     *
     * 用途：renderer 首次挂载 / 重新挂载时同步初始基线。
     * 广播 `mcp-service` 覆盖「增量变化」；本方法覆盖「全量基线」。
     */
    getServiceStats(): McpServiceStats {
        return this.#connectionPool.getStats();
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
        return this.#processPool.getStats();
    }

    /**
     * 全量同步：以当前配置为准，重新 discover 全部 enabled server
     * 并写入 tooldb。
     *
     * 用途（**仅用户主动触发**）：
     *   - 修复"同步到一半崩溃 / tooldb 被清空 / 长时间离线"等极端场景；
     *   - 手动校验工具目录与当前 catalog 是否一致。
     *
     * **不**在启动期自动调用：启动期走 `bootMcpTools`，只做**缺失补齐**
     * （详见 `./sync.ts`）。
     *
     * 实现放在 `./sync.js`（`syncAllMcpToolsFromConfig`）；此处使用动态
     * import 的目的：
     *   - `sync.ts` 会调用 `syncMcpToolsToToolDB(...)`，该函数需要 tooldb
     *     （`appLife.globalToolDB`）与 `configService`，属于编排层；
     *   - 静态 import 会形成 `route.ts → sync.ts`，而 `sync.ts` 若还静态
     *     import `mcp/index.js`（历史形态）则形成反向循环；
     *   - 我们同时把 `sync.ts` 的 import 全部改为直连
     *     `./api.js` / `./type.js` / `./stable.js`，反向依赖因此彻底消失；
     *   - 用动态 import 只是防御性一层，防止未来再加 import 时误引入
     *     运行时循环。
     */
    async syncAllTools(): Promise<{ failed: string[] }> {
        const { syncAllMcpToolsFromConfig } = await import("./sync.js");
        return syncAllMcpToolsFromConfig(this);
    }

    /**
     * 应用退出前的清理：
     *   1. 关闭连接池（触发所有 Entry 的 `#closeEntry`，
     *      关闭 MCP 客户端、释放前置租约）；
     *   2. 关闭前置进程池（终止任何残留进程，即便引用未归零）。
     *
     * 先关连接池后关进程池的顺序是**有意的**：避免先停前置进程
     * 导致 MCP 客户端被动超时。
     *
     * 惰性创建语义：从未使用过的池不会在 `close()` 时被凭空创建；
     * 已创建的池保持「已关闭」状态（与旧行为一致，后续调用仍会抛
     * `McpRouteClosedError`），不会被重置为 undefined。
     */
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

// const KEY = Symbol.for("unigen.singleton.mcpRoute");

// // eslint-disable-next-line @typescript-eslint/no-explicit-any
// export const mcpRoute: McpRoute = ((globalThis as any)[KEY] ??=
//     new McpRoute());