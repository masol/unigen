// packages/main/src/libs/blueprint/capability/local/agent/callbacks.ts

import {
    clearActiveToolTrace,
    setActiveToolTrace,
} from "$libs/blueprint/trace-context.js";
import type { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { TraceStreamEvent } from "$types/shared/chat.js";
import { nextSeq } from "../traceid.js";
import type { CompiledPacAgent } from "../type.js";
import type { PacRunState, ToolCallTraceInfo, ToolExecEndEvent, ToolExecStartEvent } from "./types.js";
import { formatDurationMs } from "./utils.js";

export function createToolCallbacks(
    compiled: CompiledPacAgent,
    ctx: IRunnerContext,
    state: PacRunState,
    prjdb: PrjDB,
    agentTraceNodeId: string,
    stepPath: string,
    toolCallTraces: Map<string, ToolCallTraceInfo>,
) {
    const onToolExecutionStart = (e: ToolExecStartEvent) => {
        const key = e.toolCall.toolName;
        const ref = compiled.toolRefs.find((r) => r.key === key);

        if (ref?.agent) {
            // 子 agent 的 trace 生命周期由其自身在 execution.ts 中管理;
            // 这里保留一个记录项以便 onToolExecutionEnd 识别"这是子 agent, 跳过".
            return;
        }

        const toolSeq = nextSeq(state.counters, `tool:${key}`);
        const toolInternalKey = `tool:${key}:${toolSeq}`;
        const toolTraceNodeId = state.idRegistry.getOrCreate(toolInternalKey);
        toolCallTraces.set(e.toolCall.toolCallId, {
            traceId: toolTraceNodeId,
            isAgent: false,
        });

        // 登记本次 tool 调用的 trace 上下文：让 tool.execute 内部能起子能力
        // （典型是 run_cap 启动的 PAC agent）把 trace 事件挂到这个 tool 节点下，
        // 而不是用独立 messageId 推给客户端。
        //
        // key 是 AI SDK 生成的 toolCallId —— onToolExecutionStart 与 tool.execute
        // 看到的是同一个值（前提：buildAiTool 透传了 ToolCallOptions，见 builder.ts）。
        // 若 AI SDK / buildAiTool 未透传，run_cap 拿到的仍为 undefined，
        // 走"独立 run + 屏蔽 trace IPC"的兜底路径（见 PacAgent.run）。
        if (e.toolCall.toolCallId) {
            setActiveToolTrace(e.toolCall.toolCallId, {
                messageId: state.messageId,
                parentTraceId: toolTraceNodeId,
                persist: state.persist,
            });
        }

        const paramsDetail = `**参数：**\n\`\`\`json\n${JSON.stringify(e.toolCall.input, null, 2)}\n\`\`\``;

        const toolNode = {
            id: toolTraceNodeId,
            kind: "tool" as const,
            status: "running" as const,
            title: `工具: ${key}`,
            toolName: key,
            detail: paramsDetail,
            streaming: true,
        };
        if (state.persist) {
            prjdb.upsertTrace(state.messageId, agentTraceNodeId, toolNode);
        }

        const toolStartEvt: TraceStreamEvent = {
            type: "trace.start",
            messageId: state.messageId,
            parentId: agentTraceNodeId,
            node: toolNode,
        };
        ctx.report(toolStartEvt);

        ctx.debug(`[PAC][step=${stepPath}] 工具执行开始 ${key}`, {
            toolCallId: e.toolCall.toolCallId,
            input: e.toolCall.input,
        });
    };

    const onToolExecutionEnd = (e: ToolExecEndEvent) => {
        const traceInfo = toolCallTraces.get(e.toolCall.toolCallId);

        // 无论 normal 还是 isAgent 分支，都要清理注册表：
        // - normal 分支：删掉本次 tool 的 trace 上下文；
        // - isAgent 分支：本函数不写注册表（onToolExecutionStart 已 return），
        //   这里清理不存在 key 的删除是防御性动作，无害。
        // 清理必须在 toolCallTraces 检查之前：即便 traceInfo 缺失（例如
        // 事件乱序），也要保证不会让 registry 里残留本次 toolCallId。
        clearActiveToolTrace(e.toolCall.toolCallId);

        if (!traceInfo || traceInfo.isAgent) return;

        const status =
            e.toolOutput.type === "tool-error" ? ("error" as const) : ("success" as const);
        const durationText = formatDurationMs(e.toolExecutionMs, { maxDecimalPoints: 3 });
        const description =
            e.toolOutput.type === "tool-error"
                ? `错误: ${String(e.toolOutput.error ?? "未知错误")} | 耗时: ${durationText}`
                : `耗时: ${durationText}`;

        const resultDetail = (() => {
            if (e.toolOutput.type === "tool-error") {
                return `\n\n**错误：**\n\`\`\`\n${String(e.toolOutput.error)}\n\`\`\``;
            } else {
                const output = e.toolOutput.output;
                const outputStr =
                    typeof output === "string" ? output : JSON.stringify(output, null, 2);
                return `\n\n**结果：**\n\`\`\`json\n${outputStr}\n\`\`\``;
            }
        })();

        const now = Date.now();

        if (state.persist) {
            prjdb.appendTraceDetail(traceInfo.traceId, resultDetail);
            prjdb.patchTrace(traceInfo.traceId, {
                status,
                finishedAt: now,
                description,
            });
        }

        // 工具结果以非流式方式一次性上报，避免只在数据库可见而实时 trace 缺失结果。
        ctx.report({
            type: "trace.detail.delta",
            messageId: state.messageId,
            nodeId: traceInfo.traceId,
            delta: resultDetail,
        } as TraceStreamEvent);

        const toolEndEvt: TraceStreamEvent = {
            type: "trace.end",
            messageId: state.messageId,
            nodeId: traceInfo.traceId,
            patch: {
                status,
                finishedAt: now,
                description,
            },
        };
        ctx.report(toolEndEvt);

        if (e.toolOutput.type === "tool-error") {
            ctx.debug(`[PAC][step=${stepPath}] 工具执行失败 ${e.toolCall.toolName}`, {
                toolCallId: e.toolCall.toolCallId,
                error: String(e.toolOutput.error),
            });
        } else {
            ctx.debug(`[PAC][step=${stepPath}] 工具执行完成 ${e.toolCall.toolName}`, {
                toolCallId: e.toolCall.toolCallId,
                durationMs: e.toolExecutionMs,
                output: e.toolOutput.output,
            });
        }
    };

    return { onToolExecutionStart, onToolExecutionEnd };
}