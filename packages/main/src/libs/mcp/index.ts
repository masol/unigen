// packages/main/src/libs/mcp/index.ts
export {
    closeMcpClient,
    connectMcpServer,
    resolveMcpToolDescription,
    testMcpServerConnection
} from "./client.js";
export type { McpClient, McpConnection } from "./client.js";
export { McpConnectionPool } from "./connection.js";
export type { McpConnectionPoolOptions } from "./connection.js";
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
export { McpRoute } from "./route.js";
export { stableStringify } from "./stable.js";
export type {
    McpConnectionLease,
    McpDiscoverToolsOptions,
    McpEnsureOptions,
    McpProcessBroadcastPayload,
    McpProcessCommandInfo,
    McpProcessEventKind,
    McpProcessPoolStats,
    McpServerConfig,
    McpServerToolSnapshot,
    McpServiceBroadcastPayload,
    McpServiceEventKind,
    McpServiceInfo,
    McpServiceStats,
    McpToolBinding,
    McpToolCallOptions,
    McpToolDescriptor,
    SetServersResult
} from "./type.js";
export { wrapMcpTool } from "./wrap.js";
export type { WrapMcpToolArgs } from "./wrap.js";

// ── 前置进程池 ──────────────────────────────────────────────
export { PrerequisitePool } from "./prerequisite-pool.js";
export type {
    PrerequisiteLease,
    PrerequisitePoolEvent,
    PrerequisitePoolEventKind,
    PrerequisitePoolOptions
} from "./prerequisite-pool.js";
export {
    buildPrerequisiteDiagnosis,
    prerequisiteExitedError
} from "./prerequisite.js";
export type { PrerequisiteProcess } from "./prerequisite.js";

// ── 通知（广播 + toast） ─────────────────────────────────────
export {
    broadcastMcpProcess,
    broadcastMcpService,
    notifyMcpWarning
} from "./notify.js";

// ── 自动配置：ensure / catalog ───────────────────────────────
export {
    ensureMcpServer,
    ensureMcpToolByIdentifier,
    parseMcpIdentifier
} from "./ensure.js";
export type { ParsedMcpIdentifier } from "./ensure.js";

// catalog：
//   - **数据常量与查询函数**作为 mcp 内部细节，**不**从这里导出；
//     外部统一通过 `mcpRoute.listCatalog()` / `mcpRoute.getCatalog(id)` 使用。
//   - **类型与类型守卫**照常导出：供 UI 侧对 entry 做窄化 / 展示。
export { isCatalogLocal, isCatalogWeb } from "./catalog/index.js";
export type {
    CatalogBase,
    CatalogEntry,
    CatalogLocalInstall,
    CatalogLocalServer,
    CatalogWebApiKeyAuth,
    CatalogWebAuth,
    CatalogWebOAuthAuth,
    CatalogWebServer
} from "./catalog/index.js";

