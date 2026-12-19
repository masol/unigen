// packages/main/src/libs/tooldb/tools/context/info.ts
//
// 读取当前运行环境的只读自省信息。
// 只返回 LLM 无需额外解释即可理解的最小字段集。
//
// 注意：tools / skills 类别返回的是「初始附加」快照，
// 不包含运行中 LLM 自行追加的 tool / skill。

import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const categorySchema = z
    .enum([
        "project",
        "session",
        "tools",
        "skills",
        "settings",
        "runtime",
    ])
    .describe(
        "信息类别：" +
        "project=项目路径；" +
        "session=当前会话 ID 与触发消息 ID；" +
        "tools=初始附加的工具名（不含运行中自行追加的）；" +
        "skills=初始附加的技能名（不含运行中自行追加的）；" +
        "settings=温度、历史、推理级别、步数上限等生成设置；" +
        "runtime=执行模式与取消状态。",
    );

const inputSchema = z.object({
    category: categorySchema,
});

export type ContextInfoCategory = z.infer<typeof categorySchema>;
export type ContextInfoInput = z.infer<typeof inputSchema>;

export interface ContextInfoOutput {
    category: ContextInfoCategory;
    info: Record<string, unknown>;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(value).filter(([, v]) => v !== undefined),
    );
}

export const selfContextTool: ToolDefinition<
    ContextInfoInput,
    ContextInfoOutput
> = {
    name: "self_context",
    description:
        "读取当前任务的只读运行信息。用 category 选择视角：" +
        "project=项目路径；session=当前会话 ID 与触发消息 ID；" +
        "tools=初始附加的工具名（不含运行中自行追加的）；" +
        "skills=初始附加的技能名（不含运行中自行追加的）；" +
        "settings=影响本次生成的温度、历史、推理级别、步数上限等；" +
        "runtime=执行模式与取消状态。" +
        "当前实际可用的工具与技能，以系统提供的工具/技能列表为准。",
    inputSchema,
    execute: async ({ category }) => {
        const ctx = getRunnerContext();

        switch (category) {
            case "project":
                return {
                    category,
                    info: compact({
                        path: ctx.prj?.path,
                    }),
                };
            case "session":
                return {
                    category,
                    info: {
                        sessionId: ctx.sessId,
                        messageId: ctx.msgId,
                    },
                };
            case "tools":
                return {
                    category,
                    info: {
                        initialExtraTools: ctx.tools,
                    },
                };
            case "skills":
                return {
                    category,
                    info: {
                        initialExtraSkills: ctx.skills,
                    },
                };
            case "settings": {
                const {
                    temperature,
                    history,
                    reasoning,
                    maxSteps,
                    maxOutputTokens,
                    toolCallConcurrency,
                } = ctx.settings;

                return {
                    category,
                    info: compact({
                        temperature,
                        history,
                        reasoning,
                        maxSteps,
                        maxOutputTokens,
                        toolCallConcurrency,
                    }),
                };
            }
            case "runtime":
                return {
                    category,
                    info: {
                        mode: ctx.mode,
                        aborted: ctx.isAborted,
                    },
                };
            default: {
                const _exhaustive: never = category;
                throw new Error(`unknown category: ${_exhaustive}`);
            }
        }
    },
};