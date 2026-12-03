import { z } from "zod";

/**
 * 与 renderer 侧 ConfirmStore.VariantType 保持一致。
 */
export const userConfirmVariantSchema = z.enum([
    "question",
    "success",
    "info",
    "error",
    "warning",
]);

export type UserConfirmVariant = z.infer<typeof userConfirmVariantSchema>;

/**
 * 主进程向渲染进程发起确认框请求的协议。
 *
 * 注意：
 * - size 不在此处约束为具体枚举，因为 DialogSize 属于 renderer UI 层类型；
 *   主进程只负责透传，renderer 负责收窄/映射。
 * - 该 schema 是 confirm 请求的单一事实来源，避免主进程和 renderer 手写字段漂移。
 */
export const userConfirmRequestSchema = z.object({
    title: z.string().min(1).describe("确认框标题"),
    message: z.string().describe("确认框正文"),
    icon: z.string().optional().describe("图标名，由渲染进程解释"),
    markdown: z.boolean().optional().describe("message 是否按 Markdown 渲染"),
    size: z.string().optional().describe("对话框尺寸，由渲染进程映射为 DialogSize"),
    hideCancel: z.boolean().optional().describe("是否隐藏取消按钮"),
    variant: userConfirmVariantSchema.optional().describe("确认框视觉语义"),
    confirmLabel: z.string().optional().describe("确认按钮文案"),
    cancelLabel: z.string().optional().describe("取消按钮文案"),
    destructive: z.boolean().optional().describe("是否为危险操作"),
});

export type UserConfirmRequest = z.infer<typeof userConfirmRequestSchema>;

/**
 * clarify options[0] 中承载的序列化协议。
 *
 * 使用带 type/version 的信封，避免未来协议扩展时直接破坏旧 renderer。
 */
export const userConfirmClarifyPayloadSchema = z.object({
    type: z.literal("user_confirm"),
    version: z.literal(1),
    request: userConfirmRequestSchema,
});

export type UserConfirmClarifyPayload = z.infer<
    typeof userConfirmClarifyPayloadSchema
>;

export const USER_CONFIRM_CLARIFY_MODE = "confirm" as const;
export const USER_CONFIRM_ANSWER_YES = "yes" as const;

/**
 * 将 confirm 请求编码为 clarify options[0] 可承载的字符串。
 */
export function encodeUserConfirmClarifyPayload(
    request: UserConfirmRequest,
): string {
    return JSON.stringify(
        userConfirmClarifyPayloadSchema.parse({
            type: "user_confirm",
            version: 1,
            request,
        }),
    );
}