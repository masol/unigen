// packages/main/src/types/shared/env/ask-secret.ts
//
// 主进程与 renderer **共享的纯类型** 协议定义。
//
// 约束（极其重要）：
//   - 本文件只允许 `export type` / `export interface`；
//   - 不允许出现 `const` / `enum` / 函数 / 任何 runtime 值；
//   - 不允许 import electron / node 及任何主进程专用的 runtime 依赖。
//
// 否则 renderer 通过 `@app/main/types` 引用时，会引入跨进程运行时常量
// 或触发对主进程模块树的 runtime 加载，这在打包/隔离环境下均不成立。
//
// mode / version 这类"协议字符串 / 数字"由主进程与 renderer 各自在本地
// 以字面量定义（并使用下面的字面量类型约束），禁止通过共享 runtime 值传递。

export type AskSecretClarifyMode = "ask_secret";
export type AskSecretClarifyVersion = 1;

export type SecretFieldKind = "text" | "password" | "url";

export interface SecretLink {
    /** 链接文案。 */
    label: string;

    /** 目标 URL。 */
    url: string;

    /**
     * 客户端图标建议。
     * - external-link：打开浏览器 / 外链；
     * - help：帮助；
     * - key：凭证 / Key。
     * 缺省按 external-link 处理。
     */
    icon?: "external-link" | "help" | "key";
}

export interface SecretField {
    /** 字段 key，仅用于程序读取，不展示给用户。 */
    key: string;

    /** 展示给用户的字段名。 */
    label: string;

    /** 字段补充说明。 */
    description?: string;

    /** 输入框占位文本。 */
    placeholder?: string;

    /** 输入类型，缺省 text。 */
    kind?: SecretFieldKind;

    /** 是否必填，默认 true。 */
    required?: boolean;

    /** 默认值，用于回填历史值。 */
    defaultValue?: string;

    /** 是否放在“高级 / 手动配置”折叠区，缺省 false。 */
    advanced?: boolean;

    /** 字段级帮助链接。 */
    help?: SecretLink;

    /** 是否允许复制，缺省 true。 */
    copyable?: boolean;

    /** 浏览器 autocomplete 提示。 */
    autocomplete?: string;
}

/**
 * OAuth 授权请求。
 *
 * 设计动机：
 *   部分 OAuth 服务端不支持 OIDC Discovery，因此**不强制**提供 issuer。
 *   - `authorizationEndpoint` + `tokenEndpoint` 是**核心字段**（必填）；
 *   - `issuer` 仅作为展示 / 记录 / 二次 discovery 的**可选**信息；
 *   - `clientId` 缺省时由客户端使用常量 `unigen`。
 */
export interface SecretOAuthRequest {
    /** OAuth issuer URL（可选；仅用于展示 / 记录 / 二次 discovery）。 */
    issuer?: string;

    /** OAuth authorization endpoint URL（授权页地址）。 */
    authorizationEndpoint: string;

    /** OAuth token endpoint URL（用于 code ↔ token 交换）。 */
    tokenEndpoint: string;

    /** OAuth client id；缺省时客户端使用 `unigen`。 */
    clientId?: string;

    /** OAuth scopes。 */
    scopes?: readonly string[];

    /** RFC 8707 resource / audience。 */
    resource?: string;

    /** 额外 authorization query 参数。 */
    authorizationParams?: Readonly<Record<string, string>>;

    /** 授权页 / 获取凭证页，供“打开浏览器”入口使用。 */
    acquireUrl?: string;

    /** OAuth 按钮文案。 */
    label?: string;

    /** OAuth 区块说明。 */
    description?: string;

    /** 是否允许手动粘贴 access token 作为兜底，缺省 true。 */
    allowManualToken?: boolean;
}

/**
 * 上一次连接 / 凭证校验失败的信息。
 *
 * 仅用于本次对话框展示，**不要求持久化**。
 * 调用方不要把该信息拼进 description，也不要写入 tokenStore。
 */
export interface AskSecretError {
    /** 面向用户的简短错误标题。 */
    message: string;

    /** 原始错误详情；客户端可折叠 / 弱化展示。 */
    detail?: string;

    /** 修复建议或下一步操作提示。 */
    hint?: string;
}

export interface OAuthTokenSet {
    accessToken: string;
    tokenType?: string;
    /** epoch ms。 */
    expiresAt?: number;
    refreshToken?: string;
    scope?: string;
}

export interface AskSecretOptions {
    /** 请求标识，供日志 / 去重 / 埋点使用；不要包含敏感值。 */
    id?: string;

    /** 弹窗标题。 */
    title: string;

    /** 主说明。 */
    description: string;

    /** 补充用途说明。 */
    purpose?: string;

    /** 对话框级帮助链接。 */
    links?: readonly SecretLink[];

    /** 需要收集的普通字段。可以为空（例如纯 OAuth 授权）。 */
    fields?: readonly SecretField[];

    /**
     * 上次收集的旧值，仅用于本次对话框预填。
     *
     * 约束：
     *   - 调用方不得将其写入日志或持久化；
     *   - 客户端会把它与当前输入比较，用于“只有改动才可提交”；
     *   - 若与 `SecretField.defaultValue` 同时存在，本字段优先级更高。
     */
    initialValues?: Readonly<Record<string, string>>;

    /**
     * 上一次失败信息，仅用于本次对话框展示。
     *
     * 约束：
     *   - 不要求持久化；
     *   - 客户端会渲染为独立错误区，而不是混入 description。
     */
    lastError?: AskSecretError;

    /** OAuth 授权请求。存在时客户端渲染 OAuth 按钮。 */
    oauth?: SecretOAuthRequest;

    /** 提交按钮文案。 */
    submitLabel?: string;

    /** 取消按钮文案。 */
    cancelLabel?: string;

    /** “永不再问”文案。 */
    forbiddenLabel?: string;
}

export interface AskSecretAcceptedResult {
    status: "accepted";
    values: Record<string, string>;
    oauth?: OAuthTokenSet;
}

export type AskSecretDialogResultAccepted = AskSecretAcceptedResult;

export type AskSecretDialogResultForbidden = { status: "forbidden" };

/**
 * 对话框内部返回给 clarify 通道的结果。
 * 取消 / 关闭对话框由 dialogStore 返回 null，不在此类型中表达。
 */
export type AskSecretDialogResult =
    | AskSecretDialogResultAccepted
    | AskSecretDialogResultForbidden;

export type AskSecretResult =
    | AskSecretAcceptedResult
    | { status: "rejected" }
    | AskSecretDialogResultForbidden;


/**
 * `ask_secret` 在 clarify 通道上序列化后的信封结构。
 * 注意：`type` / `version` 为 **字面量类型**，而非运行时常量引用；
 * 主进程与 renderer 分别用 `satisfies` 将本地常量对齐到这两个字面量类型。
 */
export type AskSecretClarifyPayload = {
    type: AskSecretClarifyMode;
    version: AskSecretClarifyVersion;
    request: AskSecretOptions;
};