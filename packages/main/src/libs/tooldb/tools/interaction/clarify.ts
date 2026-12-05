import { getRunnerContext } from "$libs/project/controllers/runner.js";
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
        "向用户发起一次澄清追问，等待用户输入文字回答后返回。" +
        "适用于需要用户补充信息、解释需求、提供参数或在多个选项中说明选择的场景。" +
        "只用于需要文字或选择信息的澄清；不要用于征求用户是否同意、授权或拒绝。";

    readonly inputSchema = clarifyInputSchema;
    readonly outputSchema = clarifyOutputSchema;

    /**
     * ToolDefinition.execute:提供给统一的工具调用器使用。
     * 上下文通过 getRunnerContext() 获取，与 render_image 一致。
     */
    async execute(input: ClarifyInput): Promise<ClarifyOutput> {
        return this.callTool(input, getRunnerContext());
    }

    /**
     * 底层实现:允许外部直接传入 ctx，便于非工具调用场景或测试。
     * 跨进程逻辑已在同文件的 UI_clarify 中，这里只取 prj 并 await。
     */
    async callTool(
        input: ClarifyInput,
        ctx: IRunnerContext,
    ): Promise<ClarifyOutput> {
        return UI_clarify.clarify(ctx.prj, { ...input, sid: ctx.sessId });
    }

    /** @deprecated 请改用 UI_clarify.resolve；保留以兼容既有调用方。 */
    resolveClarification(uuid: string, answer: string): boolean {
        return UI_clarify.resolve(uuid, answer);
    }

    /** @deprecated 请改用 UI_clarify.reject；保留以兼容既有调用方。 */
    rejectClarification(uuid: string, reason?: string): boolean {
        return UI_clarify.reject(uuid, reason);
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