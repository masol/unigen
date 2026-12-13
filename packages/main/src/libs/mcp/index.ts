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
    McpRouteClosedError,
    McpRouteError,
    McpServerDisabledError,
    McpServerNotConfiguredError,
    McpToolNotExecutableError,
    McpToolNotFoundError
} from "./errors.js";
export { McpRoute, mcpRoute } from "./route.js";
export { stableStringify } from "./stable.js";
export type {
    McpConnectionLease,
    McpEnsureOptions,
    McpServerConfig,
    McpServerToolSnapshot,
    McpToolBinding,
    McpToolCallOptions,
    McpToolDescriptor,
    SetServersResult
} from "./type.js";
export { wrapMcpTool } from "./wrap.js";
export type { WrapMcpToolArgs } from "./wrap.js";

// ── 自动配置：ensure / catalog ───────────────────────────────
export {
    ensureMcpServer,
    ensureMcpToolByIdentifier,
    parseMcpIdentifier
} from "./ensure.js";
export type { ParsedMcpIdentifier } from "./ensure.js";

// catalog：
//   - **数据常量与查询函数**（WEB_CATALOG / LOCAL_CATALOG /
//     getCatalogEntry / listCatalogEntries）作为 mcp 内部细节，**不**从这里
//     导出：避免外部绕过入口直接绑定模块符号，进而与 tree-shake 打架。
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

