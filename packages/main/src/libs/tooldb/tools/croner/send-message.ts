// packages/main/src/libs/tooldb/tools/croner/send-message.ts
//
// 向指定会话追加一条用户消息（Agent 自我循环用）。
//
// 目标语义：
// - session 省略 / 空 / "new" → 新建会话并立即执行（与当前 Agent 并行）；
//   新会话无历史，需要把上下文写入文件并在 message 中要求读取；
// - session === "self" → 当前 Agent 所在会话（ctx.sessId）：入队，
//   本 Agent 结束后立即执行；
// - 其他值 → 按显式会话 id 入队 / 立即执行（取决于目标会话当前状态）。

import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { crpc_sendmessage } from "$libs/utils/ui/crpc-shortcuts.js";
import type { SendMessageResponse } from "$types/shared/api/crpc.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    content: z.string().min(1).describe("追加的消息内容。"),
    session: z
        .string()
        .optional()
        .describe('目标会话 id；默认为"new"=新建会话；"self"=当前会话。'),
    tools: z
        .array(z.string())
        .optional()
        .describe("附加的工具 id 列表。"),
});

export type SendMessageInput = z.infer<typeof inputSchema>;

export type SendMessageOutput = SendMessageResponse;

export const sendMessageTool: ToolDefinition<
    SendMessageInput,
    SendMessageOutput
> = {
    name: "send_message",
    description:
        "向指定会话追加用户消息，供 Agent 自我循环。" +
        "默认新建会话并行执行；session=\"self\" 在当前会话执行（本 Agent 结束后）。" +
        "新会话无历史：先将上下文写入文件，并在 message 中要求读取执行。",
    inputSchema,
    execute: async ({ content, session, tools }) => {
        const ctx = getRunnerContext();
        const raw = session?.trim() || "new";
        const target = raw === "self" ? ctx.sessId : raw;
        return await crpc_sendmessage(ctx.prj, {
            content,
            session: target,
            tools,
        });
    },
};