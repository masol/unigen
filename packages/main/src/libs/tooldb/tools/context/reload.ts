// packages/main/src/libs/tooldb/tools/context/reload.ts
//
// 重新加载由办事流程定义的 agent。
// 在 agent 定义文件（办事流程 Markdown）修改之后调用，使最新内容生效。
//
// notify_user 语义：
// - 默认 true：成功刷新后通过 toast 通知用户“AI已加载最新办事流程”。
// - 失败时不弹 toast（仅在成功路径调用 toast，失败异常向上抛出）。
// - 设为 false 可静默刷新（无正当理由不建议关闭此选项）。

import { getRunnerContext } from "$libs/project/controllers/runner.js";
import { toast } from "$libs/utils/ui/toast.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    notify_user: z
        .boolean()
        .optional()
        .describe(
            "默认 true：刷新成功后通知用户加载结果；" +
            "设为 false 可静默刷新（无正当理由不建议关闭此选项）。"
        ),
});

export type ReloadAgentInput = z.infer<typeof inputSchema>;

export interface ReloadAgentOutput {
    ok: boolean;
    message: string;
}

export const reloadAgentTool: ToolDefinition<
    ReloadAgentInput,
    ReloadAgentOutput
> = {
    name: "reload_agent",
    description:
        "重新加载由办事流程定义的 agent。在修改了 agent 定义文件（办事流程）之后调用，使最新内容生效。\n" +
        "notify_user：默认 true，刷新成功后通知用户“AI已加载最新办事流程”；" +
        "设为 false 可静默刷新（无正当理由不建议关闭此选项）。",
    inputSchema,
    execute: async ({ notify_user }) => {
        const ctx = getRunnerContext();

        // 强制重新加载 agent 定义。
        // 失败时异常向上抛出，不进入成功通知分支。
        await ctx.prj.reloadAgent(true);

        // 仅在成功路径通知用户；notify_user 默认 true，
        // 仅当显式传 false 时关闭。
        // from 为当前 agent 名称：本作用域下无法可靠获取，故省略。
        if (notify_user !== false) {
            toast(ctx.prj, "success", "AI已加载最新办事流程");
        }

        // 通知客户端，办事流程已刷新。
        ctx.prj.notify('pac-updated', {});

        return { ok: true, message: "AI已加载最新办事流程" };
    },
};