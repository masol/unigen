import { getRunnerContext } from "$libs/project/controllers/runner.js";
import { user_confirm } from "$libs/utils/ui/confirm.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { UserConfirmRequest } from "$types/shared/tools/confirm.js";
import z from "zod";
import type { ToolDefinition } from "../../type.js";

// ─────────────────────────────────────────────────────────────
// Schema 定义
// ─────────────────────────────────────────────────────────────

export const userConfirmInputSchema = z.object({
    title: z
        .string()
        .min(1)
        .describe("确认框标题，简明说明需要用户确认的事项"),
    message: z
        .string()
        .min(1)
        .describe("确认框正文；必须说明将执行什么操作、影响范围、风险或不可逆后果"),
    confirmLabel: z
        .string()
        .min(1)
        .optional()
        .describe("确认按钮文案；不传时由 UI 使用默认值"),
    cancelLabel: z
        .string()
        .min(1)
        .optional()
        .describe("取消按钮文案；不传时由 UI 使用默认值"),
    destructive: z
        .boolean()
        .optional()
        .describe("是否为危险或不可逆操作；为 true 时应明确提示风险"),
});

export const userConfirmOutputSchema = z.object({
    confirmed: z
        .boolean()
        .describe(
            "用户是否明确确认；false 表示取消、关闭、超时或异常，均不能视为同意",
        ),
});

export type UserConfirmInput = z.infer<typeof userConfirmInputSchema>;
export type UserConfirmOutput = z.infer<typeof userConfirmOutputSchema>;

// ─────────────────────────────────────────────────────────────
// 用户确认工具类(单例):同时实现 ToolDefinition 结构
// ─────────────────────────────────────────────────────────────

class UserConfirmTool
    implements ToolDefinition<UserConfirmInput, UserConfirmOutput> {
    readonly name = "user_confirm";

    readonly description =
        "向用户发起一次阻断式确认，等待用户明确选择确认或取消后返回。" +
        "仅用于需要用户明确同意、授权或拒绝的场景，例如执行危险或不可逆操作、覆盖或删除数据、产生费用、发送外部请求。" +
        "返回 { confirmed: true } 仅代表用户明确点击确认；取消、关闭、超时或异常均返回 false。" +
        "message 必须说明将要发生什么、影响范围和风险。需要用户提供文字信息时不要使用本工具。";

    readonly inputSchema = userConfirmInputSchema;
    readonly outputSchema = userConfirmOutputSchema;

    /**
     * ToolDefinition.execute:提供给统一的工具调用器使用。
     * 上下文通过 getRunnerContext() 获取，与 clarify_user 保持一致。
     */
    async execute(input: UserConfirmInput): Promise<UserConfirmOutput> {
        return this.callTool(input, getRunnerContext());
    }

    /**
     * 底层实现:允许外部直接传入 ctx，便于非工具调用场景或测试。
     * 该工具只向 UI_confirm 适配层传入确认请求，不接触 clarify 的 mode 协议。
     */
    async callTool(
        input: UserConfirmInput,
        ctx: IRunnerContext,
    ): Promise<UserConfirmOutput> {
        const request: UserConfirmRequest = {
            title: input.title,
            message: input.message,
        };

        if (input.confirmLabel) {
            request.confirmLabel = input.confirmLabel;
        }
        if (input.cancelLabel) {
            request.cancelLabel = input.cancelLabel;
        }
        if (input.destructive !== undefined) {
            request.destructive = input.destructive;
        }

        const confirmed = await user_confirm(ctx.prj, request);
        return { confirmed };
    }
}

// ─────────────────────────────────────────────────────────────
// 单例导出
// ─────────────────────────────────────────────────────────────

const KEY = Symbol.for("unigen.singleton.UserConfirmTool");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const userConfirmTool: UserConfirmTool = ((globalThis as any)[KEY] ??=
    new UserConfirmTool());

/**
 * 以 ToolDefinition 形式对外导出，
 * 直接复用同一单例。
 */
export const confirmTool: ToolDefinition<UserConfirmInput, UserConfirmOutput> =
    userConfirmTool;