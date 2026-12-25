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

            // 本轮 cmd 语义快照：**在入口处一次性计算**，之后所有持久化点
            // （createAssistantMessageId、execution.ts 的 user save / assistant upsert、
            // finishRootMessage、startRootMessage）全部使用这同一个值。
            //
            // 之所以必须快照：scopeRunnerContext 的 Proxy 在个别实现下可能对
            // ctx.mode 返回与原始 ctx 不同的值（或中途被改写）；如果每一步都
            // 重新读 ctx.mode 计算 persistMode，就会出现「占位阶段写 cmd，
            // 收尾阶段覆盖成 null」的直接后果——即「通过 message.start 回应的
            // AI message 没有设置为 cmd」。快照即从根上消除这类竞态。
            const persistMode: "cmd" | null = ctx.mode === "cmd" ? "cmd" : null;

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
            // 显式把 persistMode 传入 createAssistantMessageId，保证占位 assistant
            // 首次落库即带正确 mode；不再依赖它从 ctx.mode 现算一次。
            const messageId = traceCtx?.messageId
                ?? this.createAssistantMessageId(prjdb, ctx, persist, persistMode);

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
                    // 附件开关按调用方策略透传：PACFunctor.run（root + run_agent 统一
                    // 入口）会显式传 true；其它入口若不传则 executeAgent 走「?? isRoot」
                    // 兜底（root 默认 true，sub-agent 默认 false）。
                    allowAttachment: options?.allowAttachment,
                    parentTraceId: traceCtx?.parentTraceId,
                    // 快照透传：executeAgent 内部所有持久化都使用这同一个值，
                    // 不再从 ctx.mode 重算。
                    persistMode,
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
            // 与 PacAgent.run 保持一致的快照策略：
            //   - 外部显式传 options.persistMode（典型来自 run_cap 派生的独立 run）→ 用之；
            //   - 未传时按 ctx.mode 现算一次（兼容外部直接调用 runWithInputs 且无 state 场景）。
            const persistMode: "cmd" | null = options.persistMode !== undefined
                ? options.persistMode
                : (ctx.mode === "cmd" ? "cmd" : null);
            const messageId = this.createAssistantMessageId(prjdb, ctx, persist, persistMode);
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

    /**
     * 创建 assistant 占位消息。
     *
     * **关键：mode 必须在创建时就写入**。
     *
     * 历史背景：
     * - 旧实现里，`mode` 只在 `execution.ts` 幂等 upsert 时写一次，
     *   若该 upsert 因任何原因被跳过（异常中断、旧版本兼容数据未补 mode 等），
     *   assistant 回应的 mode 会永久为 null，进而在历史过滤器里被当作
     *   "普通对话"混进上下文——同时客户端因为 `message.start` 没携带 cmd 也
     *   无从得知，造成「服务端读到 assistant 非 cmd / 客户端以为 assistant 是 cmd」
     *   的错位。
     * - 现在把 `mode` 作为**显式参数**传入（值来自 `PacAgent.run` 的一次快照），
     *   并且调用链上所有持久化点（含 `execution.ts` 的 upsert 与 `   
     *   都使用同一快照，杜绝这类时序覆盖。
     *
     * 注意：本函数同时在 runWithInputs 的 fallback state 分支被调用。那个分支实际
     * 只用于「外部直接调用 runWithInputs 且未传 state」的罕见路径；快照策略与
     * PacAgent.run 一致（options.persistMode 优先，否则按 ctx.mode 现算）。
     */
    private createAssistantMessageId(
        prjdb: PrjDB,
        ctx: IRunnerContext,
        persist: boolean,
        mode: "cmd" | null,
    ): string {
        if (!persist) {
            return randomUUID();
        }
        return prjdb.saveMessage({
            sessionId: ctx.sessId,
            role: "assistant",
            content: "",
            mode,
        });
    }

    /**
     * 从 `ctx.cmd` 抽取根 agent 的结构化输入。
     *
     * **语义分层（关键修复）**：
     * - `ctx.cmd.body` 才是根 agent 的真正输入（用户原话 / 用户录入的可读内容）。
     *   它由 `loadInputVar` 在 renderPrompts/buildUserPrompt 内部直接读取，
     *   完全独立于本函数。
     * - `ctx.cmd.args` 是**命令解析的副产物**（如 `/ask --model gpt-4` →
     *   `{ model: "gpt-4" }`），语义上属于 `{{command}}` / `{{args}}` 的
     *   一部分，**不是**"用户输入"。它不应该冒充 `{{input}}`。
     *
     * 历史 bug：
     * - 旧实现无条件把 `{...ctx.cmd.args}` 作为 `inputs` 喂给根 agent；
     *   由于 `loadInputVar` 的判定优先级是"inputs 非空 → 用 inputs"，
     *   `ctx.cmd.body` 会被 `args` 短路掉，导致"有参数时拿不到 body"。
     * - 修复：**有 `body` 时不再把 `args` 当作 `inputs`**，让 `loadInputVar`
     *   自然走 `body` 分支。
     *
     * 兼容性：
     * - **只有 `args` 无 `body`**（如旧命令 / 某些脚本触发）时，仍把 `args`
     *   作为 `inputs` 喂给 agent，避免破坏既有可运行性。
     * - 子 agent（`runSubAgent` / `runWithInputs` 显式传 `rawInputs`）路径
     *   完全不受本函数影响。
     */
    private inputsFromCtx(ctx: IRunnerContext): Record<string, unknown> {
        const args = ctx.cmd?.args;
        const hasArgs = !!args
            && typeof args === "object"
            && !Array.isArray(args)
            && Object.keys(args as Record<string, unknown>).length > 0;

        // 根 agent 的真正输入是 body；body 存在时让 loadInputVar 走 body 分支，
        // 不要把 args 冒充成 inputs。
        const body = ctx.cmd?.body;
        if (typeof body === "string" && body.length > 0) {
            return {};
        }

        // body 为空时的兜底：只有 args 才回退（保持"只有 args 无 body"的老命令可用）。
        if (!hasArgs) {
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