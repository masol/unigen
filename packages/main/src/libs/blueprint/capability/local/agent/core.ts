// packages/main/src/libs/blueprint/capability/local/agent/core.ts

import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { ChatStreamEvent } from "$types/shared/chat.js";
import Logger from "electron-log/main.js";
import { randomUUID } from "node:crypto";
import { resolveEffectiveSettings } from "../settings.js";
import type { CompiledPacAgent, IPacAgent, JsonValue } from "../type.js";
import { executeAgent } from "./execution.js";
import { closeLocalMcpClients } from "./tools.js";
import {
    TraceIdRegistry,
    type IAgentExecutor,
    type McpClientCache,
    type PacRunState,
    type RunOptions,
} from "./types.js";

export class PacAgent implements IPacAgent, IAgentExecutor {
    private runAsRoot: boolean;

    constructor(
        private readonly compiled: CompiledPacAgent,
        runAsRoot = true,
    ) {
        this.runAsRoot = runAsRoot;
    }

    /**
     * 设置本 PacAgent 是否以根 agent 身份运行。
     *
     * 由 PACFunctor 在运行前根据外部标志同步。为 false 时：
     * - executeAgent 的 isRoot 恒为 false，不发送 message.start / message.delta /
     *   message.end，不写 message 表，正文与生命周期汇报走 trace；
     * - 不创建 assistant 占位消息；
     * - 不持久化 trace 到独立 messageId 下（非根 agent 没有父 messageId 可挂，
     *   写入只会产生孤立数据），但仍会通过 ctx.report 发送实时 trace 事件。
     */
    setRunAsRoot(value: boolean): void {
        this.runAsRoot = value;
    }

    getCompiled(): CompiledPacAgent {
        return this.compiled;
    }

    /**
     * 收集当前 agent 树中所有 front matter.requireModel 的去重数组。
     * 顺序为：根 agent 优先，然后按 toolRefs 深度优先顺序。
     */
    getRequireModels(): string[] {
        const out: string[] = [];
        const seen = new Set<string>();
        const visited = new Set<CompiledPacAgent>();

        const walk = (agent: CompiledPacAgent): void => {
            if (visited.has(agent)) return;
            visited.add(agent);

            const req = agent.config.requireModel?.trim();
            if (req && !seen.has(req)) {
                seen.add(req);
                out.push(req);
            }

            for (const ref of agent.toolRefs) {
                if (ref.agent) walk(ref.agent);
            }
        };

        walk(this.compiled);
        return out;
    }

    async run(ctx: IRunnerContext, options?: RunOptions): Promise<string> {
        const mcpClients: McpClientCache = new Map();
        try {
            const prjdb = PrjDB.ensure(ctx.prj);
            const runAsRoot = this.runAsRoot;
            const traceCtx = options?.traceCtx;
            const sink = options?.traceSink;

            // persist 语义：
            // - traceCtx 存在时沿用父 run 的 persist（与普通 subAgent 一致地落库）；
            // - 否则保持原有：仅根 run 且配置为持久化时落库。
            const persist = traceCtx
                ? traceCtx.persist
                : runAsRoot
                && resolveEffectiveSettings(this.compiled.settings, ctx.settings).persist;

            // messageId 语义：
            // - traceCtx 存在：使用父 messageId，客户端能查到对应 message 树；
            // - 否则沿用 createAssistantMessageId（persist 决定落库 / 临时 UUID）。
            const messageId = traceCtx?.messageId
                ?? this.createAssistantMessageId(prjdb, ctx, persist);

            const state: PacRunState = {
                messageId,
                counters: new Map(),
                thinkingStates: new Map(),
                idRegistry: new TraceIdRegistry(),
                subAgentHistories: new Map(),
                persist,
            };

            // trace 事件通道选择：
            // - 有 traceCtx 或 runAsRoot=true：正常转发（客户端能看到）；
            //   若提供 sink，则额外收集，不改变原转发路径；
            // - 否则：屏蔽 trace.* IPC，避免客户端 node not found；
            //   若提供 sink，sink 仍会被调用（收集到本地），但不会被转发出去。
            let effectiveCtx: IRunnerContext;
            if (runAsRoot || traceCtx) {
                effectiveCtx = sink ? withTraceSink(ctx, sink) : ctx;
            } else {
                effectiveCtx = withoutTraceReport(ctx, this.compiled.name, sink);
            }

            const result = await executeAgent(
                this.compiled,
                effectiveCtx,
                prjdb,
                this.inputsFromCtx(ctx),
                {},
                {
                    validateInputs: false,
                    isRoot: runAsRoot,
                    stepPath: "1",
                    allowBodyFallback: options?.allowBodyFallback,
                    parentTraceId: traceCtx?.parentTraceId,
                },
                mcpClients,
                state,
                this,
            );

            return result.text;
        } finally {
            await closeLocalMcpClients(mcpClients);
        }
    }

    // PacAgent.runWithInputs 在 state 省略时仍未参考 this.runAsRoot。目前该路径实际只被 runSubAgent 以传入 state 的方式使用，因此不影响当前功能。若未来外部直接调用 runWithInputs 且省略 state，建议同样用 this.runAsRoot 控制 persist 与 isRoot。
    async runWithInputs(
        ctx: IRunnerContext,
        rawInputs: Record<string, unknown>,
        inheritedDefaults: Record<string, JsonValue> = {},
        options: RunOptions = {},
        mcpClients: McpClientCache,
        state?: PacRunState,
    ): Promise<string> {
        const prjdb = PrjDB.ensure(ctx.prj);

        if (!state) {
            const persist = resolveEffectiveSettings(this.compiled.settings, ctx.settings).persist;
            const messageId = this.createAssistantMessageId(prjdb, ctx, persist);
            state = {
                messageId,
                counters: new Map(),
                thinkingStates: new Map(),
                idRegistry: new TraceIdRegistry(),
                subAgentHistories: new Map(),
                persist,
            };
        }

        const result = await executeAgent(
            this.compiled,
            ctx,
            prjdb,
            rawInputs,
            inheritedDefaults,
            options,
            mcpClients,
            state,
            this,
        );

        return result.text;
    }

    /**
     * 子 agent 执行入口（实现 IAgentExecutor 接口）
     */
    async runSubAgent(
        compiled: CompiledPacAgent,
        ctx: IRunnerContext,
        inputs: Record<string, unknown>,
        inheritedDefaults: Record<string, JsonValue>,
        options: RunOptions,
        mcpClients: McpClientCache,
        state: PacRunState,
    ): Promise<string> {
        // 子 agent 在语义上永远不是根 agent；runWithInputs 会复用父 state，
        // 这里显式传 false 以保持语义清晰，避免未来误用 runAsRoot 时出错。
        const subAgent = new PacAgent(compiled, false);
        return subAgent.runWithInputs(ctx, inputs, inheritedDefaults, options, mcpClients, state);
    }

    private createAssistantMessageId(
        prjdb: PrjDB,
        ctx: IRunnerContext,
        persist: boolean,
    ): string {
        if (!persist) {
            return randomUUID();
        }
        return prjdb.saveMessage({
            sessionId: ctx.sessId,
            role: "assistant",
            content: "",
        });
    }

    private inputsFromCtx(ctx: IRunnerContext): Record<string, unknown> {
        const args = ctx.cmd?.args;
        if (!args || typeof args !== "object" || Array.isArray(args)) {
            return {};
        }
        return { ...(args as Record<string, unknown>) };
    }
}

/**
 * 屏蔽 trace.* 事件的 IPC 转发包装（并可选地同步到 sink）。
 *
 * 背景：
 * - PacAgent.run() 是"独立 run"入口（与 runSubAgent 走的 runWithInputs 相对）。
 *   它由 PACFunctor.run 触发（典型是 run_cap 调用子能力时）。
 * - 当 isRoot=false 且无 traceCtx 时，本 run 没有父 message 承载 trace 树：
 *   客户端从未收到 message.start，trace.* 事件按 messageId 查找一律失败，
 *   产生 "trace.detail.delta: node not found" 噪音。
 * - 提供 sink 时（returnFullInfo 场景），trace.* 事件仍然能被本地收集，
 *   只是不转发给客户端；message.* 事件收集后原样转发（无副作用）。
 *
 * 实现取舍：
 * - 用 Proxy 而非属性拷贝。IRunnerContext 实现可能带 getter/setter，
 *   属性拷贝会触发 getter 并可能丢失 setter，导致 cmd / files 分叉；
 *   也可能丢失原型链与属性描述符。
 * - get / set 的 receiver 显式使用 target：让 getter 内部的 this 落在 target
 *   上，避免 Reflect.get 触发 Proxy 递归 get。
 * - report 的替换仍走原 ctx 的闭包，不依赖 this，避免丢失上下文。
 */
function withoutTraceReport(
    ctx: IRunnerContext,
    agentName: string,
    sink?: (evt: ChatStreamEvent) => void,
): IRunnerContext {
    const originalReport = ctx.report.bind(ctx);
    const suppressedReport = (evt: ChatStreamEvent): void => {
        // 先交给 sink 收集，再按原有语义处理转发 / 屏蔽。
        // 顺序固定：sink 失败也要保证不影响后续行为（sink 内部已 catch）。
        if (sink) {
            try {
                sink(evt);
            } catch (e) {
                Logger.warn(`[PAC] traceSink 处理事件失败: ${evt.type}`, e);
            }
        }

        if (evt.type.startsWith("trace.")) {
            Logger.debug(
                `[PAC] 独立子 agent run(${agentName}) 不转发 trace 事件: ${evt.type}`,
            );
            return;
        }
        originalReport(evt);
    };

    return new Proxy(ctx, {
        get(target, prop) {
            if (prop === "report") return suppressedReport;
            return Reflect.get(target, prop, target);
        },
        set(target, prop, value) {
            return Reflect.set(target, prop, value, target);
        },
    });
}

/**
 * 转发 trace.* 到原 ctx 的同时把事件同步给 sink 的包装。
 *
 * 用于 isRoot=true 或 traceCtx 存在的正常 tracing 路径：客户端看到完整过程，
 * 同时 sink 也能获得同一份事件流用于拼装 transcript。
 *
 * 与 withoutTraceReport 保持一致的 Proxy 结构与 receiver 语义。
 */
function withTraceSink(
    ctx: IRunnerContext,
    sink: (evt: ChatStreamEvent) => void,
): IRunnerContext {
    const originalReport = ctx.report.bind(ctx);
    const reportWithSink = (evt: ChatStreamEvent): void => {
        try {
            sink(evt);
        } catch (e) {
            Logger.warn(`[PAC] traceSink 处理事件失败: ${evt.type}`, e);
        }
        originalReport(evt);
    };

    return new Proxy(ctx, {
        get(target, prop) {
            if (prop === "report") return reportWithSink;
            return Reflect.get(target, prop, target);
        },
        set(target, prop, value) {
            return Reflect.set(target, prop, value, target);
        },
    });
}