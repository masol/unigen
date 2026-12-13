// packages/main/src/libs/mcp/route.ts
import { appLife } from "$libs/utils/tapable/applife.js";
import type { CatalogEntry } from "./catalog/index.js";
import { getCatalogEntry, listCatalogEntries } from "./catalog/store.js";
import { McpConnectionPool } from "./connection.js";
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
    McpRouteClosedError,
    McpRouteError,
    McpServerDisabledError,
    McpServerNotConfiguredError,
    McpToolNotExecutableError,
    McpToolNotFoundError
} from "./errors.js";

/**
 * MCP 路由门面。
 *
 * - 配置管理（不连接）：init / setServers / upsertServer / removeServer
 * - 显式发现（连接）：discoverTools
 * - 真实调用（惰性连接）：acquire / callTool
 * - 自动配置（catalog / 凭证 / 安装）：ensureServer / ensureTool
 * - catalog 查询：listCatalog / getCatalog（供 UI 展示"可选预置 MCP"）
 * - 生命周期：close / listServerTools
 *
 * 与 tooldb 的协作由 `$libs/mcp-sync` 编排，本层不依赖 tooldb。
 *
 * catalog 数据源：由 `mcp/catalog/store.ts` 从 searchsrv 的 `mcp_catalog`
 * 表读取；`listCatalog` / `getCatalog` 因此为异步方法。UI 侧若为同步调用
 * 需改造为 await。
 *
 * 生命周期：构造时注册 `appLife.beforeQuit`，应用退出时自动 `close()`，
 * 清理所有连接与 idle 计时器。使用 Symbol 标记保证同一实例只注册一次。
 *
 * 标记使用 `Symbol.for` 全局注册：
 * - 只在单个模块副本内有效的话，tree-shake 后可能出现两份模块、
 *   各自持有一份 `Symbol()`，导致同一 McpRoute 实例被重复注册 hook；
 * - `Symbol.for` 让所有副本共享同一 key。
 */
const LIFECYCLE_HOOKED = Symbol.for(
    "unigen.mcpRoute.lifecycleHooked",
);

export class McpRoute {
    readonly #pool: McpConnectionPool;

    constructor() {
        this.#pool = new McpConnectionPool();

        const self = this as unknown as Record<symbol, boolean>;
        if (!self[LIFECYCLE_HOOKED]) {
            self[LIFECYCLE_HOOKED] = true;
            appLife.beforeQuit.tapPromise("McpRoute", () => this.close());
        }
    }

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

    close(): Promise<void> {
        return this.#pool.close();
    }

    // ── catalog：预置 MCP 服务查询 ───────────────────────────

    /**
     * 列出全部内建预置 MCP 服务。
     *
     * 数据源已迁移到 searchsrv 的 `mcp_catalog` 表；
     * searchdb 未就绪时回退到扫描 data 目录。
     *
     * 供 UI 展示"可一键添加的 MCP"清单；同时被 `ensureServer` 使用。
     * 返回新数组快照，调用方可自由排序 / 过滤。
     *
     * **异步**：因为要从 LanceDB 读取；UI 侧调用需 await。
     */
    async listCatalog(): Promise<CatalogEntry[]> {
        return listCatalogEntries();
    }

    /**
     * 按 id 查找内建预置 MCP 服务的条目；不存在返回 undefined。
     *
     * **异步**：因为要从 LanceDB 读取；UI 侧调用需 await。
     */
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
     *
     * 动态 import `./ensure.js` 以避免与 ensure.ts 中静态 import 的
     * `mcpRoute` 形成模块循环。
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