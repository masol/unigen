// packages/main/src/libs/tooldb/tools/context/run_pac.ts
//
// 运行一个由 Markdown PAC agent 定义文件描述的子 agent / agent 工作流。
//
// 定位：用于复杂任务规划与调度、多 agent / 工具编排。它服务于 PAC 工作流，
// 不是单一 LLM 调用工具；单次临时 LLM 任务应使用 run_llm。
// PAC 是专用格式；创建或修改 PAC 文件前，应先加载 pac-agent-authoring 或
// pac-agent-authoring-lite 了解格式。
//
// user_message 语义：
// - 通过 CapaRunInput.input 传给目标 functor；由 resolveRunEnv →
//   parseCommandWithBody 解析为 CommandInfo，覆盖到作用域内 ctx.cmd。
// - 固定 isRoot:false（不写 message 表、不发 message.* 事件、读快照内存历史），
//   同时 allowBodyFallback:true（作用域 ctx.cmd.body = user_message，可进入
//   _BI_input / {{input}} 直通路径）。
// - 纯文本 user_message → 作用域 ctx.cmd.body 即为该文本；/cmd 前缀时，
//   args 进入 inputs，body 进入 ctx.cmd.body。
//
// traceCtx / returnFullInfo 语义：
// - tool.execute 第二参数 opts（AI SDK ToolCallOptions）携带 toolCallId；
// - 从 trace-context 注册表按 toolCallId 查得父 tool trace 上下文；
// - 塞进 CapaRunInput 后随 PACFunctor.run 传到 PacAgent.run，使被调起的
//   PAC agent 节点挂到父 tool 节点下，形成 "tool → agent" 层级；
// - 若 AI SDK 未把 opts 送入 execute，traceCtx 为 undefined，PacAgent.run
//   会屏蔽 trace.* IPC，避免孤立 messageId 的 node not found 噪音；
// - return_full_trace=true 时，通过改写 report 拦截本次运行全部 trace 事件，
//   返回 transcript 格式文本；不依赖持久化，persist=false 也可用。

import { PACFunctor } from "$libs/blueprint/capability/local/index.js";
import type { CapaRunInput } from "$libs/blueprint/capability/type.js";
import {
    lookupActiveToolTrace,
    type TraceContext,
} from "$libs/blueprint/trace-context.js";
import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    path: z
        .string()
        .min(1)
        .describe(
            "项目根目录相对的 PAC Markdown 文件路径，如 `pac/agents/foo.md`；不要用绝对路径。",
        ),
    user_message: z
        .string()
        .describe("本次运行的用户消息；可为空字符串。"),
    files: z
        .array(z.string())
        .optional()
        .describe("可选。本次附件路径列表；省略为空。"),
    return_full_trace: z
        .boolean()
        .optional()
        .describe(
            "可选。true 返回完整 transcript（思考、工具调用、子 agent 轨迹）供审查；默认 false 只返回最终文本。内容可能较长。",
        ),
});

export type RunAgentInput = z.infer<typeof inputSchema>;

export interface RunAgentOutput {
    path: string;
    result: string;
}

export const runPACAgentTool: ToolDefinition<RunAgentInput, RunAgentOutput> = {
    name: "run_pac_agent",
    description:
        "运行 PAC Markdown 定义文件描述的 agent 工作流并返回结果。" +
        "适用于多 agent、工具编排、复杂规划与调度；单次临时 LLM 调用用 run_llm。" +
        "path 为项目根目录相对路径（如 `pac/agents/foo.md`）。" +
        "创建或修改 PAC 文件前，先加载 pac-agent-authoring 或 pac-agent-authoring-lite(推荐加载此技能) 技能以了解格式。" +
        "user_message、files、return_full_trace 仅作用于本次调用。",
    inputSchema,
    execute: async (
        { path: agentPath, user_message, files, return_full_trace },
        opts,
    ) => {
        const ctx = getRunnerContext();

        // 只接受 Markdown PAC agent 定义文件路径；路径由 PACFunctor 按项目上下文解析。
        const functor = new PACFunctor(agentPath, agentPath.split("/"));

        // 本次 tool 调用是否处于某个 message 的 trace 树中：
        // opts.toolCallId 命中 onToolExecutionStart 注册的 trace 上下文；
        // 否则为 undefined，PACFunctor → PacAgent.run 回落为独立执行并屏蔽 trace.* IPC。
        const traceCtx: TraceContext | undefined = lookupActiveToolTrace(
            opts?.toolCallId,
        );

        // isRoot:false —— 以 sub-agent 语义运行：不写会话历史、不发 message.* 事件。
        // allowBodyFallback:true —— 作用域 ctx.cmd 已指向本轮 user_message，
        //   _BI_input / {{input}} 可直接读它。
        // files ?? [] —— 省略 files 即空附件，而非回退到外层 ctx.files。
        // traceCtx —— 存在时携带父 tool 节点上下文，使子 agent 挂到 tool 下。
        // returnFullInfo —— 是否返回 transcript 格式的全过程信息；默认 false。
        const runInput: CapaRunInput & { traceCtx?: TraceContext } = {
            input: user_message,
            files: files ?? [],
            isRoot: false,
            allowBodyFallback: true,
            traceCtx,
            returnFullInfo: return_full_trace === true,
        };
        const result = await functor.run(ctx, runInput);
        return { path: agentPath, result };
    },
};