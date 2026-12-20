// packages/main/src/libs/blueprint/capability/local/agent/execution.ts

import { ConstUntitled } from "$libs/const.js";
import { getSmartModel } from "$libs/model/index.js";
import type { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { configService } from "$libs/store/index.js";
import { buildAiTool } from "$libs/tooldb/builder.js";
import { compactContextToolDef } from "$libs/tooldb/tools/meta-tools/compact.js";
import { compactContextToolName } from "$libs/tooldb/tools/meta-tools/names.js";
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
import { explainModelError } from "./errors.js";
import { applyInterject } from "./execution.interject.js";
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

/**
 * 上下文窗口 fallback。
 *
 * 当 `configService().getModelByRef(provider::modelId)` 查不到 `inctx`
 * （模型未在 UI 里配置窗口大小 / 该 provider 未知）时，按 1M 处理并 warn。
 * 这样压缩阈值检测逻辑不会因缺失元数据而崩溃，且阀值默认高达 1M，
 * 不会过早触发压缩——失败的代价是"该压缩时没压缩"，而不是"不该压缩时偏偏压缩"。
 */
const FALLBACK_CONTEXT_LIMIT = 1024 * 1024;
/** `compact_ratio` 兜底，与 AppConfig 默认值保持一致。 */
const FALLBACK_COMPACT_RATIO = 0.9;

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
    // ── 架构说明（新契约）──
    //
    // 【写入通道】`ToolLoopAgent({ toolsContext })` 传入一个**共享对象** keyed by
    // `compactContextToolName`；每个 tool 的 `execute(input, options)` 第二参数
    // 的 `options.context` 就是这份对象。`compactTool.execute` 只需
    //     options.context.compact.pending = { instruction?, userMessage? }
    // 即可写入，无需任何 closure。
    //
    // 【作用域】`toolContext` 是 per-executeAgent 的局部变量（不落 PacRunState、
    // 不进 ctx.setVar）—— 只在本次 agent 执行的生命周期内有效，父子 agent 天然
    // 隔离（每次 executeAgent 各自 create 一份 toolContext）。
    //
    // 【消费协议】
    //   写入方：`tools[compactContextToolName].execute(input, options)`
    //           → 写 `options.context.compact.pending`；
    //   消费方：`prepareStep` 每个 step 之前读 `toolContext.compact.pending`
    //           并清空，返回 `{ system / messages }` 覆盖。
    //
    // 【工具注入策略 — 按需动态注入】
    // `compact_context` **不预先挂在 tools 上**（省 tool schema token）。
    // 而是在 `prepareStep` 里按上下文占用阀值**动态注入**：
    //   - 阀值内：tools 里没有 compact_context，模型看不到它，不增 schema 开销；
    //   - 首次超阀值：若 tools 里还没有 compact_context，则
    //       `tools[compactContextToolName] = buildAiTool(compactContextToolDef)`
    //     注入之；同时通过 `instructions` 覆盖给模型一条"上下文过高，请压缩"
    //     系统提示（该提示 carry-forward 到后续 step，只注入一次）；
    //   - 已注入后：工具持续存在于 tools 上，模型可以随时调用。
    //
    // ⚠️ **关键假设**（务必在心里确认）：`ToolLoopAgent` 内部每 step 会**重新读取**
    // 我们传入的 `tools` 引用，而不是 loop 入口快照一份副本。因此 `prepareStep`
    // 内修改 `tools[compactContextToolName]` 对后续 step 生效。
    // 若哪天升级 AI SDK 后发现工具未生效（模型收不到 compact_context schema），
    // 则改为在 loop 入口就以 activeTools 的方式声明"存在但需手动启用"，
    // 或直接在 loop 前注入 + 依靠系统提示引导模型调用。
    const toolContext: PacToolContext = { compact: {} };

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

    // ── 上下文压缩阀值检测所需的共享状态（本次 executeAgent 作用域内） ──
    //
    // - lastStepUsage：最近一次模型调用的 usage。写入方：`onLanguageModelCallEnd`；
    //   读取方：`prepareStep`（计算上下文占用 / 上下文窗口的比率）。
    // - stepCounter：每步递增，用于给 `message.usage` 事件的 `stepNumber` 编号。
    //   注意：**per-agent** 独立计数（每个 executeAgent 实例都从 1 开始）。
    //   多 agent 并发/串行时，`stepNumber` 在不同 agent 间会重复；
    //   客户端按 `messageId` 累积总 usage 不受影响（线性相加即可）。
    // - compactAdvertised：是否曾经向模型注入过"上下文过高"的系统提示。
    //   该提示通过 `instructions` 覆盖加入，AI SDK 语义下会 carry-forward 到后续
    //   step，所以只需注入一次；后续步骤重新进入 `prepareStep` 时不会重复拼接。
    // - compactToolInjected：是否已经动态注入过 `compact_context` 工具。
    //   与 `compactAdvertised` 同生命周期，仅注入一次防重复覆盖。
    // - cachedContextLimit：当前 agent 的模型上下文窗口。首次使用时按
    //   `providerId::modelId` 查 `configService().getModelByRef()` 读取 `inctx`；
    //   查不到则按 1M 兜底并 warn。之后复用，避免每个 step 都查 config。
    //
    // 因为这段声明在本次 executeAgent 内，父子 agent 天然隔离；生命周期与 AI SDK
    // loop 严格一致（每次 executeAgent 独立一份）。
    let lastStepUsage: ModelUsage | undefined = undefined;
    let stepCounter = 0;
    let compactAdvertised = false;
    let compactToolInjected = false;
    let cachedContextLimit: number | undefined = undefined;

    /**
     * 懒加载上下文窗口，并缓存结果到 `cachedContextLimit`。
     *
     * 首次调用会读一次 `configService().getModelByRef(...)`；
     * 后续调用直接返回缓存值。读取时机在 `onLanguageModelCallEnd`
     * 和 `prepareStep` 都可能发生，但两者都通过本函数读取，不会重复查询。
     */
    const ensureContextLimit = (): number => {
        if (cachedContextLimit !== undefined) return cachedContextLimit;
        const modelRef = `${providerId}::${modelId}`;
        try {
            const modelInfo = configService().getModelByRef(modelRef);
            const inctx = modelInfo?.inctx;
            if (typeof inctx === "number" && inctx > 0) {
                cachedContextLimit = inctx;
                return cachedContextLimit;
            }
        } catch (e) {
            Logger.warn(
                `[PAC][step=${stepPath}] 读取模型 ${modelRef} 的 inctx 失败，将按 1M 兜底`,
                e,
            );
        }
        Logger.warn(
            `[PAC][step=${stepPath}] 未在配置中找到模型 ${modelRef} 的 inctx，` +
            `上下文窗口按 1M (${FALLBACK_CONTEXT_LIMIT}) 兜底处理。`,
        );
        cachedContextLimit = FALLBACK_CONTEXT_LIMIT;
        return cachedContextLimit;
    };

    /**
     * 读取压缩阀值（0~1）。（防御性读取：schema 未来可能未同步 default）
     * 每次 prepareStep 都重新读，允许运行中通过 `set("compact_ratio", ...)` 动态生效。
     */
    const readCompactRatio = (): number => {
        const raw: unknown = configService().get("compact_ratio");
        return typeof raw === "number" && raw > 0 && raw <= 1
            ? raw
            : FALLBACK_COMPACT_RATIO;
    };

    // 插话提示的 flush 标志：
    //   - applyInterject 注入插话块时置 true；
    //   - 下一次无插话的 prepareStep 会消费该标志并清回原 system。
    //
    // 用对象持有（而非裸 boolean）是因为 applyInterject 需要直接改它；
    // 对象传递比"函数返回新值 → 调用方赋值"更直观，也避免控制流收窄坑。
    const interjectFlushHolder = { pending: false };

    const agent: AnyToolLoopAgent = new ToolLoopAgent({
        model,
        instructions: system,
        stopWhen: isStepCount(settings.maxSteps),
        tools,
        reasoning: settings.reasoning,
        // 共享 context：所有 tool 的 execute 第二参数 `options.context`
        // 都拿到这同一份对象；compact_context 写入 pending，prepareStep 读取。
        // key 用 `compactContextToolName` 常量，与动态注入的工具名保持一致。
        // 该选项名为 AI SDK v7 的 ToolLoopAgent({ toolContext }) 契约。
        toolsContext: {
            [compactContextToolName]: toolContext,
        },
        ...(providerOptions !== undefined ? { providerOptions } : {}),
        ...(settings.temperature !== undefined ? { temperature: settings.temperature } : {}),
        ...(settings.maxOutputTokens !== undefined ? { maxOutputTokens: settings.maxOutputTokens } : {}),
        ...(settings.toolCallConcurrency !== undefined ? { toolCallConcurrency: settings.toolCallConcurrency } : {}),
        ...(settings.strict !== undefined ? { strict: settings.strict } : {}),
        onToolExecutionStart: callbacks.onToolExecutionStart,
        onToolExecutionEnd: callbacks.onToolExecutionEnd,
        /**
         * 每次 LanguageModel 调用完成后触发（tool 执行之前）。
         *
         * 我们用它做三件事：
         *   1. 把本次 step 的 usage 存进 `lastStepUsage`，供下一轮 `prepareStep`
         *      做上下文占用阀值判定。
         *   2. 懒加载上下文窗口 `cachedContextLimit`（首次触发时读 config），
         *      以便事件上报时携带。
         *   3. 通过 `message.usage` 事件上报给客户端，让 UI 能按 step 展示用量 /
         *      累计用量，不必等 message.end；同时附带当前模型的 `contextLimit`，
         *      客户端无需再自己查模型配置。
         *
         * **作用域：所有 agent 都会上报**（根 / 普通 subAgent / run_cap 触发的
         * 独立 run），不再判断 `isRoot`。
         *
         * 归属逻辑：
         *   - 普通 subAgent（runSubAgent）：共享父 `state`，`state.messageId`
         *     与父 agent 相同 → 事件归到同一条 assistant message 上，客户端按
         *     messageId 累加得到本轮总消耗。
         *   - run_cap 独立 run：`state.messageId` 是独立生成的（客户端可能不认
         *     识该 id），上报后会成为「孤儿 message.usage」；客户端按 messageId
         *     匹配不到时忽略即可。这与此前 trace.* 孤儿事件的降级策略一致。
         *
         * **traceId（新增）**：本 step 所属 agent 的 trace 节点 UUID。携带此字段
         * 后，客户端可以把 usage 精准累加到对应 agent trace 节点上：
         *   - 实时展示「当前上下文占用」(circular-progress)；
         *   - 与「累计花费」(usageBadge) 分开展示；
         * 不携带 traceId 时，客户端只能把用量归到 message 级总量上（会丢失每只
         * agent 的细分粒度）。
         *
         * stepNumber 说明：**per-agent** 独立从 1 开始；不同 agent 间可能重复。
         * 仅用于服务端感知本 agent 内的步序，以及客户端本地逐 step 展示；
         * 累积合并（跨 agent 汇总到同一消息）请按 `messageId` 做线性相加，
         * 与 `stepNumber` 无关。
         */
        onLanguageModelCallEnd: (ev: { usage?: ModelUsage }) => {
            if (!ev?.usage) return;
            lastStepUsage = ev.usage;
            stepCounter++;

            // 懒加载 contextLimit —— 上报事件前保证已知。
            const contextLimit = ensureContextLimit();

            // 无脑上报：所有 agent（根 / 子 / run_cap）都发事件。
            // traceId 让客户端能按 agent 维度累加；contextLimit 让客户端无需查模型配置。
            ctx.report({
                type: "message.usage",
                messageId: state.messageId,
                traceId: agentTraceNodeId,
                usage: ev.usage,
                stepNumber: stepCounter,
                contextLimit,
            });
        },
        onError: (ev: { error: unknown }) => {
            Logger.warn(
                `[PAC] 发生内部错误(第[${stepPath}]步) ${compiled.name}:`,
                ev.error,
            );
            ctx.prj.notify("toast", {
                type: "error",
                msg: explainModelError(ev.error, { from: compiled.name }),
                from: compiled.name,
            });
        },
        // prepareStep 的职责（按顺序）：
        //   (A) 消费 compact_context 写入的 pending（instruction / userMessage 覆盖）；
        //   (B) 上下文占用阀值检测：若最近一次调用的 totalTokens / inctx 达到
        //       compact_ratio：
        //        · 首次 → 动态注入 compact_context 工具（若 tools 里尚无）；
        //        · 首次 → 向 instructions 追加"请压缩"系统提示；
        //        · 每次 → 更新提示中的占用百分比（仅首次注入提示时用）。
        //
        // 两者都包在独立 try/catch 里：prepareStep 一旦抛错 AI SDK 会中断整个 loop，
        // 而这两个是"可选优化"，不该炸掉主流程。
        //
        // 关于 carry-forward：
        //   - `instructions` / `messages`：文档明确"carry forward 到后续 step"，除非
        //     prepareStep 再次覆盖。因此 `compactAdvertised` 用一次性标志保证 hint
        //     只注入一次；后续步骤不必重复拼接。
        //
        // **动态注入工具**：
        //   - 首次超限时，若 `tools` 里还没有 `compact_context`，则
        //       `tools[compactContextToolName] = buildAiTool(compactContextToolDef)`
        //     注入之；后续步骤工具持续存在。
        //   - 依赖 `ToolLoopAgent` 每 step 重新读取 `tools` 引用的行为（见上方假设说明）。
        //   - 如果客户端的 tooldb 已经动态注入了同名工具（比如用户在 PAC 里显式
        //     声明），本逻辑不会覆盖它——但我们仍然会注入系统提示让模型调用它。
        prepareStep: ({ stepNumber }: { stepNumber: number }) => {
            const update: {
                instructions?: string;
                messages?: ModelMessage[];
            } = {};

            // ── (0) 插话应用 ──
            // 位置在 (A) compact 消费前面，因为：
            //   - 用户明确插入 → 优先级最高；
            //   - 若与 compact 的 instruction 覆盖冲突，由后续合并顺序保证插话
            //     内容"包住"compact（见下）。
            //
            // **关键**：此调用每个 step 都会执行，因此用户在 run 过程中任何时刻
            // 通过 `PrjRunner.interject` 写入 ctx 的插话，都会在下一个 step 边界
            // 被本 agent 认领并注入 —— 不再有"入口只泵一次漏掉"的时序问题。
            try {
                const applied = applyInterject(
                    ctx,
                    agentTraceNodeId,
                    system,
                    interjectFlushHolder,
                    stepPath,
                    compiled.name,
                    stepNumber,
                );
                if (applied?.instructions !== undefined) {
                    update.instructions = applied.instructions;
                }
            } catch (e) {
                Logger.warn(
                    `[PAC][step=${stepPath}] ${compiled.name}: 应用插话失败，已跳过`,
                    e,
                );
            }

            // ── (A) 消费 compact 请求 ──
            try {
                const slot = toolContext.compact;
                if (slot?.pending) {
                    const compact = slot.pending;
                    slot.pending = undefined;

                    if (isString(compact.instruction)) {
                        update.instructions = compact.instruction;
                    }
                    if (isString(compact.userMessage)) {
                        update.messages = [
                            { role: "user", content: compact.userMessage },
                        ];
                    }

                    if (
                        update.instructions === undefined &&
                        update.messages === undefined
                    ) {
                        // 两字段都缺失合法 string —— AI 摆了空字段或只传了非法类型。
                        // 工具层其实已经过滤过（不会写 pending），这里再判一次是
                        // 防御未来 compact.ts 实现变化。
                        Logger.debug(
                            `[PAC][step=${stepPath}] ${compiled.name}: compaction 请求了空替换，已跳过 @step=${stepNumber}`,
                        );
                    } else {
                        Logger.debug(
                            `[PAC][step=${stepPath}] ${compiled.name}: 应用 compaction @step=${stepNumber}`,
                            {
                                systemReplaced: update.instructions !== undefined,
                                messagesReplaced: update.messages !== undefined,
                            },
                        );
                    }
                }
            } catch (e) {
                Logger.warn(
                    `[PAC][step=${stepPath}] ${compiled.name}: 应用 compaction 失败，已跳过本次替换`,
                    e,
                );
            }

            // ── (B) 上下文占用阀值检测 ──
            try {
                const usage = lastStepUsage;
                // `totalTokens` 一般是 `inputTokens + outputTokens` 的简写；
                // 少数 provider 可能不返回 `totalTokens`，此处兜底。
                const totalTokens =
                    usage?.totalTokens
                    ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0));

                // 第一次 prepareStep 时没有任何 usage（step=1 的模型调用还没跑完），
                // 此时不做阀值判断。
                if (totalTokens > 0) {
                    const contextLimit = ensureContextLimit();
                    const compactRatio = readCompactRatio();
                    const ratio = totalTokens / contextLimit;
                    const ratioPct = (ratio * 100).toFixed(1);

                    // 首次超限：注入工具（若尚未注入）+ 注入系统提示（若尚未广告）
                    if (ratio >= compactRatio) {
                        // ① 动态注入 compact_context 工具（若 tools 里尚未有该键）
                        //    —— 复用 tooldb 通用构造器，与用户显式声明的版本共用
                        //    toolsContext.compact 通道。
                        const alreadyInTools =
                            tools[compactContextToolName] !== undefined;
                        if (!alreadyInTools && !compactToolInjected) {
                            try {
                                // `tools` 是 materializeTools 的引用，赋值对所有已持有该引用
                                // 的地方（包括 ToolLoopAgent 内部）都可见。
                                tools[compactContextToolName] =
                                    buildAiTool(compactContextToolDef);
                                compactToolInjected = true;
                                Logger.debug(
                                    `[PAC][step=${stepPath}] ${compiled.name}: ` +
                                    `上下文占用 ${ratioPct}% 达阀值 ${compactRatio}，` +
                                    `已动态注入工具 ${compactContextToolName} @step=${stepNumber}`,
                                    {
                                        totalTokens,
                                        contextLimit,
                                    },
                                );
                            } catch (e) {
                                Logger.error(
                                    `[PAC][step=${stepPath}] ${compiled.name}: ` +
                                    `动态注入 ${compactContextToolName} 失败，跳过`,
                                    e,
                                );
                            }
                        }

                        // ② 首次广告：向 instructions 追加系统提示（carry-forward）。
                        if (!compactAdvertised) {
                            compactAdvertised = true;

                            const hint =
                                `\n\n---\n\n⚠️ 当前上下文已占用 ${ratioPct}% ` +
                                `(${totalTokens}/${contextLimit} tokens)，` +
                                `请立即调用 \`${compactContextToolName}\` 工具压缩上下文，` +
                                `避免溢出模型上下文窗口。`;

                            // 保留本次已有 update.system（若 (A) 刚刚覆盖过），
                            // 在其基础上追加。若无则用原始 `system`。
                            update.instructions = (update.instructions ?? system) + hint;

                            Logger.debug(
                                `[PAC][step=${stepPath}] ${compiled.name}: 上下文占用 ${ratioPct}% ` +
                                `达阀值 ${compactRatio}，已注入压缩提示 @step=${stepNumber}`,
                                {
                                    totalTokens,
                                    contextLimit,
                                },
                            );
                        }
                    }
                }
            } catch (e) {
                Logger.warn(
                    `[PAC][step=${stepPath}] ${compiled.name}: 上下文压缩阀值检测失败，已跳过`,
                    e,
                );
            }

            if (
                update.instructions === undefined &&
                update.messages === undefined
            ) {
                return undefined;
            }
            return update;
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