// packages/main/src/libs/utils/ui/ask-secret.ts
//
// 请求用户填写敏感信息（API Key / OAuth Secret / URL 等）的异步 UI 入口。
//
// 设计目标：
//   - 与具体 UI（Electron 窗口 / confirmation 框架）解耦：
//     当前实现恒为占位返回 "rejected"，UI 侧实现后替换本文件即可；
//   - 三态返回匹配 MCP 自动配置流程：
//        accepted  ：用户填写并提交，`value` 为用户输入；
//        rejected  ：本次放弃（关闭 / 取消）；
//        forbidden ：用户明确永不再问（写入 ##forbidden## 标记，阻止后续自动配置）；
//   - 兼容 apiKey / OAuth / 动态 URL 场景：
//       - apiKey：调用方传入 acquireUrl / description / placeholder；
//       - OAuth：调用方通过 acquireUrl 给出授权入口，并在得到结果后自行兑换 token；
//       - 动态 URL：调用方**批量**收集多个字段（url + token），
//         以避免两次弹窗。
//     UI 侧无需区分类型，展示相同表单即可。
//
// ── 本次改动 ────────────────────────────────────────────────
//
//   新增 `askSecrets`（复数）：支持一次收集**多个字段**。
//
//   契约：
//     - 保留 `askSecret` 的**旧签名**（单值）——现有调用点零改动；
//     - `askSecret` 内部**调用** `askSecrets`（一个字段）实现；
//     - 未来 UI 侧只需实现 `askSecrets`，`askSecret` 自动获得能力。
//
//   为什么需要它：
//     某些 catalog 条目的 `transport.url` 是**每用户不同**的
//     （SaaS 通常给每个用户一个专属 endpoint），同时还需要 token；
//     两张独立弹窗的体验很差，还会引起"我是不是漏填了"的焦虑。
//     把两件事合并成一次表单更贴合真实场景。
//
//   三态映射与 `askSecret` 一致：
//     - accepted  → `values` 为字段 key 到字符串的映射；
//     - rejected  → 调用方应放弃本次操作；
//     - forbidden → 调用方应写入 `##forbidden##`（针对每个字段，或整体）。
//
// 【重要】当前 `askSecret` / `askSecrets` 仍是**占位实现**（恒 rejected）。
//         真实 UI 实现只需**替换 `askSecrets` 函数体**；`askSecret`
//         作为封装会自动跟随。

export const FORBIDDEN_SECRET = "##forbidden##" as const;
export type ForbiddenSecret = typeof FORBIDDEN_SECRET;

// ─────────────────────────────────────────────────────────────
// 单值 API（保留向后兼容）
// ─────────────────────────────────────────────────────────────

export type AskSecretResult =
    | { status: "accepted"; value: string }
    | { status: "rejected" }
    | { status: "forbidden" };

export interface AskSecretOptions {
    /** 弹窗标题：一句话说明要填什么。 */
    title: string;
    /** 详细描述：这个值是什么、为什么需要、如何获取。 */
    description: string;
    /** 补充用途说明，展示在正文末尾。 */
    purpose?: string;
    /** 目标网站 URL：用户可在此获取凭证（API Key 页面 / OAuth 授权入口）。 */
    acquireUrl?: string;
    /** 输入占位文本；如 "sk-..."、"ghp_..."。 */
    placeholder?: string;
    /** 是否为敏感值（密码样式的输入）。默认 true。 */
    sensitive?: boolean;
}

/**
 * 请求用户填写凭证。
 *
 * 当前为占位实现：恒返回 `rejected`。
 * UI 侧实现时应替换 `askSecrets` 的函数体（保持签名与三态语义不变）。
 *
 * 实现提示（供后续开发）：
 *   - 使用项目中已有的 `user_confirm` / `user_prompt` 类工具构造表单；
 *   - 三态映射：
 *       提交 → { status: "accepted", value: 输入值.trim() };
 *       取消 / 关闭 → { status: "rejected" };
 *       "永不再问"勾选 + 取消 → { status: "forbidden" };
 *   - 对 `acquireUrl` 提供可点击的"打开页面获取凭证"按钮；
 *   - `sensitive === true` 时输入框使用密码样式；
 *   - 不在 UI 侧对 `value` 做 trim 以外任何加工（保真），由调用方决定 trim。
 *
 * 内部实现委托给 `askSecrets` 单字段版本：
 *   - 这样未来只需要实现 `askSecrets` 一处；
 *   - `askSecret` 的行为与 `askSecrets` 保持同步。
 */
export async function askSecret(
    options: AskSecretOptions,
): Promise<AskSecretResult> {
    const result = await askSecrets({
        title: options.title,
        description: options.description,
        purpose: options.purpose,
        acquireUrl: options.acquireUrl,
        fields: [
            {
                key: "value",
                // label 对单字段场景没意义（表单只有一个输入框），
                // 但仍给出保证 UI 层不崩。
                label: options.title,
                placeholder: options.placeholder,
                sensitive: options.sensitive ?? true,
            },
        ],
    });

    if (result.status === "accepted") {
        return { status: "accepted", value: result.values.value ?? "" };
    }
    return result;
}

// ─────────────────────────────────────────────────────────────
// 多值 API（新增）
// ─────────────────────────────────────────────────────────────

/**
 * 描述一个待收集的字段。
 *
 * 用途：告诉 UI 层"表单上要出现哪些输入框"。
 */
export interface AskSecretField {
    /**
     * 字段 key —— 调用方用它在返回值里取该字段。
     *
     * 约定：
     *   - 只用于程序侧读取，**不**展示给用户；
     *   - 同一表单内 **必须唯一**；重复会导致返回值覆盖。
     */
    key: string;

    /** 表单 label（展示给用户，例如 "服务地址 URL" / "API Key"）。 */
    label: string;

    /** 输入占位文本；如 "https://example.com/mcp" / "sk-..."。 */
    placeholder?: string;

    /** 是否是敏感值（密码样式）；默认 true。 */
    sensitive?: boolean;

    /**
     * 默认值（可选）。用于回填 `tokenStore` 命中的历史值，
     * 让用户"确认即可"而不必重打一遍。
     */
    defaultValue?: string;
}

export type AskSecretsResult =
    | { status: "accepted"; values: Record<string, string> }
    | { status: "rejected" }
    | { status: "forbidden" };

export interface AskSecretsOptions {
    /** 弹窗标题（整体）。 */
    title: string;
    /** 详细描述。 */
    description: string;
    /** 补充用途说明。 */
    purpose?: string;
    /** 目标网站 URL：用户可在此获取凭证（API Key 页面 / OAuth 授权入口）。 */
    acquireUrl?: string;
    /**
     * 字段列表。**不允许为空**——空数组意味着"没有东西要收集"，
     * 调用方不该走 askSecrets 路径。
     */
    fields: readonly AskSecretField[];
}

/**
 * 请求用户填写**多个**凭证相关字段。
 *
 * 当前为占位实现：恒返回 `rejected`。
 *
 * 未来 UI 侧实现要点：
 *   1. 按 `fields` 顺序渲染输入框；命名优先使用 `label`；
 *   2. 每个字段的 `sensitive` 决定输入框类型（password / text）；
 *   3. `acquireUrl` 存在时给出"打开页面获取凭证"按钮；
 *   4. 三态：
 *        - 全部字段都填了（或至少等于 `defaultValue`）→ accepted；
 *        - 取消 → rejected；
 *        - 勾选"永不再问" → forbidden。
 *   5. **不要**对返回值做 trim（除 UI 端"用户明显多打的空白"外），
 *      由 `ensure.ts` 侧决定 trim 策略（不同字段可能需要保真）。
 *
 * 部署与安全：
 *   - 字段值不应该被记录到日志（即使是 warn 级别的调试）；
 *   - 敏感值展示密码样式，但"用户主动点开"（眼睛图标）可以做。
 */
export async function askSecrets(
    options: AskSecretsOptions,
): Promise<AskSecretsResult> {
    // TODO(ui): 弹出多字段表单：
    //   - 逐字段渲染输入框；
    //   - 提交 → { status: "accepted", values: { [key]: string } };
    //   - 取消 → { status: "rejected" };
    //   - 勾选"永不再问" → { status: "forbidden" }。
    //
    // 占位实现：直接 rejected，避免下游误以为能走通。
    void options;
    return { status: "rejected" };
}