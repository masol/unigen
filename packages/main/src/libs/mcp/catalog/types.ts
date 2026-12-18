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
//
//   4. **新增 `envMode`**（本轮默认值反转）：
//        - 控制 stdio / 前置进程 spawn 时是否继承 `process.env`；
//        - **默认 `"inherit"`**（本轮变更，之前是 `"replace"`）；
//        - `"inherit"`：merge `process.env` + `env`；`env` 为空 / 未声明时
//          返回 undefined 走 spawn 默认继承；
//        - `"replace"`：**显式 opt-in**，只用 `env` 字段（旧行为，
//          Node.js spawn 替换语义）；
//        - 涉及 GUI 场景（agent-browser 需要 head 模式起 Chrome），
//          `inherit` 保证 `DISPLAY / WAYLAND_DISPLAY / PATH / HOME /
//          XDG_RUNTIME_DIR / LD_LIBRARY_PATH` 在子进程里可见；
//          默认值降级 `replace` 为 opt-in 后，**绝大多数 server
//          不需要写 envMode**。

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

    /**
     * ✨ 子进程环境变量继承模式（**默认 `"inherit"`**）。
     *
     * 语义：
     *   - `"inherit"`（**默认**）：merge `process.env` + `env`（`env` 覆盖同名
     *     键）；当 `env` 为空 / 未声明时返回 `undefined` 让 spawn 走默认
     *     继承（避免快照一份大 hash 的额外序列化开销）；
     *   - `"replace"`：**显式 opt-in**，只使用 `env` 字段（Node.js spawn 的
     *     替换语义），不继承 `process.env`。
     *
     * ── 为什么默认是 `"inherit"` ────────────────────────────
     *
     * 用户 JSON 里只写 1 个 env 键（比如 `PORT`），通常是"在默认环境上
     * 加一项" —— 而不是"只保留 `PORT`，把 `PATH / HOME / DISPLAY / ...`
     * 全丢掉"。后者与直觉相反，也正是本 bug 的核心：
     *
     *   `child_process.spawn(cmd, args, { env })` 的 `env` 是**替换**语义
     *   （不是 merge）。`@ai-sdk/mcp` 的 `StdioMCPTransport` 把
     *   `transport.env` 直接透给 spawn —— 一旦 catalog 里配了任意 env 键，
     *   子进程的 `DISPLAY / WAYLAND_DISPLAY / XDG_RUNTIME_DIR / PATH /
     *   HOME / LD_LIBRARY_PATH / LANG` **全部丢失**。表现：
     *     - WSL / Linux：GUI / headful 起不来 → 只能 headless；
     *     - Windows：可能直接 spawn 失败 / 找不到 node/npx；
     *     - macOS：PATH / HOME 缺失导致工具链失效。
     *
     *   默认 `"inherit"` 让用户"只想加一项 env"时不会误丢整份父环境；
     *   `"replace"` 留给**故意**要干净 env 的场景（安全隔离 / 复现问题
     *   等），由用户显式声明。
     *
     *   同样的替换语义也影响前置进程（`buildPrerequisiteEnv` 只透传最小
     *   集合：`PATH / HOME / USERPROFILE / TMPDIR / TEMP / TMP / LANG /
     *   LC_ALL / SHELL`；**不含 `DISPLAY` / `WAYLAND_DISPLAY` /
     *   `XDG_RUNTIME_DIR`**）。`buildLocalWithHttpTransport` 里也调
     *   `applyEnvMode` —— `inherit` 时 merge 结果作为 override 塞进
     *   `transport.env`，由 `PrerequisitePool` 二次合并到前置进程环境，
     *   让 GUI 前置进程也能拿到显示环境变量。
     *
     * ── 类型层为何保留 `?` ──────────────────────────────────
     *
     *   `loader.ts` 的 zod schema 用 `.default("inherit")` 填充缺失值 ——
     *   因此从 catalog 读出的 entry 运行时一定有值。
     *   类型上保留 optional 是为了如实反映"**用户 JSON 里可以不写**"
     *   这一事实，同时兼容**从 LanceDB 读出的旧行**（写于本字段引入之前，
     *   不会带 `envMode`）。
     *   下游必须用 `entry.envMode ?? "inherit"` 兜底（见
     *   `ensure.ts::applyEnvMode`）。
     */
    envMode?: "replace" | "inherit";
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