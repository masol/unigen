// packages/main/src/libs/mcp/catalog/types.ts
//
// MCP 自动配置"内建池"的类型定义。
//
// 设计原则：
//   - 只描述"服务是什么"（web / local）、"如何构建配置"（transport 模板、
//     凭证需求、安装目标），不描述"如何安装"（那是 coderuntime / packages
//     的职责）；
//   - 凭证不在这里出现（不写死 token），由 auth 描述"需要什么、去哪获取"；
//   - 单一真源：catalog 是静态的、只读的；运行时状态一律走 ConfigService /
//     tokenStore / coderuntime / packages 的状态。
//
// 【`via: "manager"` 的引入动机】
//   历史上 local server 的安装必须走 `via: "package"` → `PackageSpec`
//   外部文件（`<userData>/packages/<id>.json`）。但 MCP catalog 条目
//   与 PackageSpec 在语义上高度重叠（都是"装什么工具，怎么探测它"），
//   导致双写与分发负担。
//
//   本次将 PackageSpec 的**最小必要字段**前移到 catalog entry 本身：
//     - manager   （uv / npm）
//     - package   （实际安装目标，如 `@playwright/mcp`）
//     - executable（入口文件名，如 `mcp-server-playwright`）
//   底层的 `PackageManager` 通过 `ensureWithSpec()` 直接接受运行时构造的
//   PackageSpec 对象，**不落盘**，因此：
//     - 无状态：进程重启后无残留 JSON；
//     - 单一真源：改 catalog JSON 即生效，无需同步 packsgespec；
//     - 可组合：`via: "package"` 仍保留（兼容老的 catalog / 多 server
//       共享同一个 PackageSpec）。
//
// 【`platforms` 的引入动机】
//   部分 catalog 条目只在特定平台可用（如 `windows-mcp` 只支持 Windows）。
//   若不做过滤，非目标平台上：
//     - 会在 catalog 里显示该条目（误导用户点击）；
//     - 会在 `ensure` 时尝试安装（浪费带宽 + 用户时间），装完大概率
//       启动失败（缺 pywin32 / 特定系统调用）；
//     - 会在 searchsrv 里被检索到并推荐给 AI（工具调用失败）。
//
//   因此 `CatalogBase` 提供 `platforms?: readonly NodeJS.Platform[]`：
//     - 缺省 / 空数组 → 视为"所有平台支持"（避免用户手误写 `[]` 就
//       把条目过滤没了）；
//     - 非空 → 严格的**白名单**（收录式），只有 `process.platform`
//       在列表中才保留。
//
//   **过滤点只在 `loader.ts`**：
//     - 加载后立即丢弃不支持的条目 → 后续 `store.ts` / `ensure.ts` /
//       UI 都看不到；
//     - 因此 `store.ts` / `ensure.ts` **无需**感知 `platforms` 字段；
//     - 若从"曾经支持的平台"换到"当前不支持的平台"，`store.ts` 的
//       增量 diff 会自然把该条目从 LanceDB 中删除（"不在 incoming
//       → 入 toDelete"），无需附加改动。

export interface CatalogBase {
    id: string;
    name: string;
    description?: string;
    platforms?: readonly NodeJS.Platform[];
}

export interface CatalogWebApiKeyAuth {
    kind: "apiKey";
    headerName: string;
    headerPrefix?: string;
    acquireUrl: string;
    description: string;
    placeholder?: string;
}

export interface CatalogWebOAuthAuth {
    kind: "oauth";
    acquireUrl: string;
    description: string;
}

export type CatalogWebAuth = CatalogWebApiKeyAuth | CatalogWebOAuthAuth;

export interface CatalogWebServer extends CatalogBase {
    kind: "web";
    transport: {
        type: "http" | "sse";
        url: string;
        headers?: Record<string, string>;
    };
    auth?: CatalogWebAuth;
}

/**
 * 本地型 server 的安装目标。
 *
 * ── `via: "manager"` 的可执行文件名解析顺序 ─────────────────
 *
 *   1. `executableMap[process.platform]`（**平台级覆盖**，最高优先级）
 *   2. `executable`（**基础入口**）
 *   3. 基础入口 + 平台后缀（Windows 下 `a` → `a.cmd` / `a.ps1` / `a.bat`；
 *      Linux / macOS 下不生成后缀）
 *   4. 任何一步失败 → 包安装失败 → `PackageManager` 报错
 *
 *   为什么把"后缀回退"放到最后一步？
 *     - 用户如果在 `executableMap` 里显式写了 `win32: "foo.ps1"`，说明他
 *       明确知道这是 PowerShell；不应该再被 `.cmd` 试探干扰。
 *     - 后缀回退是**启发式**：npm 包的 bin 在 Windows 上既可能是
 *       `foo.cmd`（npm 默认 shim）也可能是 `foo.ps1`（PowerShell shim），
 *       甚至用户会写 `foo.bat`；按 `cmd / ps1 / bat` 顺序回退更安全。
 *     - Linux / macOS 下不加后缀：POSIX 不允许可执行文件带伪后缀，
 *       即使 `foo.sh` 存在，`foo` 本身（无后缀）才是正确入口；
 *       若确实要 `foo.sh`，用户必须在 `executableMap.linux` 中显式声明。
 *
 *   为什么 `executable` 保留为**基础字符串**而非映射表？
 *     - 完全向后兼容：所有已发布的 catalog JSON 无需改动；
 *     - 大多数包在所有平台上名字一致（`python` / `npx` / `uv`），
 *       写映射表是噪音；
 *     - 只有少数"Windows 用 .cmd"的包需要覆盖，用可选字段即可。
 */
export type CatalogLocalExecutableMap = Partial<
    Record<NodeJS.Platform, string>
>;

export type CatalogLocalInstall =
    | {
        via: "package";
        packageId: string;
    }
    | {
        via: "toolspec";
        toolspecId: string;
    }
    | {
        /** 内联 manager 信息；`PackageManager.ensureWithSpec(...)`。 */
        via: "manager";
        manager: "uv" | "npm";
        package: string;

        /**
         * 基础入口文件名；不带路径、不含 `..`。
         *
         * - 与 `executableMap` 并存时，作为"未命中平台覆盖"后的默认值；
         * - 与 `executableMap` 都不写时，安装后**必然**失败（缺入口），
         *   属于配置错误，由 `assertCatalogEntry` 在加载期拦截。
         */
        executable: string;

        /**
         * 平台级入口覆盖（**可选**）。
         *
         * 典型的"Linux 用 `a`，Windows 用 `a.ps1`"场景：
         *   ```jsonc
         *   {
         *     "via": "manager",
         *     "manager": "npm",
         *     "package": "@some/tool",
         *     "executable": "tool",
         *         "executableMap": { "win32": "tool.ps1" }
         *   }
         *   ```
         *
         * 未命中的平台回退到 `executable`（再回退到"基础 + 后缀"启发式）。
         */
        executableMap?: CatalogLocalExecutableMap;
    };

export interface CatalogLocalServer extends CatalogBase {
    kind: "local";
    install: CatalogLocalInstall;
    argvTemplate?: string[];
    env?: Record<string, string>;
    cwd?: string;
}

export type CatalogEntry = CatalogWebServer | CatalogLocalServer;

export function isCatalogWeb(entry: CatalogEntry): entry is CatalogWebServer {
    return entry.kind === "web";
}

export function isCatalogLocal(
    entry: CatalogEntry,
): entry is CatalogLocalServer {
    return entry.kind === "local";
}