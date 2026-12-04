// packages/main/src/libs/tooldb/tools/context/run.ts
//
// 运行一个由 Markdown agent 定义文件描述的子 agent。
//
// user_message 语义：
// - 通过 CapaRunInput.input 传给目标 functor；由 resolveRunEnv → parseCommandWithBody
//   解析为 CommandInfo，覆盖到作用域内 ctx.cmd。
// - run-agent 固定传 isRoot: false（不写 message 表、不发 message.* 事件、读快照内存历史），
//   同时 allowBodyFallback: true（作用域 ctx.cmd.body = user_message，可以进入 _BI_input）。
// - 纯文本 user_message → 作用域 ctx.cmd.body 即为该文本；/cmd 前缀时，args 进入 inputs，
//   body 进入 ctx.cmd.body。两条路径都可用。
//
// traceCtx / returnFullInfo 语义：
// - tool.execute 的第二参数 opts（AI SDK ToolCallOptions）携带 toolCallId；
// - 从 trace-context 注册表按 toolCallId 查得本次调用对应的父 tool trace 上下文；
// - 塞进 CapaRunInput 后随 PACFunctor.run 一路传到 PacAgent.run，使被调起的
//   PAC agent 节点挂到父 tool 节点下，形成 "tool → agent" 的层级；
// - 若 AI SDK 未把 opts 送入 execute（老版本 / builder.ts 未透传），
//   traceCtx 为 undefined，PACFunctor.run 走原路径，PacAgent.run 会用
//   withoutTraceReport 屏蔽 trace.* IPC，客户端不再刷 node not found。
//
// - return_full_trace=true 时，额外通过改写 report 拦截本次运行的全部 trace
//   事件，返回 transcript 格式（参考 renderer/.../transcript.ts）的文本；
//   不依赖持久化，persist=false 时同样可用。返回值体积会显著增大，请按需使用。

import { PACFunctor } from "$libs/blueprint/capability/local/index.js";
import type { CapaRunInput } from "$libs/blueprint/capability/type.js";
import {
    lookupActiveToolTrace,
    type TraceContext,
} from "$libs/blueprint/trace-context.js";
import { getRunnerContext } from "$libs/project/controllers/runner.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    path: z
        .string()
        .min(1)
        .describe(
            "相对项目根目录的 Markdown agent 定义文件路径，例如 `pac/agents/foo.md` 或 `agent-system/index.md`。" +
            "不要使用绝对路径。"
        ),
    user_message: z
        .string()
        .describe(
            "必填。作为本次子 agent 运行的用户消息注入目标 agent；允许空字符串以表达“本次运行无用户输入”。"
        ),
    files: z
        .array(z.string())
        .optional()
        .describe(
            "可选。作为本次子 agent 运行的附件路径列表；省略时为空附件。仅作用于本次调用。"
        ),
    return_full_trace: z
        .boolean()
        .optional()
        .describe(
            "默认 false：只返回最终文本；" +
            "设为 true：返回本次子 agent 运行的完整过程（思考、工具调用、子 agent 轨迹），" +
            "格式与客户端转录（transcript）一致，便于你审查推理与执行路径。" +
            "注意：返回内容可能较长，仅在需要审查过程时开启。"
        ),
});

export type RunAgentInput = z.infer<typeof inputSchema>;

export interface RunAgentOutput {
    path: string;
    result: string;
}

export const runAgentTool: ToolDefinition<RunAgentInput, RunAgentOutput> = {
    name: "run_agent",
    description:
        "启动一个由 Markdown agent 定义文件描述的子 agent（可能包含多个 agent，由定义文件决定），运行并返回最终结果。\n" +
        "path：相对项目根目录的 Markdown 文件路径，例如 `pac/agents/foo.md`。文件正文是系统提示词（可使用模板），front-matter 定义 agent 的可用工具等；详细格式见创建 agent/skill 的说明。\n" +
        "user_message：本次子 agent 运行的用户消息（允许空字符串）。\n" +
        "files：可选附件路径列表。\n" +
        "return_full_trace：可选。默认 false 只返回最终文本；设为 true 返回包含思考/工具调用的完整执行过程（transcript 格式）。\n" +
        "user_message / files / return_full_trace 仅作用于本次调用，不影响外层会话。",
    inputSchema,
    execute: async (
        { path: agentPath, user_message, files, return_full_trace },
        opts,
    ) => {
        const ctx = getRunnerContext();

        // 只接受 Markdown agent 定义文件路径；直接构造 PACFunctor，
        // 路径由 PACFunctor 按项目上下文解析。
        const functor = new PACFunctor(agentPath, agentPath.split('/'));

        // 本次 tool 调用是否处于某个 message 的 trace 树中：
        // - 若 AI SDK 已把 ToolCallOptions 透传到 execute（builder.ts 完成透传），
        //   opts.toolCallId 命中 onToolExecutionStart 注册的 trace 上下文；
        // - 否则为 undefined，run 回落为独立执行（PacAgent.run 屏蔽 trace IPC），
        //   客户端不再收到孤立 messageId 的 trace 事件，消除 node not found 噪音。
        const traceCtx: TraceContext | undefined = lookupActiveToolTrace(
            opts?.toolCallId,
        );

        // isRoot:false —— 以 sub-agent 语义运行：不写会话历史、不发 message.* 事件。
        // allowBodyFallback:true —— 因为作用域 ctx.cmd 已经指向本轮 user_message，
        //   `_BI_input` 可以直接读它，把 user_message（含纯文本）送达目标 agent。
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