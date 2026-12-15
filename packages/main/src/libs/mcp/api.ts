// packages/main/src/libs/mcp/api.ts
//
// mcpRoute 的对外能力契约。
//
// 为什么需要这一层：
//   - `McpRoute` 是一个具体类（惰性池、生命周期 hook、单例 wrapper 都在里面）。
//     直接 import `mcp/route.js` 会连带拉入 `connection.ts` /
//     `prerequisite-pool.ts` / `notify.ts` 等重量级依赖，形成
//     `xxx → mcp/route → ... → xxx` 的隐式循环；
//   - 把「需要什么能力」与「怎么实现」分离后，上层只需依赖本接口 +
//     `appLife.mcpRoute` 注入位，即可在不触碰 `mcp/route.js` 的前提下拿
//     到完整能力，从而切断循环；
//   - 未来若有多套 mcp 实现（本地 mock / 远端聚合 / 测试替身），可统一
//     通过 `appLife.setMcpRoute(service)` 装配，无需改调用方。
//
// 本文件**纯类型**：运行时零依赖。任何对本文件的 import 都应使用
// `import type`，避免诱使打包器把类型层的依赖图谱当真。

import type { McpProcessPoolStats, McpServiceStats } from "$types/shared/mcp.js";
import type { CatalogEntry } from "./catalog/types.js";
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

/**
 * MCP 路由门面的对外契约。
 *
 * 与 `McpRoute` 的公开方法一一对应；`McpRoute` 通过
 * `implements McpRouteService` 做结构校验，实现方不应绕过接口直接
 * 暴露额外能力。
 *
 * 装配与生命周期约定：
 *   - 使用方只在「配置 / 查询 / 调用」维度依赖本接口；
 *   - 退出清理（`close()`）由具体实现（`McpRoute` 的构造函数）注册到
 *     `appLife.beforeQuit`，**使用方无需主动调用**；
 *   - 装配器负责把实现注入 `appLife.setMcpRoute(service)`；当前主流装配
 *     路径是 `mcp/route.js` 导出的 `mcpRoute` 单例。
 */
export interface McpRouteService {
    // ── 配置 / 生命周期 ──────────────────────────────────────
    /** 首次初始化：以给定配置建立连接池基线。 */
    init(servers?: McpServerConfig[]): Promise<SetServersResult>;
    /** 全量对齐：新增 / 变更进 changed，移除 / 禁用进 removed。 */
    setServers(servers: McpServerConfig[]): Promise<SetServersResult>;
    /** 单条新增 / 更新；返回 downstream 是否需要重新同步工具。 */
    upsertServer(cfg: McpServerConfig): Promise<{ changed: boolean }>;
    /** 移除单条配置（同时断开连接、清理下游工具）。 */
    removeServer(serverId: string): Promise<void>;
    /**
     * 显式发现工具：会建立连接，与惰性调用无关。
     *
     * `options.silent = true` 时，连接失败**不**触发 warning toast，
     * 但异常仍会抛出（供 ensure 侧走"收集凭证 + 重试"流程）。
     */
    discoverTools(
        serverId: string,
        options?: McpDiscoverToolsOptions,
    ): Promise<McpToolDescriptor[]>;
    /** 获取一个连接租约；调用方必须在 finally 中 release()。 */
    acquire(serverId: string): Promise<McpConnectionLease>;
    /** 便捷调用：内部 acquire / call / release，失败同样释放租约。 */
    callTool(
        serverId: string,
        toolName: string,
        args: unknown,
        options?: McpToolCallOptions,
    ): Promise<unknown>;
    /** 枚举当前已连接 server 的工具快照（供 tooldb 侧对账）。 */
    listServerTools(): Promise<McpServerToolSnapshot[]>;

    // ── 工具目录全量修复 ────────────────────────────────────
    /**
     * 全量同步：以当前配置为准，重新 discover 所有 enabled server
     * 并写入 tooldb。
     *
     * 用途：
     *   - **修复**同步到一半崩溃、tooldb 被清空、长时间离线等极端场景；
     *   - **排查**主动校验工具目录与当前 catalog 是否一致；
     *   - **不**是启动期自动动作 —— 启动期走 `bootMcpTools`，
     *     启动期只对"元数据缺失"的 server 做一次补齐（见 sync.ts）。
     *
     * 语义：
     *   - 清理 tooldb 中配置已删除 / 禁用的 server 元数据；
     *   - 对全部 enabled server 逐个 discover + `replaceMcpServerTools`；
     *   - 失败隔离，返回 `{ failed: string[] }`（不抛错）。
     *
     * 幂等：可反复调用；未变化的 server 走 `replaceMcpServerTools` 的空
     * diff 路径（不产生无用 IO）。
     */
    syncAllTools(): Promise<{ failed: string[] }>;

    // ── 运行时统计 ──────────────────────────────────────────
    /** 连接维度：谁在用 MCP（`mcp-service` 广播的基线）。 */
    getServiceStats(): McpServiceStats;
    /** 前置进程维度：本机实际起了几个前置进程（`mcp-process` 的基线）。 */
    getProcessStats(): McpProcessPoolStats;

    // ── catalog：预置 MCP 服务查询 ──────────────────────────
    /** 列出内建 catalog；纯静态元数据，不触达网络。 */
    listCatalog(): Promise<CatalogEntry[]>;
    /** 按 id 查询 catalog 条目；不存在时返回 undefined。 */
    getCatalog(id: string): Promise<CatalogEntry | undefined>;

    // ── 自动配置：catalog → 就绪 ────────────────────────────
    /** 幂等确保某个 server 就绪（配置 / 安装 / 启用三步合一）。 */
    ensureServer(serverId: string, options?: McpEnsureOptions): Promise<void>;
    /**
     * 幂等确保某个 identifier 就绪并返回可直接使用的工具绑定。
     *
     * 语义与 `McpRoute.ensureTool` 完全一致：
     *   - `mcp::<sid>::<name>` / `mcp:<sid>:<name>` → 单工具 binding；
     *   - `mcp:<sid>:*` → 触发全量 ensure 后返回 null（无法表达 "server 全部工具"）；
     *   - 其余简写 / 正则 → 返回 null。
     */
    ensureTool(
        identifier: string,
        options?: McpEnsureOptions,
    ): Promise<McpToolBinding | null>;

    // ── 退出清理 ────────────────────────────────────────────
    /**
     * 关闭连接池 + 前置进程池。
     *
     * 幂等；同一实例多次调用行为一致。使用方无需主动调用，
     * `appLife.beforeQuit` 会做一次收尾。
     */
    close(): Promise<void>;
}