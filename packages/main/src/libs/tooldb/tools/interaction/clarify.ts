import { getRunnerContext } from "$libs/project/controllers/tls.js";
import {
    ClarifyInput,
    clarifyInputSchema,
    ClarifyOutput,
    clarifyOutputSchema,
    UI_clarify,
} from "$libs/utils/ui/clarify.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { ToolDefinition } from "../../type.js";

class UserClarifyTool implements ToolDefinition<ClarifyInput, ClarifyOutput> {
    readonly name = "clarify_user";

    readonly description =
        "向用户发起澄清追问，等待用户以文字或选项作答后返回。" +
        "适用于需要用户补充信息、解释需求、提供参数或说明选择的场景；" +
        "不要用于征求同意、授权或拒绝。";

    readonly inputSchema = clarifyInputSchema;
    readonly outputSchema = clarifyOutputSchema;

    /**
     * ToolDefinition.execute：供统一工具调用器使用。
     * 上下文通过 getRunnerContext() 获取，与 render_image 一致。
     */
    async execute(input: ClarifyInput): Promise<ClarifyOutput> {
        return this.callTool(input, getRunnerContext());
    }

    /**
     * 底层实现：允许外部直接传入 ctx，便于非工具调用场景或测试。
     * 跨进程逻辑在 UI_clarify 中，这里只负责透传参数与取消信号。
     */
    async callTool(
        input: ClarifyInput,
        ctx: IRunnerContext,
    ): Promise<ClarifyOutput> {
        const { question, options, timeoutMs } = input;

        return UI_clarify.clarify(ctx.prj, {
            question,
            ...(ctx.sessId !== undefined ? { sid: ctx.sessId } : {}),
            ...(options !== undefined ? { options } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
    }
}

// ─────────────────────────────────────────────────────────────
// 单例导出
// ─────────────────────────────────────────────────────────────

const KEY = Symbol.for("unigen.singleton.UserClarifyTool");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const userClarifyTool: UserClarifyTool = ((globalThis as any)[KEY] ??=
    new UserClarifyTool());

/**
 * 以 ToolDefinition 形式对外导出，
 * 直接复用同一单例，从而 resolve/reject 行为与原实现完全一致。
 */
export const clarifyTool: ToolDefinition<ClarifyInput, ClarifyOutput> =
    userClarifyTool;