// packages/main/src/libs/tooldb/tools/time/delay.ts
import { delay } from "$libs/utils/promise.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    ms: z
        .number()
        .int()
        .positive()
        .max(300_000)
        .describe("等待毫秒数，上限 300000（5 分钟）。超过 30000 会被截断并返回提示。"),
});

const outputSchema = z.object({
    ok: z.literal(true),
    requestedMs: z.number().int(),
    actualMs: z.number().int(),
    truncated: z.boolean(),
    hint: z.string().optional(),
});

export const delayTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "delay",
    description:
        "主动暂停 ms 毫秒后再返回。用于等待异步操作（重试间隔、轮询节拍、限流）。" +
        "这是 AI 自己发起的等待，不是让用户等待；不要用它替代本应并行执行的操作。",
    inputSchema,
    outputSchema,
    execute: async ({ ms }) => {
        const CAP = 30_000;
        const actual = Math.min(ms, CAP);
        await delay(actual);
        return {
            ok: true as const,
            requestedMs: ms,
            actualMs: actual,
            truncated: ms > CAP,
            ...(ms > CAP
                ? { hint: `超过 ${CAP}ms 的等待已截断；长延迟可能触发外部超时。` }
                : {}),
        };
    },
};