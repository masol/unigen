// packages/main/src/libs/mcp/catalog/local.ts
//
// 内建 local（stdio）MCP 池。
//
// 条目只声明"如何安装 + 如何启动"；具体安装细节（uv 镜像、npm registry、
// 解压后位置、ffmpeg 版本等）由 coderuntime / packages 各自管理，catalog 不重复。
//
// 数据表达为 **Map 字面量**：
//   - 无模块顶层 for / 无中间索引 → tree-shake 安全；
//   - 键唯一性由开发者手写保证。
//
// 添加新条目时：
//   1. install 选择 `via: "package"` 或 `via: "toolspec"`（互斥）；
//   2. `argvTemplate` 只写"executable 之后的参数"；
//   3. 在 `description` 注释中附上官方文档链接。
//
// ▸ 当前为空：示例条目展示结构，实际启用时核对参数。

import type { CatalogLocalServer } from "./types.js";

export const LOCAL_CATALOG: ReadonlyMap<string, CatalogLocalServer> = new Map<
    string,
    CatalogLocalServer
>([
    // ── 示例：通过 npm 安装的官方 server ──────────────────────
    // [
    //     "example-filesystem",
    //     {
    //         id: "example-filesystem",
    //         name: "Example Filesystem MCP",
    //         description: "示例：npm 安装的 stdio MCP。",
    //         kind: "local",
    //         install: { via: "package", packageId: "example-filesystem" },
    //         argvTemplate: ["--root", "."],
    //     },
    // ],
    //
    // ── 示例：通过 toolspec 安装的本地工具 ────────────────────
    // [
    //     "example-playwright",
    //     {
    //         id: "example-playwright",
    //         name: "Example Playwright MCP",
    //         description: "示例：toolspec 归档安装的 stdio MCP。",
    //         kind: "local",
    //         install: { via: "toolspec", toolspecId: "playwright" },
    //         argvTemplate: ["mcp", "--port", "0"],
    //     },
    // ],
]);