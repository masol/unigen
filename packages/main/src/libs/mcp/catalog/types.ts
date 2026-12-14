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
    /** 稳定 id；即 MCP serverId，也用于 `mcp:<id>:<tool>` 中的 id 段。 */
    id: string;
    /** 人类可读名。 */
    name: string;
    /** 简短描述（可展示在 UI）。 */
    description?: string;
    /**
     * 支持的操作系统平台白名单（`NodeJS.Platform` 值）。
     *
     * - `undefined` / `[]`  → **不限平台**（所有平台支持）；
     * - 非空               → 严格的**白名单**：只有 `process.platform` 在
     *                        列表中才保留。
     *
     * 过滤点：`loader.ts` 加载时。不通过的条目会被 warn 并跳过，
     * 既不写入 searchsrv，也不会被 `ensure` 看到。
     *
     * **收录式语义**（而非"排除式"）：
     *   - 排除式（"!win32"）在多值组合时语义歧义（任一排斥 vs 全部排斥）；
     *   - 白名单只有一种解读，且 JSON 里更容易写。
     *   需要"排除某平台"时，白名单列出其余平台即可。
     */
    platforms?: readonly NodeJS.Platform[];
}

/** API Key 型鉴权。 */
export interface CatalogWebApiKeyAuth {
    kind: "apiKey";
    /** 目标头名，如 `Authorization`。当前仅支持 header 注入。 */
    headerName: string;
    /** 值前缀（如 `Bearer ` / `token ` / 空）。 */
    headerPrefix?: string;
    /** 用户获取凭证的 URL。 */
    acquireUrl: string;
    /** 展示给用户看的用途说明（不含敏感信息）。 */
    description: string;
    /** 输入框提示（如 `sk-...`）。 */
    placeholder?: string;
}

/** OAuth 型鉴权（占位；UI 侧实现后补全授权流程）。 */
export interface CatalogWebOAuthAuth {
    kind: "oauth";
    /** 用户授权入口 URL。 */
    acquireUrl: string;
    /** 展示给用户看的用途说明。 */
    description: string;
}

export type CatalogWebAuth = CatalogWebApiKeyAuth | CatalogWebOAuthAuth;

/** Web（HTTP/SSE）型 server。 */
export interface CatalogWebServer extends CatalogBase {
    kind: "web";
    transport: {
        type: "http" | "sse";
        url: string;
        /** 静态头（如 `Accept`）；动态头（auth）在运行时注入。 */
        headers?: Record<string, string>;
    };
    auth?: CatalogWebAuth;
}

/**
 * 本地型 server 的安装目标。
 *
 * 三种形态：
 *   - `via: "package"`：引用**外部 PackageSpec**（`<userData>/packages/<id>.json`）。
 *     适合多 server 共享同一个包（如两个 server 都用 `uv` 装的某工具）。
 *   - `via: "toolspec"`：走 `coderuntime`（归档下载 / 解压 / 验证），
 *     适合 C++ 二进制类（如 `ffmpeg` / `aria2` / `bash`）。
 *   - `via: "manager"`：**内联** manager 信息——把 PackageSpec 的
 *     四要素直接写进 catalog；`PackageManager` 通过
 *     `ensureWithSpec()` 直接接受运行时构造的对象，**不落盘**。
 *     推荐给"一 server 一包"的绝大多数场景（Playwright / Sequential
 *     Thinking / Windows-MCP 等）。
 */
export type CatalogLocalInstall =
    | {
        /** 通过 `PackageSpec` 文件安装。 */
        via: "package";
        /** 传 `PackageManager.ensure(<id>)`；需要 `<id>.json` 存在。 */
        packageId: string;
    }
    | {
        /** 通过 `CodeRuntimeManager` 安装（归档下载的 toolspec）。 */
        via: "toolspec";
        /** 传 `appLife.coderuntime.ensureEngine(<id>)`。 */
        toolspecId: string;
    }
    | {
        /** 内联 manager 信息；`PackageManager.ensureWithSpec(...)`。 */
        via: "manager";
        /** 包管理器；决定 install / uninstall / probe 的实际命令。 */
        manager: "uv" | "npm";
        /** 传给 `manager install <package>` 的包名 / spec 字符串。 */
        package: string;
        /**
         * 安装后用于启动的可执行文件名（不带路径）。
         *
         * 由管理器负责解析为 `<pkgRoot>/bin/<executable>` 之类的绝对路径。
         * 注意：**不是**绝对路径；不允许 `..` 越界。
         */
        executable: string;
    };

/** 本地型（stdio）server。 */
export interface CatalogLocalServer extends CatalogBase {
    kind: "local";
    /** 安装目标。 */
    install: CatalogLocalInstall;
    /** 启动参数（不含 executable；executable 由安装结果决定）。 */
    argvTemplate?: string[];
    /** 静态环境变量。 */
    env?: Record<string, string>;
    /** 工作目录；缺省 = 安装结果推荐的 cwd。 */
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