// packages/main/src/libs/mcp/catalog/index.ts
//
// 内建 MCP 服务池的聚合入口。
//
// 设计要点：
//   - 数据源（WEB_CATALOG / LOCAL_CATALOG）本身就是 `ReadonlyMap`，
//     这里**不做**任何重排 / 二次索引 —— 消除模块顶层副作用，tree-shake 安全；
//   - 查询函数（getCatalogEntry / listCatalogEntries）是纯函数，只做
//     Map.get / spread，无副作用；
//   - **不**在本文件对外暴露数据或查询：外部（UI / 业务方）统一通过
//     `mcpRoute.listCatalog()` / `mcpRoute.getCatalog(id)` 使用 —— 入口
//     收敛到单例上，避免"模块绑定"被 tree-shake 打穿。
//
// 重 id 约定：
//   - 同类型（web/web 或 local/local）重复时，Map 构造后写覆盖先写 —— 由
//     开发者手写保证唯一；
//   - 跨类型（web / local）重复时，`getCatalogEntry` 中 web 优先（确定性）。
//   - 若未来需要 fail-fast，请放到 `McpRoute` 首次访问的 lazy 校验里，
//     不要放模块顶层。

import { LOCAL_CATALOG } from "./local.js";
import type { CatalogEntry } from "./types.js";
import { WEB_CATALOG } from "./web.js";

export { LOCAL_CATALOG } from "./local.js";
export { isCatalogLocal, isCatalogWeb } from "./types.js";
export type {
    CatalogBase, CatalogEntry, CatalogLocalInstall, CatalogLocalServer, CatalogWebApiKeyAuth,
    CatalogWebAuth, CatalogWebOAuthAuth, CatalogWebServer
} from "./types.js";
export { WEB_CATALOG } from "./web.js";

/**
 * 按 id 查找内建条目；不存在返回 undefined。
 *
 * 跨类型同 id 时 web 优先（唯一可预测的行为）。
 * 纯 Map 查找，无副作用，可安全用于任何调用点。
 */
export function getCatalogEntry(id: string): CatalogEntry | undefined {
    return WEB_CATALOG.get(id) ?? LOCAL_CATALOG.get(id);
}

/**
 * 全部内建条目（新数组快照，调用方可自由修改顺序 / 过滤）。
 *
 * 单元素引用仍指向内部对象；如需再防御，调用方自行冻结 / 深拷贝。
 */
export function listCatalogEntries(): CatalogEntry[] {
    return [...WEB_CATALOG.values(), ...LOCAL_CATALOG.values()];
}