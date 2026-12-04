// packages/main/src/libs/tooldb/tools/context/info.ts
//
// 统一读取当前运行环境信息。
//
// 用 category 选择视角，只返回该视角的少量字段；
// 不把内部运行对象整体注入会话，也不在描述中暴露私有类型名。

import { getRunnerContext } from "$libs/project/controllers/runner.js";
import { metaDirName } from "$libs/project/type.js";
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
        "要读取的信息类别。只返回该类别少量字段：" +
        "project=项目路径与元数据目录；" +
        "session=会话 ID 与触发消息 ID；" +
        "tools=本次额外指定的工具名；" +
        "skills=本次额外指定的技能名；" +
        "settings=影响本次生成的温度、历史、推理级别、步数上限等；" +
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

export const contextInfoTool: ToolDefinition<
    ContextInfoInput,
    ContextInfoOutput
> = {
    name: "context_info",
    description:
        "读取当前运行环境的只读信息。用 category 选择视角，只返回该视角的少量字段：" +
        "project=项目路径与元数据目录；" +
        "session=会话 ID 与触发消息 ID；" +
        "tools=本次额外指定的工具名；" +
        "skills=本次额外指定的技能名；" +
        "settings=影响本次生成的温度、历史、推理级别、步数上限等；" +
        "runtime=执行模式与取消状态。" +
        "需要能力信息请用 data_store(kind=capa)，需要项目文件请用 fs 系列工具。",
    inputSchema,
    execute: async ({ category }) => {
        const ctx = getRunnerContext();

        switch (category) {
            case "project":
                return {
                    category,
                    info: compact({
                        path: ctx.prj?.path,
                        metaDir: metaDirName,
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
                        extraTools: ctx.tools,
                    },
                };
            case "skills":
                return {
                    category,
                    info: {
                        extraSkills: ctx.skills,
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