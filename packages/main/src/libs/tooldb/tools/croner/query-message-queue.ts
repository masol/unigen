// packages/main/src/libs/tooldb/tools/croner/query-message-queue.ts
//
// 查询指定会话的消息队列；可附带查询某条消息的状态。
//
// 语义：
// - session 省略 / 空 → 当前 Agent 所在会话（ctx.sessId）；
// - messageId 省略 → 仅返回该会话队列；
// - messageId 提供 → 额外回填该消息状态（executed / queued / not_found）；
// - 返回包含 sessionId、queue、queueLength、messageStatus。

import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { crpc_querymsgqueue } from "$libs/utils/ui/crpc-shortcuts.js";
import type { QueryMsgQueueResponse } from "$types/shared/api/crpc.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    session: z
        .string()
        .optional()
        .describe("目标会话 id；省略/空=当前 Agent 所在会话。"),
    messageId: z
        .string()
        .optional()
        .describe("传入则回填该消息的状态。"),
});

export type QueryMessageQueueInput = z.infer<typeof inputSchema>;

export type QueryMessageQueueOutput = QueryMsgQueueResponse;

export const queryMessageQueueTool: ToolDefinition<
    QueryMessageQueueInput,
    QueryMessageQueueOutput
> = {
    name: "query_message_queue",
    description:
        "查询目标会话的消息队列；传入 messageId 时额外返回该消息状态" +
        "（executed/queued/not_found）。",
    inputSchema,
    execute: async ({ session, messageId }) => {
        const ctx = getRunnerContext();
        const target = session?.trim() || ctx.sessId;
        return await crpc_querymsgqueue(ctx.prj, {
            sessionId: target,
            messageId: messageId?.trim() || undefined,
        });
    },
};