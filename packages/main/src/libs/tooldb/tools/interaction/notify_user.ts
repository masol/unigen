import { getRunnerContext } from "$libs/project/controllers/runner.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import z from "zod";
import type { ToolDefinition } from "../../type.js";

// ─────────────────────────────────────────────────────────────
// Schema 定义
// ─────────────────────────────────────────────────────────────

export const notifyInputSchema = z.object({
    msg: z.string().min(1).describe("要发送给用户的通知内容"),
    type: z
        .enum(["error", "info", "success", "warning"])
        .optional()
        .describe("通知类型；不传时默认使用 info"),
    from: z
        .string()
        .min(1)
        .optional()
        .describe("通知来源，例如 agent 名称、模块名，便于用户识别是谁发送的信息"),
});

export const notifyOutputSchema = z.object({
    delivered: z
        .boolean()
        .describe("通知是否已成功交给外部通知通道；该结果不代表用户已阅读"),
    error: z.string().optional().describe("发送失败时的错误信息"),
});

export type NotifyInput = z.infer<typeof notifyInputSchema>;
export type NotifyOutput = z.infer<typeof notifyOutputSchema>;

type ToastType = NonNullable<NotifyInput["type"]>;

// ─────────────────────────────────────────────────────────────
// 用户通知工具类(单例):同时实现 ToolDefinition 结构
// ─────────────────────────────────────────────────────────────

class UserNotifyTool implements ToolDefinition<NotifyInput, NotifyOutput> {
    readonly name = "notify_user";

    readonly description =
        "向用户发送一条非阻断通知，立即返回，不等待用户回应。" +
        "适用于进度提示、错误提醒、结果通知等场景。可选指定 type 和 from。";

    readonly inputSchema = notifyInputSchema;
    readonly outputSchema = notifyOutputSchema;

    /**
     * ToolDefinition.execute:提供给统一的工具调用器使用。
     * 上下文通过 getRunnerContext() 获取，与 clarify_user 保持一致。
     */
    async execute(input: NotifyInput): Promise<NotifyOutput> {
        return this.callTool(input, getRunnerContext());
    }

    /**
     * 底层实现:允许外部直接传入 ctx，便于非工具调用场景或测试。
     */
    async callTool(input: NotifyInput, ctx: IRunnerContext): Promise<NotifyOutput> {
        const type: ToastType = input.type ?? "info";

        const payload: {
            type: ToastType;
            msg: string;
            from?: string;
        } = {
            type,
            msg: input.msg,
        };

        if (input.from) {
            payload.from = input.from;
        }

        try {
            ctx.info(
                `[Notify] 发送通知，类型: ${type}${input.from ? `，来源: ${input.from}` : ""
                }，内容: ${input.msg}`,
            );
            ctx.prj.notify("toast", payload);
            return { delivered: true };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.error(`[Notify] 发送通知失败: ${message}`);
            return { delivered: false, error: message };
        }
    }
}

// ─────────────────────────────────────────────────────────────
// 单例导出
// ─────────────────────────────────────────────────────────────

const KEY = Symbol.for("unigen.singleton.UserNotifyTool");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const userNotifyTool: UserNotifyTool = ((globalThis as any)[KEY] ??=
    new UserNotifyTool());

/**
 * 以 ToolDefinition 形式对外导出，
 * 直接复用同一单例。
 */
export const notifyTool: ToolDefinition<NotifyInput, NotifyOutput> = userNotifyTool;