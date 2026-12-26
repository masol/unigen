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
// ── `projectScoped`（默认 `false`） ──────────────────────────
//
//   `CatalogLocalServer.projectScoped?: boolean`：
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
//         3. 若 cwd 存在：替换 `transport.args`（stdio）、`transport.env`
//            （stdio）、`transport.prerequisiteCommand`（http/sse）与其
//            `env`（http/sse）中的 `||cwd||`；并把 cwd 作为子进程最优
//            `transport.cwd`；若 catalog 也写了 `cwd`，project cwd
//            **覆盖**它；
//         4. 若 cwd 缺失：**不打断执行**，但通过 `notifyMcpWarning` 发
//            toast 告警（连接池 60s 去重）。
//
//     注意：`projectScoped` 只在**连接层**生效——`ensure` 层仍把
//     `argvTemplate` 原样写入 `transport.args`（保留 `||cwd||` 占位符）。
//     这样同一份 config 可以在不同项目上下文中被多次使用、每次以当前
//     项目 cwd启动独立实例。
//
//     默认 `false` 保证完全向后兼容现有 catalog JSON。
//
// ── ✨ OAuth ────────────────────────────────────────────────
//
//   `CatalogWebOAuthAuth`：
//     - `issuer` 变为**可选**；
//     - `authorizationEndpoint` / `tokenEndpoint` 变为**核心字段**（可缺省，
//       但至少要提供一组：issuer 或两个 endpoint）；
//     - `clientId` 缺省时由 loader 填充为 `unigen`；
//     - `acquireUrl` 缺省时由 loader 从 issuer / authorizationEndpoint 派生。
//
// ── ✨ installArgs ──────────────────────────────────────────
//
//   `CatalogLocalInstall` 的 `manager` 分支新增可选字段 `installArgs?: string[]`，
//   用于**向包管理器安装命令**传递额外参数：
//     - uv：`uv tool install --force <installArgs...> <package>`
//       典型：`["--python", "3.12"]` —— 强制在指定 Python 版本下解析依赖，
//       避免系统默认 Python（如 3.15）缺少某些 wheel（如 cadquery-ocp 只有
//       cp38…cp312 的 wheel）导致安装失败；
//     - npm：`npm install -g --prefix <root> --no-audit --no-fund <installArgs...> <package>`
//       典型：`["--legacy-peer-deps"]`。
//
//   与 `argvTemplate` 的语义区分（易混淆）：
//     - `installArgs`：**安装期**；只影响安装命令；
//     - `argvTemplate`：**运行期**；写入最终 MCP transport 的 `args`，
//       直接传给 server 可执行文件本身。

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
 * OAuth 鉴权声明。
 *
 * 三种合法配置组合：
 *   1. **只提供 issuer**：loader 期间做 OIDC Discovery，把
 *      authorization_endpoint / token_endpoint 换算并固写回 entry。
 *   2. **直接提供 authorizationEndpoint + tokenEndpoint**：无 discovery，
 *      用户直接指定两个端点（适用于不支持 OIDC Discovery 的服务）。
 *   3. **两者都提供**：直接使用 endpoint，issuer 仅用于展示 / 记录。
 *
 * 设计动机：
 *   现实中大量 OAuth 服务端不支持 OIDC Discovery（或只支持其中一部分），
 *   强制 `issuer` 会让用户被迫手工猜端点。让 `authorizationEndpoint` +
 *   `tokenEndpoint` 成为核心字段，把 `issuer` 降级为**可选便捷入口**。
 *
 * 与 `ensure.ts` 的对接：
 *   `ensure` 侧只消费 `authorizationEndpoint` / `tokenEndpoint`；`issuer`
 *   仅作为展示 / 二次 discovery 使用。
 */
export interface CatalogWebOAuthAuth {
    kind: "oauth";

    /**
     * OAuth authorization endpoint URL（授权页地址）。
     *
     * 与 `tokenEndpoint` 之一即可跳过 issuer discovery。
     * 缺省时受 `issuer` 约束（必须提供 issuer，且 loader 期间做 discovery）。
     */
    authorizationEndpoint?: string;

    /**
     * OAuth token endpoint URL（用于 code ↔ token 交换）。
     *
     * 与 `authorizationEndpoint` 必须成对出现。
     */
    tokenEndpoint?: string;

    /**
     * OIDC/OAuth issuer URL。
     *
     * - 只提供 issuer 时：loader 期间做一次 OIDC Discovery；
     * - 提供 issuer + 两个 endpoint 时：endpoints 生效，issuer 仅作展示；
     * - 只提供两个 endpoint 时：issuer 可缺省。
     */
    issuer?: string;

    /**
     * 授权页 / 获取凭证页，供"打开浏览器"入口使用；
     * 缺省时由 loader 从 `issuer` / `authorizationEndpoint` 派生。
     */
    acquireUrl?: string;

    description: string;

    headerName?: string;
    headerPrefix?: string;

    /**
     * OAuth client id。
     *
     * 缺省时由 loader 填充为 `unigen`（常量）；catalog 显式提供时以其为准。
     */
    clientId?: string;

    scopes?: readonly string[];
    resource?: string;
    authorizationParams?: Readonly<Record<string, string>>;
}

export type CatalogWebAuth = CatalogWebApiKeyAuth | CatalogWebOAuthAuth;

/**
 * web transport 声明。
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
        /**
         * 传给**包管理器安装命令**的额外参数。
         *
         * 语义：
         *   - uv：追加到 `uv tool install --force <installArgs...> <package>`；
         *     典型：`["--python", "3.12"]` 指定安装期 Python 版本（避免
         *     系统默认 Python 下解析 wheel 失败，如 cadquery-ocp 无 cp315
         *     wheel → `No solution found`）；
         *   - npm：追加到 `npm install -g --prefix <root> --no-audit --no-fund
         *     <installArgs...> <package>`；典型：`["--legacy-peer-deps"]`。
         *
         * 与 `argvTemplate` 的区别（**易混淆**）：
         *   - `installArgs`：**安装期**参数，只作用于包管理器；
         *   - `argvTemplate`：**运行期**参数，写入最终 MCP transport 的
         *     `args`，传给 server 可执行文件本身（例如 `cadquery-mcp` 看到
         *     的是 `argvTemplate`，不是 `installArgs`）。
         *
         * 传错位置（把 `--python 3.12` 写进 `argvTemplate`）的典型表现：
         *   1. 安装阶段直接失败（uv 仍按系统默认 Python 解析依赖）；
         *   2. 且如果可执行文件不识别 `--python`，运行期还会再报错。
         */
        installArgs?: string[];
    };

/**
 * 本地 server 的"非 stdio"连接方式。
 */
export interface CatalogLocalHttpTransport {
    type: "http" | "sse";
    url?: string;
    headers?: Record<string, string>;
    auth?: CatalogWebAuth;
}

/**
 * 本地 server 声明。
 *
 * ── `projectScoped`（默认 `false`） ─────────────────────────
 *
 * 决定「本地启动进程型 server」（stdio，或 http/sse 且带
 * `prerequisiteCommand`）是否要按**当前请求所属项目的 cwd** 隔离实例。
 * 读取位置：`mcp/route.ts` 注入
 * `McpConnectionPool.projectScopedResolver`，由连接层在 `#ensureEntry` 中按
 * `getCatalogEntry(serverId)` 求值（带 per-serverId 缓存）。
 *
 *   - `false`（**默认**，向后兼容）：实例 key 就是 `serverId`；不自动解析项目
 *     cwd；`||cwd||` 占位符（如果出现）**不**替换。
 *   - `true`：连接层每次 `#ensureEntry` 都会：
 *       1. `resolveMcpProjectCwd()` → `project.path ?? task_dir`；
 *       2. 将 cwd 加入**实例 key**（`<serverId>@<cwd>`；cwd 缺失时为
 *          `<serverId>@(no-cwd)`）；不同项目各自独立启动实例，不混用；
 *       3. `transport.args`（stdio）与 `transport.env`（stdio）中的 `||cwd||`
 *          替换为当前 cwd；`transport.prerequisiteCommand` 与其 `env`（http/sse）
 *          中的 `||cwd||` 同样替换；并把 cwd 作为子进程最优 `transport.cwd`
 *          （覆盖 catalog 内的 `cwd`）；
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
     * 是否按当前项目 cwd 隔离实例（见接口头注释）。
     *
     * 缺省 `false` → 保持旧行为。详见文件头"projectScoped"。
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
 * 便捷判定：本地 server 是否为"前置进程 + http/sse"模式。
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
 * 便捷判定：本地 server 是否为"完全无安装"的纯 web 形态。
 */
export function isCatalogLocalPureWeb(
    entry: CatalogEntry,
): entry is CatalogLocalServer & { transport: CatalogLocalHttpTransport } {
    return isCatalogLocalHttp(entry) && entry.install === undefined;
}