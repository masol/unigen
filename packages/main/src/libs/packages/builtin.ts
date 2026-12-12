// packages/main/src/libs/packages/builtin.ts
//
// 内建（预置）软件定义。
//
// 当 `ensure(id)` 的 id 不在外部 `packages/*.json` 中时，管理器会回退到这份
// 硬编码表。外部定义同 id 时优先使用外部定义（允许用户覆盖预置项）。
//
// 这里只放“管理器 + 包名 + 入口”四要素，不写安装路径 / 版本 / 状态。

import type { PackageSpec } from "./types.js";

export const BUILTIN_PACKAGE_SPECS: Record<string, PackageSpec> = {
    jq: {
        id: "jq",
        name: "jq",
        manager: "uv",
        package: "jq",
        executable: "jq",
        description: "命令行 JSON 处理器。",
    },
    ruff: {
        id: "ruff",
        name: "Ruff",
        manager: "uv",
        package: "ruff",
        executable: "ruff",
        description: "极快的 Python linter / formatter。",
    },
    tsx: {
        id: "tsx",
        name: "tsx",
        manager: "npm",
        package: "tsx",
        executable: "tsx",
        description: "Node.js 的 TypeScript 执行器。",
    },
    prettier: {
        id: "prettier",
        name: "Prettier",
        manager: "npm",
        package: "prettier",
        executable: "prettier",
        description: "代码格式化工具。",
    },
};