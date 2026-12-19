// packages/main/src/libs/blueprint/capability/local/agent/execution.ts

import { ConstUntitled } from "$libs/const.js";
import { getSmartModel } from "$libs/model/index.js";
import type { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { truncate } from "$libs/utils/str.js";
import type { PacToolContext } from "$types/blueprint/compact.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { ModelUsage } from "$types/shared/chat.js";
import { isStepCount, ToolLoopAgent, type ModelMessage } from "ai";
import Logger from "electron-log/main.js";
import { getErrorMessage, isPlainObject, isString } from "radashi";
import { resolveEffectiveSettings, resolveModelOptions } from "../settings.js";
import { renderPrompts } from "../template.js";
import { nextSeq } from "../traceid.js";
import type { CompiledPacAgent, JsonValue } from "../type.js";
import {
    ATTACHMENT_READ_TOOL_NAME,
    createAttachmentMarkdownTool,
} from "./attachments.js";
import { MessageDeltaBuffer } from "./buffer.js";
import { createToolCallbacks } from "./callbacks.js";
import { generateAgent, streamAgent } from "./executor.js";
import {
    appendSubAgentHistory,
    loadPriorMessages,
    loadSubAgentPriorMessages,
    resolveSubAgentHistoryLimit,
    SYSTEM_FAILURE_MARKER,
} from "./history.js";
import {
    createInputNode,
    finishAgentTrace,
    finishRootMessage,
    handleAbort,
    handleFailure,
    startAgentTrace,
    startRootMessage,
    type AgentContext,
} from "./lifecycle.js";
import { materializeTools } from "./tools.js";
import type {
    ExecutionResult,
    IAgentExecutor,
    McpClientCache,
    PacRunState,
    RunOptions,
    ToolCallTraceInfo,
} from "./types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyToolLoopAgent = ToolLoopAgent<any, any, any, any>;

export async function executeAgent(
    compiled: CompiledPacAgent,
    ctx: IRunnerContext,
    prjdb: PrjDB,
    rawInputs: Record<string, unknown>,
    inheritedDefaults: Record<string, JsonValue>,
    options: RunOptions,
    mcpClients: McpClientCache,
    state: PacRunState,
    agentExecutor: IAgentExecutor,
): Promise<ExecutionResult> {
    const {
        validateInputs = true,
        isRoot = false,
        stepPath = "1",
        parentTraceId,
        allowBodyFallback: rawAllowBodyFallback,
    } = options;

    // `_BI_input` 是否允许读 ctx.cmd.body：默认取 isRoot，
    // 但 run_cap 场景需要 isRoot=false + allowBodyFallback=true —— 二者解耦。
    const allowBodyFallback = rawAllowBodyFallback ?? isRoot;

    if (ctx.isAborted) return { text: "", usage: undefined };

    // 1. 输入校验
    let inputs = rawInputs;
    if (validateInputs) {
        const parsed = compiled.inputSchema.safeParse(rawInputs);
        if (!parsed.success) {
            Logger.warn(
                `[PAC][step=${stepPath}] ${compiled.name} 输入校验失败(将以原值运行):`,
                {
                    issues: parsed.error.issues.map(
                        (i) => `${i.path.join(".") || "<root>"} ${i.message}`,
                    ),
                    received: rawInputs,
                },
            );
        } else {
            inputs = parsed.data as Record<string, unknown>;
        }
    }

    const effectiveDefaults: Record<string, JsonValue> = {
        ...inheritedDefaults,
        ...compiled.ownDefaults,
    };
    const settings = resolveEffectiveSettings(compiled.settings, ctx.settings);
    const persist = state.persist;
    const shouldStream = isRoot ? settings.streaming : true;
    const subHistoryLimit = isRoot ? null : resolveSubAgentHistoryLimit(settings.history);
    const histEnabled = isRoot ? settings.history !== 0 : subHistoryLimit !== 0;

    // 本轮消息的持久化 mode 快照：
    //   - 优先取 `options.persistMode`（由 PacAgent.run 在入口一次算好并透传）；
    //   - 未提供时按 `ctx.mode === "cmd"` 现算一次兜底（兼容 runSubAgent / 外部直接
    //     调用 runWithInputs 且无 state 的场景）。
    //
    // 所有下游持久化点（user content/mode、assistant 占位 upsert、finishRootMessage、
    // startRootMessage.mode）都必须使用**本变量**，不要再读 ctx.mode 重算，否则会
    // 引入「占位写 cmd、收尾覆盖 null」的时序事故。
    const persistMode: "cmd" | null = options.persistMode !== undefined
        ? options.persistMode
        : (ctx.mode === "cmd" ? "cmd" : null);

    // 2. 模型选择
    const modelOptions = resolveModelOptions(
        ctx,
        compiled.config.requireModel,
        compiled.config.model,
    );
    const model = getSmartModel(modelOptions, ctx);
    const providerId = model?.provider ?? "unknown";
    const modelId = model?.modelId ?? "unknown";
    state.modelInfo = { providerId, modelId };

    // 3. Trace 初始化
    // 内部键用于本次 run 中跨函数稳定定位同一节点;对外一律使用注册表产出的 UUID.
    const agentSeq = nextSeq(state.counters, `agent:${compiled.id}`);
    const agentInternalKey = `agent:${compiled.id}:${agentSeq}`;
    const agentTraceNodeId = state.idRegistry.getOrCreate(agentInternalKey);
    const agentIdentity = {
        id: agentTraceNodeId,
        name: compiled.name,
        model: `${providerId}::${modelId}`,
    };

    const agentCtx: AgentContext = {
        agentTraceNodeId,
        agentIdentity,
        startedAt: Date.now(),
    };

    if (isRoot) {
        // Root Agent：保存本轮 user 消息 + assistant 占位消息。
        const userMsgId = ctx.msgId;

        if (persist) {
            prjdb.updateSessionTitle(
                ctx.sessId,
                truncate(ctx.cmd?.body || ConstUntitled),
            );
            const cmdArgs = isPlainObject(ctx.cmd?.args) ? ctx.cmd.args : undefined;

            // 用户消息持久化使用 `cmd.orig`（**原始用户输入**，包含 `/cmd ...` 前缀），
            // 而不是 `cmd.body`（已剥离命令后的可读内容）。
            //
            // 理由：
            //  - `orig` 才是用户真实输入，历史回放 / 导出 / 增量场景必须看到原貌；
            //  - `body` 是命令解析后用于执行的内容，语义上仅服务"本次运行"，
            //    **绝不**应进入持久化——否则一旦 cmd 前缀进入历史就再也无法
            //    还原「这其实是一条命令」，且会与 `mode=cmd` 的成对语义冲突；
            //  - `orig` 字段绝不参与任何计算，只用于持久化（这是约定）。
            //
            // fallback 到 body 是纯防御：正常路径下 `cmd.orig` 总是有值，
            // 只有上游实现异常时（例如旧 ctx 未填 orig）才回落到 body，
            // 保证消息不落空内容。
            prjdb.saveMessage({
                id: userMsgId,
                sessionId: ctx.sessId,
                role: "user",
                content: ctx.cmd?.orig ?? ctx.cmd?.body ?? "",
                files: ctx.files || [],
                // 如果 ctx 未提供 UserMessage 的 timestamp，可能会导致用户请求在对应 AI 发言之后！
                timestamp: ctx.timestamp || Date.now(),
                mode: persistMode,
                extra: cmdArgs ? { args: cmdArgs } : {},
            });

            // 为 Root 创建助手消息记录 (若不存在 / 幂等 upsert)。
            //
            // 双保险：assistant 占位消息在 `core.ts:createAssistantMessageId` 里
            // 已用**同一 persistMode 快照**写入过 mode；此处再 upsert 一次，能覆盖
            // "占位消息在 createAssistantMessageId 与此刻之间被其它路径写脏"的罕见
            // 情况。由于两次都使用 options.persistMode，不会出现"占位写 cmd、
            // 这里覆盖成 null" 的错位。
            prjdb.saveMessage({
                id: state.messageId,
                sessionId: ctx.sessId,
                role: "assistant",
                content: "",
                timestamp: Date.now(),
                mode: persistMode,
            });
        }

        // message.start 事件显式携带 persistMode：客户端无需等 message.end
        // 就能把 AI message 标记为 cmd 响应。
        startRootMessage(ctx, state, agentIdentity, persistMode);
    }

    startAgentTrace(
        ctx,
        prjdb,
        state,
        agentTraceNodeId,
        compiled.name,
        { providerId, modelId },
        agentIdentity,
        parentTraceId,
    );

    if (!isRoot) {
        agentCtx.inputNodeId = createInputNode(ctx, prjdb, state, agentTraceNodeId, inputs);
    }

    // 4. 构建 messages
    const tools = await materializeTools(
        compiled,
        ctx,
        effectiveDefaults,
        mcpClients,
        stepPath,
        state,
        agentTraceNodeId,
        agentExecutor,
        isRoot ? ctx.tools : undefined,
        isRoot ? ctx.skills : undefined,
    );

    // 仅主 agent 注入动态附件读取工具。子 agent 不注入。
    // 工具名独立为 ATTACHMENT_READ_TOOL_NAME，不会覆盖 tooldb 的 file_to_markdown；
    // 若用户已配置同名工具，跳过注入并告警，绝不覆盖已有工具。
    if (isRoot) {
        const attachmentTool = createAttachmentMarkdownTool(ctx);
        if (attachmentTool) {
            if (tools[ATTACHMENT_READ_TOOL_NAME]) {
                Logger.error(
                    `[PAC] 主 agent 已存在同名工具 ${ATTACHMENT_READ_TOOL_NAME}，跳过动态附件工具注入`,
                );
            } else {
                tools[ATTACHMENT_READ_TOOL_NAME] = attachmentTool;
            }
        }
    }

    // Compaction 支持：让 AI 在 loop 中主动压缩上下文（替换 instruction /
    // 重置 userMessage）。
    //
    // ── 架构说明（新契约，务必与 tooldb/tools/meta-tools/compact.ts 对齐）──
    //
    // 【旧方案 — 已废弃】execution.ts 内 closure 持有 `pendingCompact`，
    // 由 tool 通过 `createCompactContextTool({ onCompact })` 注入的闭包回写。
    // 此方案的两个致命问题：
    //   1. `invoke_tool` 等"转发型元工具"一旦按 `target.execute(input)` 调用，
    //      丢失第二个 options 参数 → 闭包引用的 target execute 是 tooldb 注册的
    //      另一实例（无 onCompact）→ 或反过来，闭包引用的实例始终没被触发；
    //      表现为「工具可以调用但不生效」。
    //   2. 用户在 PAC 文件 frontmatter `tools` 显式声明 `compact_context` 时，
    //      走 tooldb 注册路径生成的实例**没有 onCompact 回调**；同时
    //      `tools[COMPACT_CONTEXT_TOOL_NAME]` 已被占用 → 我们自动注入被跳过 →
    //      最终形成一个「已注册但无法写入 compaction」的死工具。
    //
    // 【新方案】`ToolLoopAgent({ toolContext })` 传入一个**共享对象**；
    // 每个 tool 的 `execute(input, options)` 第二参数 `options.context`
    // 就是该对象。`compactTool.execute` 只需
    //     options.context.compact.pending = { instruction?, userMessage? }
    // 即可写入，无需任何 closure。
    //
    // 由此带来的性质：
    //   - **任意调用路径都生效**：直接调用、`invoke_tool` 转发、跨 agent 通过
    //     `run_cap` 触发 —— 只要链路上 options 没被丢弃；
    //   - **无同名冲突**：tooldb 注册版与 execution.ts 注入版共享同一个
    //     context 通道，功能完全等价，因此无需"if 已存在就跳过注入"的补丁；
    //     系统版在本次 run 内**始终覆盖**（保证 compact 语义一定可用），
    //     即便用户此前显式声明过一个"没接线"的同名工具。
    //
    // 【作用域】`toolContext` 是 per-executeAgent 的局部变量（不落 PacRunState，
    // 不进 ctx.setVar）—— 只在本次 agent 执行的生命周期内有效，父子 agent 天然
    // 隔离（每次 executeAgent 各自 create 一份 toolContext）。
    //
    // 【消费协议】
    //   写入方：`tools.compact_context.execute(input, options)`
    //           → 写 `options.context.compact.pending`（即本 toolContext）；
    //   消费方：`prepareStep` 每个 step 之前读 `toolContext.compact.pending`
    //           并清空，返回 `{ system / messages }` 覆盖。
    //
    // 保留 TOOL 冲突判断的历史注释（仅作参考，不再执行）：这里曾有一份
    // `if (tools[COMPACT_CONTEXT_TOOL_NAME]) { warn + skip } else { ...注入... }`
    // 分支，因上述旧方案缺陷而设；新方案下已删除。
    const toolContext: PacToolContext = { compact: {} };

    // // 无条件注入系统版 compact_context，语义明确、不留死角：
    // //   - 用 AI SDK 的 `tool()` 包装 tooldb 里的 ToolDefinition（compactTool）；
    // //   - **必须透传第二个参数 `opts`**（AI SDK 的 ToolCallOptions），
    // //     其中的 `opts.context` 即 `ToolLoopAgent({ toolContext })` 设置的对象；
    // //   - 一旦这里漏传 opts，compactTool.execute 读不到 context —— 表现为
    // //     "工具看起来很成功但 prepareStep 永远读不到 pending"，
    // //     这正是旧方案里同名工具"看似注册成功"的翻版。
    // tools[COMPACT_CONTEXT_TOOL_NAME] = tool({
    //     description: compactTool.description,
    //     inputSchema: compactTool.inputSchema,
    //     execute: (input, opts) => compactTool.execute(input, opts),
    // });

    // 一次渲染同时拿到 system 与 user：I/O（输入 / 历史 / 会话快照）只做一次。
    const { system, user: userText } = await renderPrompts(
        compiled, ctx, state, inputs, effectiveDefaults, isRoot, allowBodyFallback,
    );
    const userMessage: ModelMessage = { role: "user", content: userText };

    // 根 agent 历史来自 PrjDB.messages；子 agent 历史来自当前 PacRunState 的内存 Map。
    // 子 agent 的 history: null 等效 0，history: -1 才表示全部。
    // 子 agent 采取「读快照 → 执行 → 同步 append 一对」的并发模型：
    // 这里只读快照，执行完毕（成功/失败/中断）后统一追加一对 user/assistant，
    // append 函数体内无 await，天然原子，因此并发同 agentId 调用不会互相覆盖。
    //
    // **cmd 语义**：
    //   - 「一次性命令，不参与对话历史」由 **历史过滤** 承担
    //     （见 history.ts 的成对丢弃 cmd：读历史时排除 cmd 的 user + 紧随的 assistant）。
    //   - **当前轮**的 user 消息就是本次要执行的命令内容**本身**，必须进入 messages，
    //     否则：
    //       · LLM 看不到本次要执行什么；
    //       · 若历史为空，messages 会变成 []，触发
    //         `Invalid prompt: messages must not be empty`。
    //   - `loadPriorMessages` 通过 excludeMessageIds 已把 ctx.msgId / 占位 assistant
    //     排除，故本条 user 不会在 prior 中重复出现。
    //
    // **front matter settings.history 的响应**：
    //   - 根 agent：`settings.history` 语义为 null/-1 → 全部；0 → 关闭；N>0 → 最近 N 条；
    //     通过 `loadPriorMessages` 的 `truncateHistory` 落地；
    //   - 子 agent：走 `resolveSubAgentHistoryLimit(settings.history)`，null/-1→全部、
    //     0→关闭、N>0→最近 N 条；本 run 读快照、run 末 append 一对，二者共用同一 limit，
    //     保证「读多少 / 写多少」严格对称，不会出现写入后被自身 limit 截掉一方的错位。
    const prior = isRoot
        ? await loadPriorMessages(
            ctx,
            compiled.id,
            settings.history,
            histEnabled,
            true,
            [ctx.msgId, state.messageId],
        )
        : loadSubAgentPriorMessages(state, compiled.id, subHistoryLimit);

    // 本轮 user 消息**无条件**进入 messages 序列。
    // cmd / 非 cmd 的差异只体现在：cmd 在本轮会被持久化时标记 mode=cmd，
    // 从而在**后续**的历史查询中被成对剔除（不污染对话上下文）。
    const messages: ModelMessage[] = [...prior, userMessage];

    ctx.debug(
        `[PAC][step=${stepPath}] 进入 ${compiled.name} ` +
        `(isRoot=${isRoot}, tools=${Object.keys(tools).length}, shouldStream=${shouldStream}, ` +
        `reasoning=${settings.reasoning}, history=${prior.length}, ` +
        `maxSteps=${settings.maxSteps}, timeout=${JSON.stringify(settings.timeout)}, ` +
        `persist=${persist}, mode=${persistMode ?? "normal"})` +
        `useTemplate=${settings.useTemplate}`,
        { inputs },
    );

    Logger.debug(
        `[PAC][step=${stepPath}] run ${compiled.name} (isRoot=${isRoot})\n` +
        `────────── SYSTEM PROMPT ──────────\n${system}\n` +
        `────────── MESSAGES (${messages.length} total, last is current user) ──────────\n` +
        `${JSON.stringify(messages, null, 2)}\n` +
        `────────────────────────────────────`,
    );

    // 5. 构建 Agent
    // 顶层 reasoning 由 AI SDK 跨 provider 映射到原生推理等级，不再手写预算/effort。
    // Google 需要额外 includeThoughts 才会以 reasoning-delta 返回思考内容，
    // 属于 display 设置，与顶层 reasoning 组合使用（见 AI SDK reasoning 文档）。
    const providerOptions = settings.reasoning === "provider-default"
        ? undefined
        : { google: { thinkingConfig: { includeThoughts: true } } };

    const toolCallTraces = new Map<string, ToolCallTraceInfo>();
    const callbacks = createToolCallbacks(
        compiled,
        ctx,
        state,
        prjdb,
        agentTraceNodeId,
        stepPath,
        toolCallTraces,
    );

    // const toolsContext:Record<string,unknown> = {};
    // toolsContext[]

    const agent: AnyToolLoopAgent = new ToolLoopAgent({
        model,
        instructions: system,
        stopWhen: isStepCount(settings.maxSteps),
        tools,
        reasoning: settings.reasoning,
        // 共享 context：所有 tool 的 execute 第二参数 `options.context`
        // 都拿到这同一份对象；compact_context 写入 pending，prepareStep 读取。
        // 该选项名为 AI SDK v7 的 ToolLoopAgent({ toolContext }) 契约。
        toolsContext: {
            "compact_context": toolContext
        },
        ...(providerOptions !== undefined ? { providerOptions } : {}),
        ...(settings.temperature !== undefined ? { temperature: settings.temperature } : {}),
        ...(settings.maxOutputTokens !== undefined ? { maxOutputTokens: settings.maxOutputTokens } : {}),
        ...(settings.toolCallConcurrency !== undefined ? { toolCallConcurrency: settings.toolCallConcurrency } : {}),
        ...(settings.strict !== undefined ? { strict: settings.strict } : {}),
        onToolExecutionStart: callbacks.onToolExecutionStart,
        onToolExecutionEnd: callbacks.onToolExecutionEnd,
        onError: (ev: { error: unknown }) => {
            const msg = `发生内部错误(第[${stepPath}]步): ${getErrorMessage(ev.error)}`
            const from = `${compiled.name}`;
            Logger.warn(from, msg);
            ctx.prj.notify("toast", {
                type: "error",
                msg,
                from
            });
        },
        // 语义（与 compact_context 的 input 对齐）：
        //   - undefined / null：该字段不做替换（与省略字段等价）；
        //   - string（含空串）：用该字符串替换。
        //
        // 用 radashi.isString(...) 作判定：
        //   - null / undefined / 非字符串一律忽略（与原"!==undefined && !==null"
        //     逻辑语义等价）；
        //   - 空串 "" 视为合法字符串，仍然执行替换（保留原语义）。
        //
        // 覆盖规则（AI SDK v7）：
        //   - instruction → 返回 `system`（step-level override，整个 system 替换）；
        //   - userMessage → 返回 `messages`（**整个** messages 替换）。
        //     丢弃历史是用户主动要求压缩的预期语义：AI 明确选了 reset，
        //     之后的对话从这条新 user 消息重新开始。
        //
        // **健壮性**：prepareStep 一旦抛错，AI SDK 会中断整个 loop。
        // 压缩是"可选"操作，一个坏掉的 compact 不该炸掉整次 run——因此这里
        // 整体包 try/catch，任何分支失败都降级为"本次不做替换，继续原样执行"。
        //
        // **消费与清空**：`pending` 必须读一次就清空，否则下一 step prepareStep
        // 会重复应用同一次压缩（AI SDK 每个 step 都会调 prepareStep）。
        prepareStep: ({ stepNumber }: { stepNumber: number }) => {
            const slot = toolContext.compact;
            if (!slot?.pending) return undefined;

            const compact = slot.pending;
            slot.pending = undefined;

            try {
                const update: { system?: string; messages?: ModelMessage[] } = {};

                if (isString(compact.instruction)) {
                    update.system = compact.instruction;
                }

                if (isString(compact.userMessage)) {
                    update.messages = [
                        { role: "user", content: compact.userMessage },
                    ];
                }

                if (
                    update.system === undefined &&
                    update.messages === undefined
                ) {
                    // 两字段都缺失合法 string —— AI 摆了空字段或只传了非法类型。
                    // 工具层其实已经过滤过（不会写 pending），这里再判一次是
                    // 防御未来 compact.ts 实现变化。
                    Logger.debug(
                        `[PAC][step=${stepPath}] ${compiled.name}: compaction 请求了空替换，已跳过 @step=${stepNumber}`,
                    );
                    return undefined;
                }

                Logger.debug(
                    `[PAC][step=${stepPath}] ${compiled.name}: 应用 compaction @step=${stepNumber}`,
                    {
                        systemReplaced: update.system !== undefined,
                        messagesReplaced: update.messages !== undefined,
                    },
                );

                return update;
            } catch (e) {
                // 防御：任何未知失败都降级为"本次不替换"，保证 loop 不被打断。
                Logger.warn(
                    `[PAC][step=${stepPath}] ${compiled.name}: 应用 compaction 失败，已跳过本次替换`,
                    e,
                );
                return undefined;
            }
        },
    } as never);

    // 6. 执行
    let finalText = "";
    let usage: unknown = undefined;
    let failure: unknown = undefined;
    const deltaBuffer = new MessageDeltaBuffer();

    try {
        if (shouldStream) {
            let streamSuccess = false;
            try {
                const r = await streamAgent(
                    agent,
                    messages,
                    ctx,
                    settings,
                    state,
                    agentTraceNodeId,
                    deltaBuffer,
                    prjdb,
                    isRoot,
                    !isRoot,
                    (reasoningId, outputId) => {
                        agentCtx.reasoningNodeId = reasoningId;
                        agentCtx.outputNodeId = outputId;
                    },
                );
                finalText = r.text;
                usage = r.usage;
                streamSuccess = true;
            } catch (streamErr) {
                if (!ctx.isAborted) {
                    const errMsg = `第[${stepPath}]步，流式执行失败，回退到到非流式继续执行:${getErrorMessage(streamErr)}`;
                    Logger.warn(
                        errMsg
                    );
                    ctx.prj.notify("toast", {
                        type: "warning",
                        msg: truncate(errMsg, 99),
                        from: compiled.name
                    });
                }
            }

            if (!streamSuccess) {
                const r = await generateAgent(agent, messages, ctx, settings);
                finalText = r.text;
                usage = r.usage;

                if (!isRoot && finalText) {
                    const now = Date.now();
                    agentCtx.outputNodeId = state.idRegistry.getOrCreate(
                        `${agentInternalKey}:output`,
                    );
                    const outputNode = {
                        id: agentCtx.outputNodeId,
                        kind: "output" as const,
                        status: "success" as const,
                        title: "输出",
                        detail: finalText,
                        streaming: false,
                        finishedAt: now,
                    };
                    if (persist) {
                        prjdb.upsertTrace(state.messageId, agentTraceNodeId, outputNode);
                    }
                    ctx.report({
                        type: "trace.start",
                        messageId: state.messageId,
                        parentId: agentTraceNodeId,
                        node: outputNode,
                    });
                    ctx.report({
                        type: "trace.end",
                        messageId: state.messageId,
                        nodeId: agentCtx.outputNodeId,
                        patch: {
                            status: "success",
                            finishedAt: now,
                        },
                    });
                }
            }
        } else {
            const r = await generateAgent(agent, messages, ctx, settings);
            finalText = r.text;
            usage = r.usage;

            if (!isRoot && finalText) {
                const now = Date.now();
                agentCtx.outputNodeId = state.idRegistry.getOrCreate(
                    `${agentInternalKey}:output`,
                );
                const outputNode = {
                    id: agentCtx.outputNodeId,
                    kind: "output" as const,
                    status: "success" as const,
                    title: "输出",
                    detail: finalText,
                    streaming: false,
                    finishedAt: now,
                };
                if (persist) {
                    prjdb.upsertTrace(state.messageId, agentTraceNodeId, outputNode);
                }
                ctx.report({
                    type: "trace.start",
                    messageId: state.messageId,
                    parentId: agentTraceNodeId,
                    node: outputNode,
                });
                ctx.report({
                    type: "trace.end",
                    messageId: state.messageId,
                    nodeId: agentCtx.outputNodeId,
                    patch: {
                        status: "success",
                        finishedAt: now,
                    },
                });
            }
        }
    } catch (e) {
        failure = e;
    }

    // 7. 清理与完成
    //
    // 子 agent 历史提交的时序（保证 "executeAgent 返回" 时历史已落定）：
    //   - 中断：append SYSTEM_FAILURE_MARKER（成对，避免孤立 user）
    //   - 失败：append SYSTEM_FAILURE_MARKER 后 throw（父 agent 收到异常）
    //   - 成功：append finalText
    // 所有 append 均为同步原子操作，不持有任何锁。
    if (ctx.isAborted) {
        handleAbort(ctx, prjdb, state, agentCtx, stepPath, compiled.name, isRoot);
        if (!isRoot) {
            appendSubAgentHistory(
                state,
                compiled.id,
                subHistoryLimit,
                userMessage,
                SYSTEM_FAILURE_MARKER,
            );
        }
        return { text: "", usage: undefined };
    }

    // 只有根 agent 的 deltaBuffer 才代表当前 assistant message 的正文增量。
    // 子 agent 的正文已经只写自己的 output trace，不能 flush 到根 message。
    if (isRoot) {
        deltaBuffer.flush(
            persist ? prjdb : undefined,
            persist ? state.messageId : undefined,
        );
    }

    if (failure) {
        handleFailure(ctx, prjdb, state, agentCtx, failure);
    } else {
        finishAgentTrace(ctx, prjdb, state, agentCtx, usage as ModelUsage | undefined);
    }

    if (isRoot) {
        // Root agent: 结束消息并通过 prjdb.finishMessage 持久化内容 / isError / agent / mode。
        // 子 agent: 不写 messages 表,inputs/output 已通过 trace 节点保留.
        //
        // 传入 persistMode 是**幂等**的：若 createAssistantMessageId / 占位 upsert
        // 已写入正确值，此处保持一致；若任何环节被跳过，这里补写，作为最后一道护栏。
        finishRootMessage(
            ctx,
            prjdb,
            state,
            finalText,
            usage,
            agentIdentity,
            failure,
            persistMode,
        );
    }

    if (failure !== undefined) {
        if (!isRoot) {
            appendSubAgentHistory(
                state,
                compiled.id,
                subHistoryLimit,
                userMessage,
                SYSTEM_FAILURE_MARKER,
            );
        }
        throw failure;
    }

    if (!isRoot) {
        appendSubAgentHistory(
            state,
            compiled.id,
            subHistoryLimit,
            userMessage,
            finalText,
        );
    }

    ctx.debug(`[PAC][step=${stepPath}] 完成 ${compiled.name}`, {
        output: finalText,
        usage,
    });

    return { text: finalText, usage };
}