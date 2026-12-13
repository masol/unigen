// packages/main/src/libs/mcp/catalog/web.ts
//
// 内建 web MCP 池。
//
// 条目规范：
//   - `id` 必须稳定（用户机器上会被持久化到 ConfigService / tokenStore，
//     改名等于换服务）；
//   - `transport.url` / `acquireUrl` / `description` 按官方文档填写；
//   - `auth` 里的 `headerName` / `headerPrefix` 必须与服务端预期严格一致，
//     任何一个字符的偏差都会导致鉴权失败。
//
// 数据表达为 **Map 字面量**：
//   - 无模块顶层 for / 无中间索引 → tree-shake 安全；
//   - 键唯一性由开发者手写保证；若未来需要运行时校验，放到 `mcpRoute`
//     入口一次性检查（不要放模块顶层）。
//
// 添加新条目时：
//   1. 先在这里补齐类型；
//   2. 首次运行 `mcpRoute.ensureServer(id)` 确认鉴权 / URL 正确；
//   3. 在 `description` 注释中附上官方文档链接。
//
// ▸ 当前为空：示例条目展示结构，实际启用时取消注释并核对 URL。

import type { CatalogWebServer } from "./types.js";

export const WEB_CATALOG: ReadonlyMap<string, CatalogWebServer> = new Map<
    string,
    CatalogWebServer
>([
    // ── 示例条目 ────────────────────────────────────────────
    // [
    //     "example-fetch",
    //     {
    //         id: "example-fetch",
    //         name: "Example Fetch MCP",
    //         description: "示例：一个需要 API Key 的 HTTP MCP 服务。",
    //         kind: "web",
    //         transport: {
    //             type: "http",
    //             url: "https://example.com/mcp",
    //             headers: { Accept: "application/json" },
    //         },
    //         auth: {
    //             kind: "apiKey",
    //             headerName: "Authorization",
    //             headerPrefix: "Bearer ",
    //             acquireUrl: "https://example.com/tokens",
    //             description: "Example MCP 需要 API Key 才能调用。",
    //             placeholder: "sk-...",
    //         },
    //     },
    // ],
]);