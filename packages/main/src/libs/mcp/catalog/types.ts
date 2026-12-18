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
// 【`via: "manager"` 的引入动机】（略）
// 【`platforms` 的引入动机】（略）
// 【`CatalogLocalServer.transport` 的引入动机】（略）
//
// ── 本轮新增 ────────────────────────────────────────────────
//
//   `CatalogLocalServer.projectScoped?: boolean`（**默认 `false`**）：
//
//     决定「本地启动进程型 server」是否要按当前请求的**项目 cwd** 隔离
//     实例。读取位置见 `mcp/connection.ts::#ensureEntry`。
//
//     - **`false`（默认）**：老行为。实例 key 就是 `serverId`；不自动解析
//       项目 cwd；`||cwd||` 占位符（如果有）不替换。
//     - **`true`**：连接层（而非 ensure 层）每次连接 **或** 调用时都会：
//         1. `resolveMcpProjectCwd()` → `project.path ?? task_dir`；
//         2. 将 cwd 加入**实例 key**（`<serverId>@<cwd>`；cwd 缺失时为
//            `<serverId>@(no-cwd)`）；不同项目各自独立启动实例，不混用；
//         3. 若 cwd 存在：替换 `transport.args`（stdio）与
//            `transport.prerequisiteCommand`（http/sse）中的 `||cwd||`，
//            并把 cwd 作为子进程的最优 `transport.cwd`；若 catalog 也写了
//            `cwd`，project cwd **覆盖**它；
//         4. 若 cwd 缺失：**不打断执行**，但通过 `notifyMcpWarning` 发
//            toast 告警（连接池 60s 去重）。
//
//     注意：`projectScoped` 只在**连接层**生效——`ensure` 层仍把
//     `argvTemplate` 原样写入 `transport.args`（保留 `||cwd||` 占位符）。
//     这样同一份 config 可以在不同项目上下文中被多次使用、每次以当前
//     项目 cwd 启动独立实例。
//
//     默认 `false` 保证完全向后兼容现有 catalog JSON。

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

/**
 * ✨ OAuth 鉴权声明。
 *
 * 目标形态：**只提供 issuer**（如 `https://auth.example.com`），
 * 由 UI 侧 OAuth 库按 discovery 标准拿到 authorization / token endpoint。
 */
export interface CatalogWebOAuthAuth {
    kind: "oauth";
    issuer: string;
    acquireUrl: string;
    description: string;
    headerName?: string;
    headerPrefix?: string;
    clientId?: string;
    scopes?: readonly string[];
    resource?: string;
    authorizationParams?: Readonly<Record<string, string>>;
}

export type CatalogWebAuth = CatalogWebApiKeyAuth | CatalogWebOAuthAuth;

/**
 * ✨ web transport 声明。
 *
 * `url` 改为**可选**：缺失时走 askSecrets 收集；`headers` 与 auth 合并
 * 时 auth 优先。
 */
export interface CatalogWebTransport {
    type: "http" | "sse";
    /**
     * 连接地址。允许非绝对形式（含占位符），由 ensure 阶段处理。
     * **可选**：缺失时走 askSecrets 收集（见文件头注释）。
     */
    url?: string;
    /** 静态请求头；与 auth 的注入结果合并（auth 覆盖静态）。 */
    headers?: Record<string, string>;
}

export interface CatalogWebServer extends CatalogBase {
    kind: "web";
    transport: CatalogWebTransport;
    auth?: CatalogWebAuth;
}

/**
 * 本地型 server 的安装目标。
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
        via: "manager";
        manager: "uv" | "npm";
        package: string;
        executable: string;
        executableMap?: CatalogLocalExecutableMap;
    };

/**
 * ✨ 本地 server 的"非 stdio"连接方式。
 */
export interface CatalogLocalHttpTransport {
    type: "http" | "sse";
    url?: string;
    headers?: Record<string, string>;
    auth?: CatalogWebAuth;
}

/**
 * ✨ 本地 server 声明。
 *
 * ── 本轮新增的 `projectScoped`（默认 `false`） ─────────────
 *
 * 决定「本地启动进程型 server」（stdio，或 http/sse 且带 `prerequisiteCommand`）
 * 是否要按**当前请求所属项目的 cwd** 隔离实例。读取位置：`mcp/route.ts` 注入
 * `McpConnectionPool.projectScopedResolver`，由连接层在 #ensureEntry 中按
 * `getCatalogEntry(serverId)` 求值（带 per-serverId 缓存）。
 *
 *   - `false`（**默认**，向后兼容）：实例 key 就是 `serverId`；不自动解析项目 cwd；
 *     `||cwd||` 占位符（如果出现）**不**替换。
 *   - `true`：连接层每次 #ensureEntry 都会：
 *       1. `resolveMcpProjectCwd()` → `project.path ?? task_dir`；
 *       2. 将 cwd 加入**实例 key**（`<serverId>@<cwd>`；cwd 缺失时为
 *          `<serverId>@(no-cwd)`）；不同项目各自独立启动实例，不混用；
 *       3. `transport.args`（stdio）中的 `||cwd||` 替换为当前 cwd；
 *          `transport.prerequisiteCommand`（http/sse）中的 `||cwd||` 替换为当前 cwd；
 *          并把 cwd 作为子进程最优 `transport.cwd`（覆盖 catalog 内的 `cwd`）；
 *       4. 若 cwd 缺失：**不打断执行**，但通过 `notifyMcpWarning` 发 toast 告警
 *          （连接池 60s 去重）。
 *
 *   注意：`projectScoped` 只在**连接层**生效——`ensure.ts` 仍把
 *   `argvTemplate` 原样写入 `transport.args`（保留 `||cwd||` 占位符）。
 *   这样同一份 config 可以在不同项目上下文中被多次使用、每次以当前
 *   项目 cwd 启动独立实例。
 *
 *   默认 `false` 保证完全向后兼容现有 catalog JSON。
 */
export interface CatalogLocalServer extends CatalogBase {
    kind: "local";

    install?: CatalogLocalInstall;

    argvTemplate?: string[];
    env?: Record<string, string>;
    cwd?: string;

    transport?: CatalogLocalHttpTransport;

    /**
     * 子进程环境变量继承模式（**默认 `"inherit"`**）。
     *
     * 语义：
     *   - `"inherit"`（**默认**）：merge `process.env` + `env`（`env` 覆盖同名
     *     键）；当 `env` 为空 / 未声明时返回 `undefined` 让 spawn 走默认继承；
     *   - `"replace"`：**显式 opt-in**，只使用 `env` 字段（Node.js spawn 的
     *     替换语义），不继承 `process.env`。
     */
    envMode?: "replace" | "inherit";

    /**
     * ✨ 是否按当前项目 cwd 隔离实例（见接口头注释）。
     *
     * 缺省 `false` → 保持旧行为。详见文件头"新增 `projectScoped`"。
     */
    projectScoped?: boolean;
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

/**
 * ✨ 便捷判定：本地 server 是否为"完全无安装"的纯 web 形态。
 */
export function isCatalogLocalPureWeb(
    entry: CatalogEntry,
): entry is CatalogLocalServer & { transport: CatalogLocalHttpTransport } {
    return isCatalogLocalHttp(entry) && entry.install === undefined;
}    