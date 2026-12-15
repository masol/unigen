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
// 【`via: "manager"` 的引入动机】（略，见原注释）
//
// 【`platforms` 的引入动机】（略，见原注释）
//
// 【`CatalogLocalServer.transport` 的引入动机 ✨ 本次新增】
//
//   历史上 catalog 只能表达两种 server：
//     - kind: "web"   → 直接连远端 url（http/sse）；
//     - kind: "local" → 安装一个二进制，作为 stdio MCP server 直连。
//
//   但**第三种形态非常常见**：本地安装一个二进制，运行后由它
//   **监听**一个 http / sse 端口，MCP 客户端再通过 url 连过去。
//   典型的：
//     - 本地 Node 起的 `mcp-proxy` / 各类"stdio ↔ http 桥"；
//     - 本地 Python MCP server 自带 SSE endpoint；
//     - 需要暴露 Web UI 给用户的 server（例如 websearch / 浏览器驱动）。
//
//   这类 server 的 **install 语义与 local 完全相同**（要装 npm/pip 包），
//   但 **连接语义与 web 相同**（走 http/sse url + headers）。
//   因此本类型新增可选的 `transport`：
//
//     - 缺省 → 按 stdio 处理（**完全向后兼容**，所有旧 catalog 无影响）；
//     - 显式 `type: "http" | "sse"` → 安装后**作为前置进程启动**，
//       通过该 url 连接；
//     - `executable` / `executableMap` 解析出的路径 + `argvTemplate`
//       会被组装成 `transport.prerequisiteCommand`，由 `PrerequisitePool`
//       管理生命周期；
//     - `auth` 与 web 共用同一套结构，走 `resolveApiKey` /
//       `askSecret`，将结果注入 `headers`。
//
//   为什么不新加一种 `kind`（例如 `kind: "sidecar"`）：
//     - `isCatalogLocal()` 已被 UI / ensure / selfHeal 广泛依赖；
//     - 加新的 kind 会波及所有 discriminated union 使用点；
//     - 而"安装后连 url"本质仍是 local（需要本地安装、本地启动），
//       只是 **连接方式** 不同，用可选字段更贴合语义。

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
 * ── `via: "manager"` 的可执行文件名解析顺序 ──（略，见原注释）
 *
 * ── 与 `transport` 的关系 ✨ ──
 *
 *   - `executable` 仅声明"可执行文件名"，**不声明它跑 stdio 还是 http**；
 *   - 具体形态由 `CatalogLocalServer.transport` 决定：
 *       - 未声明 transport → stdio（exec 直接 spawn 走 stdio 连接）；
 *       - 声明 transport.type = "http"|"sse" → 该可执行文件**被作为
 *         前置进程**启动，通过 transport.url 连接。
 *   - **同一份 install 声明可以被两种形态复用**，无需改 catalog schema
 *     分叉整体结构。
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
         * 未命中的平台回退到 `executable`（再回退到"基础 + 后缀"启发式）。
         */
        executableMap?: CatalogLocalExecutableMap;
    };

/**
 * ✨ 本地 server 的"非 stdio"连接方式。
 *
 * 语义：
 *   - 安装按 `install` 完成；
 *   - 启动时**先**用 `install` 解析出的可执行文件起一个前置进程
 *     （命令 + `argvTemplate` + `env` + `cwd`），交给 `PrerequisitePool`
 *     管理；
 *   - 前置进程就绪后，MCP 客户端连接 `url`；
 *   - `headers` 与 `auth` 的结果合并进 `McpServerConfig.transport.headers`。
 *
 * 组合规则（与 `PrerequisitePool` 的现有实现完全对齐）：
 *   - `prerequisiteCommand` 由 `ensure.ts` 组装
 *     (`<executablePath> + ' ' + argvTemplate.join(' ')`)，shell 由
 *     `launchPrerequisite` 的 `shell: true` 处理；
 *   - `env` 同时作用于前置进程与 MCP 连接（与现有 http/sse 的
 *     `transport.env` 语义一致：`prerequisite.ts` 会把它传给 spawn，
 *     `McpServerConfig.transport.env` 也会带着走）；
 *   - `cwd` 只对前置进程生效（stdio server 的 cwd 语义）。
 */
export interface CatalogLocalHttpTransport {
    /** 连接类型；**必须**显式给出，不给 = stdio。 */
    type: "http" | "sse";
    /** 前置进程就绪后连接的地址。允许 `${PORT}` 之类占位符（不在此展开）。 */
    url: string;
    /** 静态请求头；与 `auth` 解析结果合并。 */
    headers?: Record<string, string>;
    /** 鉴权声明；与 web 共用，用户首次连接时走 `askSecret`。 */
    auth?: CatalogWebAuth;
}

export interface CatalogLocalServer extends CatalogBase {
    kind: "local";
    install: CatalogLocalInstall;

    /**
     * 前置进程参数模板；仅在使用 `transport`（http/sse）时作为
     * `prerequisiteCommand` 的一部分参与执行；stdio 模式下作为
     * `transport.args`。
     */
    argvTemplate?: string[];
    env?: Record<string, string>;
    cwd?: string;

    /**
     * ✨ 非 stdio 连接声明。缺省 = stdio（旧行为）。
     *
     * 设置后：
     *   - install 阶段不变（仍安装 executable）；
     *   - runtime 阶段起前置进程 + 连 url；
     *   - `auth` 会在 ensure 阶段被消费（弹窗 → tokenStore → headers）。
     */
    transport?: CatalogLocalHttpTransport;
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

/**
 * ✨ 便捷判定：本地 server 是否为"前置进程 + http/sse"模式。
 *
 * 用途：
 *   - UI 展示"该 server 暴露 URL"；
 *   - `ensure.ts` 的分流；
 *   - 未来若需要按模式分别构建 headers / args 时单点调用。
 */
export function isCatalogLocalHttp(
    entry: CatalogEntry,
): entry is CatalogLocalServer & { transport: CatalogLocalHttpTransport } {
    return (
        entry.kind === "local" &&
        !!entry.transport &&
        (entry.transport.type === "http" || entry.transport.type === "sse")
    );
}