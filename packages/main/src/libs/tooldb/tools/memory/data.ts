// packages/main/src/libs/tooldb/tools/memory/data.ts
//
// 只读查询当前任务的会话与消息记录。
// 仅保留 LLM 可理解的概念：session、message。
// 当前 sessionId / msgId 可从 self_context(category=session) 获取。

import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z
    .object({
        op: z
            .enum(["get", "list"])
            .describe("操作：get=读取单条；list=列出。"),
        kind: z
            .enum(["session", "message"])
            .describe("数据类型：session=会话；message=消息。"),
        id: z
            .string()
            .min(1)
            .optional()
            .describe("记录 ID。get 时必填。"),
        sessionId: z
            .string()
            .min(1)
            .optional()
            .describe("list message 时必填：目标会话 ID。"),
        limit: z
            .number()
            .int()
            .min(1)
            .max(200)
            .optional()
            .describe("list 返回条数上限，默认 50。"),
    })
    .superRefine((v, ctx) => {
        if (v.op === "list") {
            if (v.kind === "message" && !v.sessionId) {
                ctx.addIssue({
                    code: "custom",
                    path: ["sessionId"],
                    message: "list message 必须提供 sessionId。",
                });
            }
            return;
        }
        if (!v.id) {
            ctx.addIssue({
                code: "custom",
                path: ["id"],
                message: `${v.op} 必须提供 id。`,
            });
        }
    });

export type SelfHistoryInput = z.infer<typeof inputSchema>;

export interface SelfHistoryOutput {
    kind: string;
    op: string;
    data: unknown;
}

export const selfHistoryTool: ToolDefinition<
    SelfHistoryInput,
    SelfHistoryOutput
> = {
    name: "self_history",
    description:
        "只读查询当前任务的会话与消息记录。" +
        "用 op 选择动作（get / list），用 kind 选择 session 或 message。" +
        "当前 sessionId 和 msgId 可从 self_context(category=session) 获取。",
    inputSchema,
    execute: async (input) => {
        const ctx = getRunnerContext();
        const db = PrjDB.ensure(ctx.prj);
        const limit = input.limit ?? 50;

        switch (input.kind) {
            case "session": {
                switch (input.op) {
                    case "get":
                        return {
                            kind: input.kind,
                            op: input.op,
                            data: db.getSession(input.id!),
                        };
                    case "list": {
                        const items = db.listSessions({ pageSize: limit });
                        return { kind: input.kind, op: input.op, data: items };
                    }
                    default: {
                        const _exhaustive: never = input.op;
                        throw new Error(`unknown op: ${_exhaustive}`);
                    }
                }
            }
            case "message": {
                switch (input.op) {
                    case "get":
                        return {
                            kind: input.kind,
                            op: input.op,
                            data: db.getMessage(input.id!, { withTraces: true }),
                        };
                    case "list": {
                        const items = db.listMessages({
                            sessionId: input.sessionId!,
                            withTraces: false,
                            limit,
                        });
                        return { kind: input.kind, op: input.op, data: items };
                    }
                    default: {
                        const _exhaustive: never = input.op;
                        throw new Error(`unknown op: ${_exhaustive}`);
                    }
                }
            }
            default: {
                const _exhaustive: never = input.kind;
                throw new Error(`unknown kind: ${_exhaustive}`);
            }
        }
    },
};