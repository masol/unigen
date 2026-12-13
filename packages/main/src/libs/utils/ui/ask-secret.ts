// packages/main/src/libs/utils/ui/ask-secret.ts
//
// 请求用户填写敏感信息（API Key / OAuth Secret 等）的异步 UI 入口。
//
// 设计目标：
//   - 与具体 UI（Electron 窗口 / confirmation 框架）解耦：
//     当前实现恒为占位返回 "rejected"，UI 侧实现后替换本文件即可；
//   - 三态返回匹配 MCP 自动配置流程：
//        accepted  ：用户填写并提交，`value` 为用户输入；
//        rejected  ：本次放弃（关闭 / 取消）；
//        forbidden ：用户明确永不再问（写入 ##forbidden## 标记，阻止后续自动配置）；
//   - 兼容 apiKey 与 OAuth 两类凭证场景：
//       - apiKey：调用方传入 acquireUrl / description / placeholder；
//       - OAuth：调用方通过 acquireUrl 给出授权入口，并在得到结果后自行兑换 token。
//     UI 侧无需区分类型，展示相同表单即可。
//
// 契约稳定性：
//   - 签名视为对外契约；未来实现可增强 UI，但不得移除字段。

export const FORBIDDEN_SECRET = "##forbidden##" as const;
export type ForbiddenSecret = typeof FORBIDDEN_SECRET;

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
 * UI 侧实现时应替换本函数体（保持签名与三态语义不变）。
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
 */
export async function askSecret(
    options: AskSecretOptions,
): Promise<AskSecretResult> {
    // TODO(ui): 弹出表单，用户可：
    //   - 提交 → { status: "accepted", value };
    //   - 取消 → { status: "rejected" };
    //   - 勾选"永不再问" → { status: "forbidden" }。
    void options;
    return { status: "rejected" };
}