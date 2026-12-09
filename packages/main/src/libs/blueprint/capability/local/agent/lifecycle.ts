// packages/main/src/libs/blueprint/capability/local/agent/lifecycle.ts

import type { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { AgentIdentity, MessageStreamEvent, ModelUsage, TraceStreamEvent } from "$types/shared/chat.js";
import type { PacRunState } from "./types.js";
import { formatDurationMs } from "./utils.js";

export interface AgentContext {
    agentTraceNodeId: string;
    agentIdentity: AgentIdentity;
    startedAt: number;
    inputNodeId?: string;
    reasoningNodeId?: string;
    outputNodeId?: string;
}

/**
 * 广播 `message.start` 事件。
 *
 * `mode` 是本轮消息的 cmd 语义快照（由 `PacAgent.run` 计算、经 RunOptions 透传）：
 * - `"cmd"`：当前会话是一次命令式触发，assistant 消息以 `mode=cmd` 落库，
 *   客户端收到 start 事件即可把该消息打上「命令响应」标识，无需等 message.end；
 * - `null`：普通对话。
 *
 * 之所以在 start 阶段就必须给出 mode，是因为 finishMessage 可能因为异常/中断
 * 被跳过（persist 时序冲突、进程被杀），客户端继续等 message.end 才判断 mode
 * 会拿到空值——这正是需求里「通过 message.start 回应的 AI message 没有设置
 * 为 cmd」的场景。
 */
export function startRootMessage(
    ctx: IRunnerContext,
    state: PacRunState,
    agentIdentity: AgentIdentity,
    mode: "cmd" | null = null,
): void {
    const evt: MessageStreamEvent = {
        type: "message.start",
        messageId: state.messageId,
        sessionId: ctx.sessId,
        timestamp: Date.now(),
        agent: agentIdentity,
        mode,
    };
    ctx.report(evt);
}

export function startAgentTrace(
    ctx: IRunnerContext,
    prjdb: PrjDB,
    state: PacRunState,
    agentTraceNodeId: string,
    agentName: string,
    _modelInfo: { providerId: string; modelId: string },
    agentIdentity: AgentIdentity,
    parentTraceId: string | undefined,
): void {
    // 不写 description：模型信息已由 agentIdentity.model 下发，客户端直接展示；
    // 结束态再追加 "耗时: XXX"，是追加而非覆盖，避免开始/结束文案突变。
    const node = {
        id: agentTraceNodeId,
        kind: "agent" as const,
        status: "running" as const,
        title: agentName,
        agent: agentIdentity,
        children: [],
        streaming: true,
    };

    if (state.persist) {
        prjdb.upsertTrace(state.messageId, parentTraceId ?? null, node);
    }

    ctx.report({
        type: "trace.start",
        messageId: state.messageId,
        parentId: parentTraceId,
        node,
    } as TraceStreamEvent);
}

export function createInputNode(
    ctx: IRunnerContext,
    prjdb: PrjDB,
    state: PacRunState,
    agentTraceNodeId: string,
    inputs: Record<string, unknown>,
): string {
    // 通过父 UUID 反查内部键,再派生 input 子键;若反查不到,退化为 UUID 本身,
    // 结果仍是全新的 UUID,保证跨 run 唯一.
    const parentInternalKey =
        state.idRegistry.internalKeyOf(agentTraceNodeId) ?? agentTraceNodeId;
    const inputNodeId = state.idRegistry.getOrCreate(`${parentInternalKey}:input`);

    const now = Date.now();
    const node = {
        id: inputNodeId,
        kind: "input" as const,
        status: "success" as const,
        title: "输入",
        detail: JSON.stringify(inputs, null, 2),
        streaming: false,
        finishedAt: now,
    };

    if (state.persist) {
        prjdb.upsertTrace(state.messageId, agentTraceNodeId, node);
    }

    ctx.report({
        type: "trace.start",
        messageId: state.messageId,
        parentId: agentTraceNodeId,
        node,
    } as TraceStreamEvent);

    // input 节点瞬间完成，立即发送 end
    ctx.report({
        type: "trace.end",
        messageId: state.messageId,
        nodeId: inputNodeId,
        patch: {
            status: "success",
            finishedAt: now,
        },
    } as TraceStreamEvent);

    return inputNodeId;
}

export function handleAbort(
    ctx: IRunnerContext,
    prjdb: PrjDB,
    state: PacRunState,
    agentCtx: AgentContext,
    stepPath: string,
    agentName: string,
    isRoot: boolean,
): void {
    ctx.debug(`[PAC][step=${stepPath}] ${agentName} 已中断`);

    const now = Date.now();
    const description = `已中断 | 耗时: ${formatDurationMs(now - agentCtx.startedAt)}`;

    if (agentCtx.reasoningNodeId) {
        if (state.persist) {
            prjdb.patchTrace(agentCtx.reasoningNodeId, {
                status: "error",
                finishedAt: now,
            });
        }
        ctx.report({
            type: "trace.end",
            messageId: state.messageId,
            nodeId: agentCtx.reasoningNodeId,
            patch: {
                status: "error",
                finishedAt: now,
            },
        } as TraceStreamEvent);
    }

    if (agentCtx.outputNodeId) {
        if (state.persist) {
            prjdb.patchTrace(agentCtx.outputNodeId, {
                status: "error",
                finishedAt: now,
            });
        }
        ctx.report({
            type: "trace.end",
            messageId: state.messageId,
            nodeId: agentCtx.outputNodeId,
            patch: {
                status: "error",
                finishedAt: now,
            },
        } as TraceStreamEvent);
    }

    if (state.persist) {
        prjdb.patchTrace(agentCtx.agentTraceNodeId, {
            status: "error",
            finishedAt: now,
            description,
        });
    }

    ctx.report({
        type: "trace.end",
        messageId: state.messageId,
        nodeId: agentCtx.agentTraceNodeId,
        patch: {
            status: "error",
            finishedAt: now,
            description,
        },
    } as TraceStreamEvent);

    if (isRoot) {
        ctx.report({
            type: "message.end",
            messageId: state.messageId,
            content: "",
        } as MessageStreamEvent);
    }
}

export function handleFailure(
    ctx: IRunnerContext,
    prjdb: PrjDB,
    state: PacRunState,
    agentCtx: AgentContext,
    failure: unknown,
): void {
    const now = Date.now();

    if (agentCtx.reasoningNodeId) {
        if (state.persist) {
            prjdb.patchTrace(agentCtx.reasoningNodeId, {
                status: "error",
                finishedAt: now,
            });
        }
        ctx.report({
            type: "trace.end",
            messageId: state.messageId,
            nodeId: agentCtx.reasoningNodeId,
            patch: {
                status: "error",
                finishedAt: now,
            },
        } as TraceStreamEvent);
    }

    if (agentCtx.outputNodeId) {
        if (state.persist) {
            prjdb.patchTrace(agentCtx.outputNodeId, {
                status: "error",
                finishedAt: now,
            });
        }
        ctx.report({
            type: "trace.end",
            messageId: state.messageId,
            nodeId: agentCtx.outputNodeId,
            patch: {
                status: "error",
                finishedAt: now,
            },
        } as TraceStreamEvent);
    }

    const errMsg = String(failure instanceof Error ? failure.message : failure);
    const description = `错误: ${errMsg} | 耗时: ${formatDurationMs(now - agentCtx.startedAt)}`;

    if (state.persist) {
        prjdb.patchTrace(agentCtx.agentTraceNodeId, {
            status: "error",
            finishedAt: now,
            description,
        });
    }

    ctx.report({
        type: "trace.end",
        messageId: state.messageId,
        nodeId: agentCtx.agentTraceNodeId,
        patch: {
            status: "error",
            finishedAt: now,
            description,
        },
    } as TraceStreamEvent);
}

export function finishAgentTrace(
    ctx: IRunnerContext,
    prjdb: PrjDB,
    state: PacRunState,
    agentCtx: AgentContext,
    usage?: ModelUsage,
): void {
    const now = Date.now();
    // 模型信息已随 trace.start 的 agent 节点（agentIdentity.model）下发，
    // 这里只追加耗时，保持与开始态"无次要文本 → 追加耗时"的渐进关系。
    const description = `耗时: ${formatDurationMs(now - agentCtx.startedAt)}`;

    // DB 与实时事件共用同一个 patch：
    // - usage 有值才附加，保持"可选"语义，不改变旧客户端与旧数据；
    // - patchTrace 运行期按 Object.keys 通用放行，usage 会写入 traces.usage 列。
    const patch = {
        status: "success" as const,
        finishedAt: now,
        description,
        ...(usage !== undefined ? { usage } : {}),
    };

    if (state.persist) {
        prjdb.patchTrace(agentCtx.agentTraceNodeId, patch);
    }

    ctx.report({
        type: "trace.end",
        messageId: state.messageId,
        nodeId: agentCtx.agentTraceNodeId,
        patch,
    } as TraceStreamEvent);
}

/**
 * 结束根消息：
 *
 * @param persistMode 本轮消息的持久化 mode：`"cmd"` / `null`。
 *         - 由 `PacAgent.run` 在**任何持久化写入之前**就基于 ctx.mode 算出，
 *           并通过 `RunOptions.persistMode` 透传；
 *         - 通过 `finishMessage` 的 `mode` 参数最终落库，作为 createAssistantMessageId
 *           / 占位 upsert 之后最后一道"模式一致性"护栏。
 *         - 幂等：重复写入相同值是安全的；只有当前值与被忽略的旧值不同场景才可能
 *           覆盖 createAssistantMessageId 写入的值——而 `execution.ts` 里经过
 *           options.persistMode 优先取值后，与 `PacAgent.run` 的快照必然一致。
 */
export function finishRootMessage(
    ctx: IRunnerContext,
    prjdb: PrjDB,
    state: PacRunState,
    finalText: string,
    usage: unknown,
    agentIdentity: AgentIdentity,
    failure: unknown,
    persistMode: "cmd" | null = null,
): void {
    if (failure) {
        ctx.report({
            type: "message.error",
            messageId: state.messageId,
            error: String(failure instanceof Error ? failure.message : failure),
        } as MessageStreamEvent);
    } else {
        ctx.report({
            type: "message.end",
            messageId: state.messageId,
            content: finalText,
            meta: usage ? { usage } : undefined,
        } as MessageStreamEvent);
    }

    if (state.persist) {
        prjdb.finishMessage(state.messageId, {
            content: finalText,
            isError: !!failure,
            agent: agentIdentity,
            mode: persistMode,
        });
    }
}