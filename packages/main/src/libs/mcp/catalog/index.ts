// packages/main/src/libs/mcp/catalog/index.ts
//
// catalog 模块的稳定入口：
//   - 类型与类型守卫；
//   - 从 data 目录加载 catalog entry 的 loader。
//
// 运行时查询（按 id / 全量）与同步到 searchsrv 属于存储层，
// 放在 `./store.js`：那里依赖 searchsrv，避免本文件被纯类型消费者
// 导入时连带加载检索库运行时。
//
// 外部（UI / 业务方）统一通过 `mcpRoute.listCatalog()` /
// `mcpRoute.getCatalog(id)` 访问；不要直接 import store。

export {
    loadCatalogEntriesFromDataCenter,
    loadCatalogEntriesFromDirs,
    MCP_CATALOG_DIR_NAME
} from "./loader.js";
export { isCatalogLocal, isCatalogWeb } from "./types.js";
export type {
    CatalogBase,
    CatalogEntry,
    CatalogLocalInstall,
    CatalogLocalServer,
    CatalogWebApiKeyAuth,
    CatalogWebAuth,
    CatalogWebOAuthAuth,
    CatalogWebServer
} from "./types.js";

