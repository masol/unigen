// packages/main/src/libs/blueprint/capability/local/agent/execution.ts

import { getSmartModel } from "$libs/model/index.js";
import type { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { configService } from "$libs/store/index.js";
import { buildAiTool } from "$libs/tooldb/builder.js";
import { toAiTool } from "$libs/tooldb/to-ai-tool.js";
import { notifyTool } from "$libs/tooldb/tools/interaction/notify_user.js";
import { compactContextToolDef } from "$libs/tooldb/tools/meta-tools/compact.js";
import { compactContextToolName } from "$libs/tooldb/tools/meta-tools/names.js";
import { truncate } from "$libs/utils/str.js";
import type { PacToolContext } from "$types/blueprint/compact.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { ModelUsage } from "$types/shared/chat.js";
import { isStepCount, ToolLoopAgent, type ModelMessage } from "ai";
import Logger from "electron-log/main.js";
import { getErrorMessage, isPlainObject, isString } from "radashi";
import { extractFileInputs } from "../file-fields.js";
import { loadExtraToolIds } from "../loader.js";
import { resolveEffectiveSettings, resolveModelOptions } from "../settings.js";
import { renderPrompts } from "../template.js";
import { nextSeq } from "../traceid.js";
import type { CompiledPacAgent, JsonValue } from "../type.js";
import {
    buildAttachmentUserParts,
    buildAttachmentUserPartsFromPaths,
    type AttachmentUserPart,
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

    // 1.5 x-file 文件字段处理（在 zod 校验**之后**、状态初始化偏前）：
    //
    //   - 校验先跑：zod 里 file 字段等价于 `z.string()` / `z.array(z.string())`，
    //     能确保 LLM 传入的是字符串（而不是 object / 数字）；
    //   - 摘除后置：从 inputs 里删掉这些字段并取出路径串数组 —— 确保：
    //       (a) `{{input}}` / `{{inputs}}` 里看不到路径噪声（否则 LLM 会去
    //           "读" 路径而非真正看文件）；
    //       (b) `inputNodeId`（子 agent trace 的 input 节点）记录的 inputs 是
    //           干净后的形态，避免暴露中间状态；
    //   - 路径统一走 `buildAttachmentUserPartsFromPaths`（与 ctx.files 共用
    //     processAttachments 内核），进 userMessage 的多模态 content。
    //
    // `disableAttachment: true` 时跳过整个 x-file 附件转换流程，并**保留**
    // 字段在 inputs 中，避免文件路径信息被静默丢弃；此时字段退回普通字符串
    // 输入，模板 / trace 仍可见路径。空 fileFields 时跳过，零成本。
    const attachmentInjectionEnabled = !settings.disableAttachment;
    let fileInputPaths: string[] = [];
    if (attachmentInjectionEnabled && compiled.fileFields.length > 0) {
        const extracted = extractFileInputs(inputs, compiled.fileFields);
        inputs = extracted.inputs;
        fileInputPaths = extracted.paths;
    }

    const persist = state.persist;
    const shouldStream = isRoot ? settings.streaming : true;
    const subHistoryLimit = isRoot ? null : resolveSubAgentHistoryLimit(settings.history);
    const histEnabled = isRoot ? settings.history !== 0 : subHistoryLimit !== 0;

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
        const userMsgId = ctx.msgId;

        if (persist) {
            // 注意：这里不再做服务端自动标题（旧实现为截取用户输入前 N 个字符）。
            // 标题自动生成的唯一真源已移至客户端（session.store.svelte.ts 的
            // autoTitle），由客户端经 updateSessTitle RPC 回写后端；
            // 本处只负责消息落库，不再触碰 session 标题。
            const cmdArgs = isPlainObject(ctx.cmd?.args) ? ctx.cmd.args : undefined;

            prjdb.saveMessage({
                id: userMsgId,
                sessionId: ctx.sessId,
                role: "user",
                content: ctx.cmd?.orig ?? ctx.cmd?.body ?? "",
                files: ctx.files || [],
                timestamp: ctx.timestamp || Date.now(),
                mode: persistMode,
                extra: cmdArgs ? { args: cmdArgs } : {},
            });

            prjdb.saveMessage({
                id: state.messageId,
                sessionId: ctx.sessId,
                role: "assistant",
                content: "",
                timestamp: Date.now(),
                mode: persistMode,
            });
        }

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
        // 注意：这里传入的 `inputs` 在启用附件时已经是 extractFileInputs 摘除
        // x-file 之后的干净版本；禁用附件时 x-file 字段保留在 inputs 中，
        // trace 记录的就是实际交给该 agent 的输入形态。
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

    // ── 插话辅助：确保 notify_user 与插话追加的工具在 tools 上 ──
    //
    // 插话的 `extraTools` 由 applyInterject 从本次认领的 payload 中提取，
    // 走和 materializeTools 相同的 `loadExtraToolIds + toAiTool` 路径，做差量注入。
    const ensureNotifyUserTool = (): void => {
        const name = notifyTool.name;
        if (tools[name]) return;
        try {
            tools[name] = buildAiTool(notifyTool);
            Logger.debug(`[PAC][step=${stepPath}] ${compiled.name}: 已按插话需要注入工具 ${name}`);
        } catch (e) {
            Logger.warn(
                `[PAC][step=${stepPath}] ${compiled.name}: 注入 ${name} 工具失败，插话后的用户通知可能不可用`,
                e,
            );
        }
    };

    const ensureExtraTools = async (ids: string[]): Promise<void> => {
        if (ids.length === 0) return;

        // 快速过滤：只为 tools 里不存在的 id 走 `loadExtraToolIds` 这条重量级路径。
        //
        // 语义与 materializeTools 里 extraToolIds 分支等价，但避免了最常见的浪费：
        //   - 简单字面量 id 且 tools[id] 已是调用名 → `if (tools[key]) continue`
        //     也会跳过赋值，跳过 load 无差异；
        //   - 批量语法（mcp:<sid>:* / mcpq:*:<regex>）永远不会是 tools 的 key，
        //     因此会进入 needLoad，按原逻辑展开；
        //   - id 展开成不同调用名时也进 needLoad，行为不变。
        const needLoad = ids.filter((id) => !tools[id]);
        if (needLoad.length === 0) return;

        try {
            const loaded = await loadExtraToolIds(needLoad);
            let added = 0;
            for (const [key, meta] of Object.entries(loaded.tools)) {
                if (tools[key]) continue;
                tools[key] = toAiTool(meta);
                added++;
            }
            if (loaded.failed.length > 0) {
                Logger.warn(
                    `[PAC][step=${stepPath}] ${compiled.name}: 插话追加工具部分加载失败: ` +
                    loaded.failed.join("、"),
                );
            }
            if (added > 0) {
                Logger.debug(
                    `[PAC][step=${stepPath}] ${compiled.name}: 插话补注入工具 ${added} 个`,
                );
            }
        } catch (e) {
            Logger.warn(
                `[PAC][step=${stepPath}] ${compiled.name}: 插话追加工具加载异常`,
                e,
            );
        }
    };

    // Compaction 支持（保持原有设计）。
    const toolContext: PacToolContext = { compact: {} };

    const { system, user: userText } = await renderPrompts(
        compiled, ctx, state, inputs, effectiveDefaults, isRoot, allowBodyFallback,
    );

    // 用户上传附件直接嵌入 user message 的多模态 content：
    //
    // 为什么不再用 "read_attachment" 工具：
    //   在 AI SDK 7 / 多数 provider（尤其 OpenAI 兼容协议）下，工具结果中的
    //   媒体无法保证透传（`role: "tool"` 内容一般仅支持文本；媒体可能被
    //   stringify 成 base64 文本或丢失）。而 user message 是视觉输入的通用
    //   入口；语义上"用户给了什么，模型就应直接看到什么"。
    //
    // 作用域：
    //   **不能只看 isRoot** —— 有三条路径复用同一个 executeAgent：
    //     - 根 agent（isRoot=true）：用户上传的 ctx.files；
    //     - run_agent 派出的子能力（isRoot=false，但 allowAttachment=true）：
    //       经 scopeRunnerContext 覆盖到 ctx.files 的 CapaRunInput.files；
    //     - buildAgentTool 子 agent（isRoot=false，allowAttachment 未传 → false）：
    //       上下文是父 agent 的 ctx（runSubAgent 直接透传），父附件不应重复
    //       注入到"输入是结构化 JSON"的子 agent。
    //
    // 因此：是否处理 ctx.files 附件由 `options.allowAttachment ?? isRoot` 决定，
    // 由调用方声明；x-file 文件字段则与 isRoot / allowAttachment 无关——它
    // 是**子 agent 自己的输入 schema** 声明的，只要 fileFields 非空就应注入
    //（但仍受本 agent 的 `disableAttachment` 控制）。
    //
    // 附件通过 fileMarkdownToolDef 的 execute + toModelOutput 链路转换，
    // 结果直接作为 user content 的 TextPart / FilePart。
    //
    // 布局：userText 非空时放在首位（"请看这张图：…" + [FilePart]）；
    //       userText 为空且仅有附件时不放空 text part（避免部分 provider 拒绝
    //       空 text content）。
    const allowAttachment = options.allowAttachment ?? isRoot;
    const ctxAttachmentParts =
        allowAttachment && attachmentInjectionEnabled
            ? await buildAttachmentUserParts(ctx)
            : [];
    const fileInputAttachmentParts =
        attachmentInjectionEnabled && fileInputPaths.length > 0
            ? await buildAttachmentUserPartsFromPaths(fileInputPaths, ctx)
            : [];
    const attachmentParts: AttachmentUserPart[] = [
        ...ctxAttachmentParts,
        ...fileInputAttachmentParts,
    ];
    const userMessage: ModelMessage = attachmentParts.length > 0
        ? {
            role: "user",
            content: userText.length > 0
                ? [{ type: "text", text: userText }, ...attachmentParts]
                : attachmentParts,
        }
        : { role: "user", content: userText };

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

    const messages: ModelMessage[] = [...prior, userMessage];

    ctx.debug(
        `[PAC][step=${stepPath}] 进入 ${compiled.name} ` +
        `(isRoot=${isRoot}, tools=${Object.keys(tools).length}, shouldStream=${shouldStream}, ` +
        `reasoning=${settings.reasoning}, history=${prior.length}, ` +
        `maxSteps=${settings.maxSteps}, timeout=${JSON.stringify(settings.timeout)}, ` +
        `persist=${persist}, mode=${persistMode ?? "normal"}, ` +
        `disableAttachment=${settings.disableAttachment}, ` +
        `attachments=${attachmentParts.length}, ` +
        `fileFields=${compiled.fileFields.length}/${fileInputPaths.length})` +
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

    // 上下文压缩阀值检测所需的共享状态（本次 executeAgent 作用域内）
    let lastStepUsage: ModelUsage | undefined = undefined;
    let stepCounter = 0;
    let compactAdvertised = false;
    let compactToolInjected = false;
    let cachedContextLimit: number | undefined = undefined;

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

    const readCompactRatio = (): number => {
        const raw: unknown = configService().get("compact_ratio");
        return typeof raw === "number" && raw > 0 && raw <= 1
            ? raw
            : FALLBACK_COMPACT_RATIO;
    };

    const interjectFlushHolder = { pending: false };

    const agent: AnyToolLoopAgent = new ToolLoopAgent({
        model,
        instructions: system,
        stopWhen: isStepCount(settings.maxSteps),
        tools,
        reasoning: settings.reasoning,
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
         * 关键防空：**服务器未返回 usage 时必须把 lastStepUsage 清掉**，
         * 否则下一轮 prepareStep 会拿上一步旧 usage 做占比判断，误触发压缩。
         */
        onLanguageModelCallEnd: (ev: { usage?: ModelUsage }) => {
            lastStepUsage = ev?.usage;
            if (!lastStepUsage) return;

            const usage = lastStepUsage;
            stepCounter++;

            const contextLimit = ensureContextLimit();

            ctx.report({
                type: "message.usage",
                messageId: state.messageId,
                traceId: agentTraceNodeId,
                usage,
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
        // prepareStep 职责：
        //   (0) 应用插话，并在插话追加工具时补齐 tools；
        //   (A) 消费 compact_context 写入的 pending；
        //   (B) 上下文占用阀值检测 —— 仅当本步没有发起 compact 且服务器返回了 usage 时执行。
        prepareStep: async ({ stepNumber }: { stepNumber: number }) => {
            const update: {
                instructions?: string;
                messages?: ModelMessage[];
            } = {};

            let compactRequestedThisStep = false;
            let interjectSuffix: string | undefined;

            // ── (0) 插话应用 ──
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

                if (applied) {
                    if (applied.instructions !== undefined) {
                        update.instructions = applied.instructions;
                    }
                    if (applied.interjectSuffix) {
                        interjectSuffix = applied.interjectSuffix;
                    }
                    if (applied.compactRequested) {
                        compactRequestedThisStep = true;
                    }

                    if (applied.hasInterject) {
                        ensureNotifyUserTool();
                        if (applied.extraTools && applied.extraTools.length > 0) {
                            await ensureExtraTools(applied.extraTools);
                        }
                    }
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
                    compactRequestedThisStep = true;
                    const compact = slot.pending;
                    slot.pending = undefined;

                    if (isString(compact.instruction)) {
                        update.instructions = interjectSuffix
                            ? `${compact.instruction}${interjectSuffix}`
                            : compact.instruction;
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
                // 双守卫：
                //  1) 本步已发起 compact（用户主动 / 插话内置 / 上一步工具调用 pending）
                //     → 跳过占比检测；
                //  2) 服务器未返回 usage（lastStepUsage 为空）
                //     → 跳过占比检测（禁止用上一步旧 usage 误判）。
                if (!compactRequestedThisStep && lastStepUsage) {
                    const usage = lastStepUsage;
                    const totalTokens =
                        usage.totalTokens
                        ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0));

                    if (totalTokens > 0) {
                        const contextLimit = ensureContextLimit();
                        const compactRatio = readCompactRatio();
                        const ratio = totalTokens / contextLimit;
                        const ratioPct = (ratio * 100).toFixed(1);

                        if (ratio >= compactRatio) {
                            const alreadyInTools =
                                tools[compactContextToolName] !== undefined;
                            if (!alreadyInTools && !compactToolInjected) {
                                try {
                                    tools[compactContextToolName] =
                                        buildAiTool(compactContextToolDef);
                                    compactToolInjected = true;
                                    Logger.debug(
                                        `[PAC][step=${stepPath}] ${compiled.name}: ` +
                                        `上下文占用 ${ratioPct}% 达阀值 ${compactRatio}，` +
                                        `已动态注入工具 ${compactContextToolName} @step=${stepNumber}`,
                                        { totalTokens, contextLimit },
                                    );
                                } catch (e) {
                                    Logger.error(
                                        `[PAC][step=${stepPath}] ${compiled.name}: ` +
                                        `动态注入 ${compactContextToolName} 失败，跳过`,
                                        e,
                                    );
                                }
                            }

                            if (!compactAdvertised) {
                                compactAdvertised = true;

                                const hint =
                                    `\n\n---\n\n⚠️ 当前上下文已占用 ${ratioPct}% ` +
                                    `(${totalTokens}/${contextLimit} tokens)，` +
                                    `请立即调用 \`${compactContextToolName}\` 工具压缩上下文，` +
                                    `避免溢出模型上下文窗口。`;

                                update.instructions =
                                    (update.instructions ?? system) + hint;

                                Logger.debug(
                                    `[PAC][step=${stepPath}] ${compiled.name}: 上下文占用 ${ratioPct}% ` +
                                    `达阀值 ${compactRatio}，已注入压缩提示 @step=${stepNumber}`,
                                    { totalTokens, contextLimit },
                                );
                            }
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