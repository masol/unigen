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

export interface CatalogBase {
    /** 稳定 id；即 MCP serverId，也用于 `mcp:<id>:<tool>` 中的 id 段。 */
    id: string;
    /** 人类可读名。 */
    name: string;
    /** 简短描述（可展示在 UI）。 */
    description?: string;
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

/** 本地型 server 的安装目标类型。 */
export type CatalogLocalInstall =
    | {
        /** 通过 `PackageManager` 安装（uv / npm CLI 工具）。 */
        via: "package";
        /** 传 `PackageManager.ensure(<id>)`。 */
        packageId: string;
    }
    | {
        /** 通过 `CodeRuntimeManager` 安装（下载归档的 toolspec）。 */
        via: "toolspec";
        /** 传 `appLife.coderuntime.ensureEngine(<id>)`。 */
        toolspecId: string;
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