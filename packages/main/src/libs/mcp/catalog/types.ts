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
// ── 本次改动 ────────────────────────────────────────────────
//
//   1. **`install` 可选**：
//        允许"纯 web 但以 kind: local 声明"（跳过安装、直接连 url），
//        语义等价于 kind: "web" 但保留 local 的 `isCatalogLocal` 判别。
//        约束：
//          - `install` 缺失且 `transport` 缺失 → **非法**（stdio 无入口）；
//          - `install` 缺失但 `transport.type` 为 http/sse → 合法（纯 web）；
//        该约束由 `loader.ts` 的交叉校验保证，类型层不做强制
//        （避免 discriminated union 过度复杂）。
//
//   2. **`transport.url` 可选**：
//        允许"每用户不同 URL"的服务商——此时 `ensure.ts` 会：
//          - 优先从 `tokenStore` 命中（`<id>:url`）；
//          - 缺失时通过 `askSecrets` 与 auth 一起收集（一次弹窗）；
//          - 收集结果写回 `tokenStore`，下次不再弹。
//        若 `url` 缺失、`auth` 也缺失 → 无法收集（无占位依据），
//        `ensure.ts` 会抛错提示"配置不完整"。
//
//   3. **`auth.kind: "oauth"`**：
//        - 只需 `issuer`（RFC 8414 / OIDC Discovery 起点）；
//        - `ensure.ts` 会把 issuer / clientId / scopes / resource /
//          authorizationParams / acquireUrl 传给 `askSecrets`；
//        - UI 侧使用已接入的 OAuth 库完成授权，返回 access token；
//        - ensure 只把 access token 注入 header，不再写
//          `transport.issuerUrl`，避免旧 client 防护误判。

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
 *
 * ── 当前行为 ──
 *
 *   - catalog 声明 issuer / clientId / scopes 等；
 *   - `ensure.ts` 将这些信息传给 `askSecrets`；
 *   - UI 使用已接入的 OAuth 库完成浏览器授权 + 回调 + token 交换；
 *   - 成功后 ensure 把 access token 注入 header；
 *   - 同时保留“手动粘贴 token”兜底入口。
 */
export interface CatalogWebOAuthAuth {
    kind: "oauth";
    /** 服务商 issuer，例如 `https://auth.example.com`。 */
    issuer: string;
    /** acquireUrl = issuer（用于 askSecrets UI 的"去授权"按钮）。 */
    acquireUrl: string;
    /** 用户可见说明。 */
    description: string;
    /** 注入 headers 的字段名；默认 `Authorization`。 */
    headerName?: string;
    /** 注入 headers 的前缀；默认 `Bearer `。 */
    headerPrefix?: string;

    /** OAuth client id；缺省由 UI / OAuth 库使用预注册客户端。 */
    clientId?: string;

    /** OAuth scopes。 */
    scopes?: readonly string[];

    /** RFC 8707 resource / audience。 */
    resource?: string;

    /** 额外 authorization query 参数。 */
    authorizationParams?: Readonly<Record<string, string>>;
}

export type CatalogWebAuth = CatalogWebApiKeyAuth | CatalogWebOAuthAuth;

/**
 * ✨ web transport 声明。
 *
 * `url` 改为**可选**：
 *   - 存在 → 直连；
 *   - 缺失 → ensure 阶段走"收集连接信息"流程（askSecrets 弹窗，
 *     同时收集 url 与 auth token）；
 *   - 缺失时 `auth` 至少包含一个 kind 才能知道"要收集什么"；
 *     若 `auth` 也缺失，`ensure.ts` 会报"配置不完整"。
 *
 * `headers` 用于额外静态请求头；与 auth 注入结果合并时，
 * auth 的同名 header **覆盖**静态值。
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
 *
 * ── `via: "manager"` 的可执行文件名解析顺序 ──
 *
 * 1. `executableMap[process.platform]`；
 * 2. `executableMap` 中任意一个值（回退）；
 * 3. `executable`。
 *
 * ── 与 `transport` 的关系 ──
 *
 * - 无 `transport`：stdio，仅在 `install` 存在时合法；
 * - `transport.type = http|sse`：前置进程 + HTTP/SSE。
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
 *
 * 语义与之前完全一致（见上版注释），唯一变化：
 *   - `url` 改为可选（含义同 `CatalogWebTransport.url`）；
 *   - 保留 `auth` 与 `headers`；
 *   - OAuth 时 ensure 不再写 `transport.issuerUrl`，直接注入 header。
 *
 * 组合规则（与 `PrerequisitePool` 现有实现完全对齐）：
 *   - `type = http|sse` + `url` → 连接该 url；
 *   - 同时存在 `install` → 先安装，再以 `argvTemplate` 启动前置进程。
 */
export interface CatalogLocalHttpTransport {
    type: "http" | "sse";
    url?: string;
    headers?: Record<string, string>;
    auth?: CatalogWebAuth;
}

export interface CatalogLocalServer extends CatalogBase {
    kind: "local";

    /**
     * ✨ **可选**：
     *   - 存在 → 走本地安装流程；
     *   - 缺失 → **跳过安装**（纯 web 语义），直接走 transport；
     *     此时 `transport` **必须**存在且 `type` 为 http/sse（否则
     *     stdio 无入口，由 loader 交叉校验拦截）。
     */
    install?: CatalogLocalInstall;

    argvTemplate?: string[];
    env?: Record<string, string>;
    cwd?: string;

    /**
     * ✨ 非 stdio 连接声明。缺省 = stdio（仅当 `install` 存在时才合法）。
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
 *
 * 注意：
 *   - 本函数**不检查** `install` 是否存在——"纯 web + kind: local"
 *     （即 `install` 缺失 + `transport.type = "http"`）也属于该模式；
 *   - 需要区分"有 install"和"无 install"时，请在调用点用
 *     `entry.install !== undefined` 判定。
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
 *
 * 与 `isCatalogLocalHttp` 的差异：
 *   - 本函数要求 **install 缺失**；
 *   - 用途：UI 展示"这个服务不需要本地安装"。
 */
export function isCatalogLocalPureWeb(
    entry: CatalogEntry,
): entry is CatalogLocalServer & { transport: CatalogLocalHttpTransport } {
    return isCatalogLocalHttp(entry) && entry.install === undefined;
}