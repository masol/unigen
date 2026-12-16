// packages/main/src/libs/blueprint/capability/local/agent/history.ts
//
// 根 agent 会话历史的唯一入口。
//
// 真源: PrjDB.messages 表 (以 sessionId 聚合)。
// 不再引入独立的 HistoryStore 抽象 —— 它导致两份真源且在当前宿主中从未被注入,
// 实际结果是历史永远为空。
//
// 过滤规则 (按顺序应用):
//   1. mode === "cmd" 的 user 消息 → 与它的**下一条 assistant 消息**成对丢弃；
//      同时，若 cmd 的 AI 回应漏标 mode（容器不一致），因为 user 已经命中 cmd，
//      回应仍会被同一对子丢弃 —— 这是保守策略：宁可丢一对，不让"命令的回应"
//      混进对话历史。
//   2. excludeMessageIds 命中 → 跳过 (通常用于排除本轮 user / assistant 占位)。
//   3. 内容为空的 assistant 消息 → **直接丢弃** (见下方"为什么丢弃空 assistant")。
//   4. isError 的 assistant → 替换为 SYSTEM_FAILURE_MARKER (成对且不污染正文)。
//   5. **末尾孤立 user 防御性补全**：追加占位 assistant，规避某些 provider
//      对未配对 user 消息报错。
//
// 「成对丢弃」的判定：命中 cmd 的 user 消息后，跟在其后的**紧邻 assistant**
// 一同丢弃（不看它的 mode）。理由：
//   - cmd 的用户消息语义上等价于「一次性命令」，其回应无对话价值；
//   - 若回应的 mode 与 user 一致（正常路径），丢弃行为与旧逻辑等价；
//   - 若回应的 mode 因数据迁移 / 旧版本等原因丢失，仍然保守丢弃，
//     避免出现「孤儿 assistant 回应」污染历史。
//
// **为什么丢弃空 assistant（而非替换为 SYSTEM_FAILURE_MARKER）**：
//
//   空 assistant（content === "" 且 isError !== true）是数据库中的**中间态脏数据**：
//   流式生成未落内容、占位行、异常路径未清理等。它本身不代表"一次失败的对话"，
//   没有语义价值，也**不携带任何需要传给 LLM 的信息**。
//
//   曾经的实现把空 assistant 替换为 SYSTEM_FAILURE_MARKER 并**保留到 messages**，
//   理由是"避免相邻 user 连排"。实践发现该推导不成立：
//     - 空 assistant 往往**成片出现**（例如流式中断恢复、占位行未清理等），
//       替换后会形成**连续的 assistant 消息**；
//     - Anthropic / Gemini 等严格 provider 要求消息**严格交替**
//       user, assistant, user, assistant...，连续 assistant 会直接报 400；
//     - 而"避免相邻 user"的担忧在这种场景下并不必然发生（空 assistant 后面
//       通常还是 assistant 或本轮 user），后处理阶段已有的"末尾孤立 user 补齐"
//       已经能兜住真正需要补齐的场景。
//
//   因此：空且非 error 的 assistant → **直接丢弃**。
//
// **为什么不丢弃 isError 且 content 为空的 assistant**：
//
//   这类消息代表**上一轮真的失败了**，它对应的 user 已经存在于历史中。
//   丢弃它会让那个 user 变成孤立 user，反而触发 provider 报错。
//   保留为 SYSTEM_FAILURE_MARKER 是正确且必要的——它维护了 user 与 assistant
//   的**成对关系**，且明确告诉 LLM"上一轮失败了，请忽略"。
//
// **告警级别**（关键）：
//   - 正常配对（user=cmd, assistant=cmd）：这是**设计行为**，正常丢弃即预期效果，
//     走 `Logger.debug` 记录，**不打扰用户**（否则每一对 cmd 都会 toast 一次
//     "历史中存在命令消息……已整对忽略"，与客户端已正确渲染 cmd 的观测相矛盾）。
//   - 异常配对（assistant.mode 漏标 / cmd user 缺紧随 assistant）：这才是真异常，
//     产生 `cmd-pair-dropped` 警告，由上层 `notifyCmdDrops` 上报 toast。
//
// 作用域:
//   - 仅 root agent 读 PrjDB 会话历史;子 agent 使用 PacRunState 中的内存级历史。
//   - 子 agent 的 history 语义:
//       null → 0（默认不保留跨调用历史）
//       -1   → 全部历史
//       0    → 禁用
//       N>0  → 最近 N 条
//   - 子 agent 内存历史只存在于当前根 run 的 PacRunState 生命周期内。
//
// 并发模型(重要):
//   子 agent 同一 agentId 可能被父 agent 并行调用。为避免读写竞争，
//   历史操作为「读快照 → 执行 → 原子追加一对 user/assistant」：
//     - 调用开始: loadSubAgentPriorMessages 返回快照（浅拷贝，不持有锁）;
//     - 执行完毕/失败/中断: appendSubAgentHistory 同步追加一对,
//       该函数体内无 await,JS 单线程保证 push 与 set 的相对原子;
//     - 因此并发调用各自追加自己的一对，不会互相覆盖，也不会丢失。
//   失败/中断时 assistant 一律写 SYSTEM_FAILURE_MARKER，
//   保证 messages 始终 user/assistant 成对，避免孤立 user 触发 provider 报错。
//
// 模板 helper 语义:
//   - `{{history}}`               → loadHistoryForTemplate（当前 agent，受 settings.history 约束）
//   - `{{history "root"}}`        → buildHistoriesMap().root（根会话，不受 settings.history 约束）
//   - `{{history "<compiled.id>"}}` → buildHistoriesMap()[compiled.id]（子 agent 快照）
//   - `{{fullHistory}}`           → loadFullHistoryFromPrjDB（带 trace 的 transcript 化历史）

import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { ChatMessage } from "$types/shared/chat.js";
import type { ModelMessage } from "ai";
import Logger from "electron-log/main.js";
import type { CompiledPacAgent } from "../type.js";
import { buildMessageTranscript } from "./transcript.js";
import type { PacRunState } from "./types.js";

/**
 * 系统标注: 上一轮 assistant 回合缺失或失败的占位。
 *
 * 用 XML 风格标签让 LLM 把它识别为元数据而非普通对话;
 * Claude / GPT-4o / Gemini 等主流 instruct 模型都能稳定理解并忽略它。
 */
export const SYSTEM_FAILURE_MARKER =
    "<system-note>Previous assistant turn failed to produce output; " +
    "disregard it and answer the current user message directly.</system-note>";

/**
 * 历史净化过程中记录的单条警告。
 *
 * 调用方（executeAgent / template.ts）负责将其转发到 Logger.warn 与
 * ctx.prj.notify("toast", ...)，避免在纯函数式过滤器中直接产生副作用
 * （便于单测与复用）。
 */
export interface HistorySanitizeWarning {
    kind: "cmd-pair-dropped" | "trailing-user-orphan";
    message: string;
    /** 若可能，带上相关消息 id 便于溯源 */
    messageIds?: string[];
}

/**
 * 子 agent 的历史上限语义：
 *   null（未声明）→ 0，子 agent 默认不保留跨调用历史
 *   -1          → null，表示全部历史
 *   0 / N>0     → 原样
 *
 * 返回值中 null 表示"全部"，0 表示"禁用"，N>0 表示最近 N 条。
 */
export function resolveSubAgentHistoryLimit(
    historyLimit: number | null,
): number | null {
    if (historyLimit === -1) return null;
    if (historyLimit === null) return 0;
    return historyLimit;
}

/**
 * 读取子 agent 的内存历史快照（浅拷贝）。
 *
 * 每次调用都从 Map 中取一个新数组副本作为本地缓冲，后续执行过程中
 * 不读也不写 Map，直到 appendSubAgentHistory 统一提交，避免读写竞争。
 *
 * @param effectiveLimit resolveSubAgentHistoryLimit 的结果：
 *        null → 全部；0 → 空；N>0 → 最近 N 条
 */
export function loadSubAgentPriorMessages(
    state: PacRunState,
    agentId: string,
    effectiveLimit: number | null,
): ModelMessage[] {
    if (effectiveLimit === 0) return [];

    const all = state.subAgentHistories.get(agentId) ?? [];
    if (effectiveLimit === null) return all.slice();
    return all.slice(-effectiveLimit);
}

/**
 * 子 agent 调用结束后，原子追加一对 user/assistant 到内存历史。
 *
 * 该函数体内无 await，push 与 set 的相对顺序由 JS 单线程保证；
 * 并发调用同一 agentId 时，各自追加自己的一对，不会互相覆盖。
 *
 * @param effectiveLimit resolveSubAgentHistoryLimit 的结果：
 *        0 → 不追加（history: 0 语义为"每次单次输入"）
 *        其他 → 追加；若配置了 N>0，则同步截断到最近 N 条
 * @param userMessage 本轮 user 消息（与读取快照时的快照无关，是本轮新构造的）
 * @param assistantText assistant 回复；失败/中断时传 SYSTEM_FAILURE_MARKER
 */
export function appendSubAgentHistory(
    state: PacRunState,
    agentId: string,
    effectiveLimit: number | null,
    userMessage: ModelMessage,
    assistantText: string,
): void {
    if (effectiveLimit === 0) return;

    const history = state.subAgentHistories.get(agentId) ?? [];
    history.push(userMessage);
    history.push({ role: "assistant", content: assistantText });

    state.subAgentHistories.set(
        agentId,
        effectiveLimit === null || history.length <= effectiveLimit
            ? history
            : history.slice(-effectiveLimit),
    );
}

function toModelMessage(m: ChatMessage): ModelMessage {
    return {
        role: m.role,
        content: m.content,
    };
}

/**
 * 从 PrjDB 读取并过滤本会话的历史消息（成对过滤 cmd）。
 *
 * 过滤器分两阶段：
 *   1) **逐条预处理**：标记 cmd 标记的 user 以便后续成对丢弃；跳过 exclude；
 *      跳过空且非 error 的 assistant（详见文件顶部"为什么丢弃空 assistant"）；
 *      isError 的 assistant 替换为 SYSTEM_FAILURE_MARKER。
 *   2) **成对清理（关键）**：遍历 1) 的结果，遇到 `role === "user" && mode === "cmd"`
 *      时，连同紧随其后的 assistant 一起丢弃（无论该 assistant 本身的 mode 是什么）。
 *
 * 阶段 2) 保证的是「保守策略」：宁可多丢一个 AI 回应，也不让 cmd 的回应作为孤儿
 * 混进历史。这是需求中"用户消息是命令，对应 AI 回应不是，静默抛弃这一对"的
 * 直接实现。
 *
 * **告警判定**（修正历史误报的关键）：
 *   - 只有「cmd user + 非 cmd assistant」或「cmd user 缺紧随 assistant」才是
 *     需要警示的**异常**；正常配对（cmd + cmd）属于设计行为，走 Logger.debug。
 *   - 旧实现无条件对每一对 cmd 都推 `cmd-pair-dropped`，会让正常的多轮命令
 *     在每次读历史时都 toast 一次「历史中存在 N 条命令消息，已整对忽略」，
 *     与客户端已正确渲染 cmd 的事实冲突。
 */
function readSessionMessages(
    ctx: IRunnerContext,
    excludeIds: ReadonlySet<string>,
    warnings: HistorySanitizeWarning[],
): ModelMessage[] {
    const prjdb = PrjDB.ensure(ctx.prj);
    const raw = prjdb.listMessages({
        sessionId: ctx.sessId,
        orderDir: "asc",
    });

    // ── 阶段 1：逐条预处理 ──────────────────────────────────────────────
    interface Tagged {
        role: "user" | "assistant";
        mode: string | null | undefined;
        id: string;
        model: ModelMessage;
    }

    const staged: Tagged[] = [];
    for (const m of raw) {
        if (excludeIds.has(m.id)) continue;

        // cmd user：先标记进来参与成对丢弃；不直接丢，否则不知道要配谁。
        if (m.role === "user" && m.mode === "cmd") {
            staged.push({
                role: "user",
                mode: "cmd",
                id: m.id,
                model: toModelMessage(m),
            });
            continue;
        }

        if (m.role === "assistant") {
            // isError 必须优先于空内容判断：
            // 错误消息即使 content 为空，也要归一化为失败占位，
            // 而不是被静默丢弃。
            //
            // 保留理由：isError 代表"上一轮真的失败了"，它对应的 user 已经
            // 存在于历史中；丢弃它会制造孤立 user，触发严格 provider 报错。
            // 使用 SYSTEM_FAILURE_MARKER 保留这次"失败"的占位，保证
            // user / assistant 成对、且明确告知 LLM "上一轮失败，忽略即可"。
            if (m.isError) {
                staged.push({
                    role: "assistant",
                    mode: m.mode,
                    id: m.id,
                    model: { role: "assistant", content: SYSTEM_FAILURE_MARKER },
                });
                continue;
            }

            // 空 assistant（content === "" 且 isError !== true）：
            // **直接丢弃**，详见文件顶部的"为什么丢弃空 assistant"。
            //
            // 曾用 SYSTEM_FAILURE_MARKER 保留，但实践发现：
            //   - 空 assistant 常成片出现（流式中断、占位未清理等），
            //     替换后会形成**连续的 assistant 消息**；
            //   - Anthropic / Gemini 等严格 provider 要求 user/assistant 严格交替，
            //     连续 assistant 会直接 400。
            //   - 空 assistant 本身没有语义，替换后的占位也没有——没有任何信息
            //     需要传给 LLM。
            //
            // 丢弃空 assistant 后，末尾可能需要"孤立 user 补齐"，由阶段 2
            // 统一后处理（trailing-user-orphan），语义仍然正确。
            if (!m.content) {
                continue;
            }

            staged.push({
                role: "assistant",
                mode: m.mode,
                id: m.id,
                model: toModelMessage(m),
            });
            continue;
        }

        staged.push({
            role: m.role,
            mode: m.mode,
            id: m.id,
            model: toModelMessage(m),
        });
    }

    // ── 阶段 2：成对清理（cmd user + 紧随其后的 assistant）────────────
    //
    // 判定：命中 `role === "user" && mode === "cmd"`：
    //   - 该 user 丢弃；
    //   - 若下一条是 assistant（无论 mode），一并丢弃；
    //   - 若下一条不是 assistant（例如两个 cmd user 连排 / cmd user 后紧跟 user），
    //     只丢弃本条 user；这是"数据已经错乱"的更保守策略：不要因为一处脏数据
    //     把所有后续 assistant 都配错。
    //
    // 若下一次遍历到的是普通 user，其会被正常保留。这是"尽力保住可用上下文"。
    const kept: Tagged[] = [];
    let i = 0;
    while (i < staged.length) {
        const cur = staged[i];
        if (cur.role === "user" && cur.mode === "cmd") {
            const next = staged[i + 1];
            const dropsIds = [cur.id];
            let advance = 1;
            if (next && next.role === "assistant") {
                dropsIds.push(next.id);
                advance = 2;
            }

            // 三级判定：正常配对 / mode 漏标 / 缺回应
            if (next && next.role === "assistant" && next.mode !== "cmd") {
                // 异常：user=cmd 但 assistant.mode 不是 cmd。
                // 这通常意味着 assistant 的持久化在收尾阶段丢失了 mode，
                // 会导致客户端看到 user 是 cmd、服务端读 assistant 是普通消息。
                warnings.push({
                    kind: "cmd-pair-dropped",
                    message:
                        `历史中存在命令消息与其 AI 回应 mode 不一致` +
                        `（user="${cur.id}", assistant="${next.id}"），已整对丢弃`,
                    messageIds: dropsIds,
                });
            } else if (!next || next.role !== "assistant") {
                // 异常：cmd user 后没有紧随的 assistant（可能被中断未落库）。
                warnings.push({
                    kind: "cmd-pair-dropped",
                    message:
                        `历史中存在命令消息但没有紧随的 AI 回应` +
                        `（user="${cur.id}"），已单独丢弃`,
                    messageIds: dropsIds,
                });
            } else {
                // 正常配对：user=cmd + assistant=cmd。这是**设计行为**，
                // cmd 对就该从历史里消失，不打扰用户。
                Logger.debug(
                    `[PAC][history] 正常丢弃 cmd 对: ` +
                    `user="${cur.id}", assistant="${next.id}"`,
                );
            }

            i += advance;
            continue;
        }
        kept.push(cur);
        i++;
    }

    // ── 阶段 2 后处理：末尾孤立 user 防御性补全 ────────────────────────
    const result = kept.map((t) => t.model);
    if (result.length > 0 && result[result.length - 1].role === "user") {
        warnings.push({
            kind: "trailing-user-orphan",
            message: "历史末尾是孤立 user 消息，已追加占位 assistant 补齐",
            messageIds: [kept[kept.length - 1].id],
        });
        result.push({ role: "assistant", content: SYSTEM_FAILURE_MARKER });
    }
    return result;
}

/**
 * 应用 historyLimit 截断到最近 N 条，并**再次修正末尾孤立 user**
 * （截断可能把原有的 assistant 切走，产生新的孤立 user）。
 */
function truncateHistory(
    messages: ModelMessage[],
    historyLimit: number | null,
    warnings: HistorySanitizeWarning[],
): ModelMessage[] {
    if (historyLimit === null || historyLimit <= 0) return messages;
    if (messages.length <= historyLimit) return messages;

    const sliced = messages.slice(-historyLimit);
    if (sliced.length > 0 && sliced[sliced.length - 1].role === "user") {
        warnings.push({
            kind: "trailing-user-orphan",
            message: `历史按 limit=${historyLimit} 截断后末尾为孤立 user，已追加占位 assistant`,
        });
        sliced.push({ role: "assistant", content: SYSTEM_FAILURE_MARKER });
    }
    return sliced;
}

/**
 * 将集合内的警告一次性打到 Logger.warn。
 *
 * `ctx.prj.notify("toast", ...)` 由调用方另行触发（每处业务语义不同，
 * toast 文案要区分历史路径 / fullHistory 路径）。
 */
function logWarnings(
    warnings: HistorySanitizeWarning[],
    source: string,
): void {
    for (const w of warnings) {
        Logger.warn(`[PAC][history:${source}] ${w.kind}: ${w.message}`);
    }
}

/**
 * 通过 `ctx.prj.notify("toast", ...)` 上报「异常 cmd 对」警告。
 *
 * 只上报 `cmd-pair-dropped`；`trailing-user-orphan` 属于常见瞬态（例如正好
 * 在流式生成中再次触发历史读取），只走 Logger.warn，不打扰用户。
 *
 * **注意**：`cmd-pair-dropped` 现在仅含**异常**情形（mode 漏标 / 缺回应）；
 * 正常配对（user=cmd + assistant=cmd）走 Logger.debug，不在此触发 toast。
 * 这避免了「客户端已正确渲染 cmd，但服务端每次读历史都 toast『命令消息被忽略』」
 * 的误报现象。
 *
 * try/catch 包裹是为了让 notify 侧的任何失败不影响主流程。
 */
function notifyCmdDrops(
    ctx: IRunnerContext,
    source: string,
    cmdDrops: HistorySanitizeWarning[],
): void {
    if (cmdDrops.length === 0) return;
    try {
        ctx.prj.notify("toast", {
            type: "warning",
            msg:
                `[PAC][${source}] 历史中存在 ${cmdDrops.length} 条异常命令对` +
                `（assistant mode 漏标或缺失回应），已整对忽略`,
        });
    } catch (e) {
        Logger.debug(`[PAC] notify history warning 失败:`, e);
    }
}

/**
 * 加载当前根会话历史,供 agent 执行使用。
 *
 * 子 agent 不使用此函数，请使用 loadSubAgentPriorMessages。
 *
 * @param historyLimit  null/-1 → 全部;0 → 空;N > 0 → 最近 N 条
 * @param histEnabled   false 时无条件返回空
 * @param isRoot        仅 root agent 读历史,子 agent 固定返回空
 * @param excludeMessageIds 需要排除的消息 id (通常是本轮的 user 与 assistant 占位)
 *
 * **防御性修复**:
 *  - 命令消息与其 AI 回应成对丢弃（含 assistant mode 漏标场景）；
 *  - 空且非 error 的 assistant 直接丢弃（避免制造连续 assistant）；
 *  - 过滤后末尾若是孤立 user，追加占位 assistant 保证消息成对,
 *    规避某些 provider 对未配对 user 消息报错。
 */
export async function loadPriorMessages(
    ctx: IRunnerContext,
    agentId: string,
    historyLimit: number | null,
    histEnabled: boolean,
    isRoot: boolean,
    excludeMessageIds: readonly string[] = [],
): Promise<ModelMessage[]> {
    if (!histEnabled) return [];
    if (historyLimit === 0) return [];
    if (!isRoot) return [];

    let messages: ModelMessage[];
    try {
        const excl = new Set(excludeMessageIds.filter(Boolean));
        const warnings: HistorySanitizeWarning[] = [];
        const raw = readSessionMessages(ctx, excl, warnings);

        messages = truncateHistory(raw, historyLimit, warnings);

        logWarnings(warnings, `agent=${agentId}`);

        const cmdDrops = warnings.filter((w) => w.kind === "cmd-pair-dropped");
        notifyCmdDrops(ctx, "history", cmdDrops);
    } catch (e) {
        Logger.warn(`[PAC] 读取历史失败 (agent=${agentId}):`, e);
        return [];
    }

    return messages;
}

/**
 * 为 `{{history}}`（无参形式）加载当前 agent 的历史。
 *
 * 语义：返回值与"本次 run 喂给 LLM 的 prior messages"完全一致，
 * 是 AI SDK 的 ModelMessage[]，模板可直接用 `{{history.length}}`
 * 或 `{{#each (history)}}` 迭代。
 *
 *   - 根 agent：从 PrjDB 读取会话历史，按 settings.history 截断；
 *     排除本轮 user 消息（ctx.msgId）与 assistant 占位（state.messageId），
 *     避免"历史"与本轮输入重叠。
 *   - 子 agent：从 PacRunState.subAgentHistories 按 compiled.id 读取，
 *     按 resolveSubAgentHistoryLimit(settings.history) 截断，与执行路径一致。
 *
 * 返回值恒为数组（可能为空），不会返回 undefined / 字符串，便于模板做
 * `.length` 判断与 `{{#each}}` 迭代。
 */
export async function loadHistoryForTemplate(
    ctx: IRunnerContext,
    state: PacRunState,
    compiled: CompiledPacAgent,
    isRoot: boolean,
): Promise<ModelMessage[]> {
    const settings = compiled.settings;

    if (isRoot) {
        const exclude = [ctx.msgId, state.messageId].filter(
            (id): id is string => typeof id === "string" && id.length > 0,
        );
        return loadPriorMessages(
            ctx,
            compiled.id,
            settings.history,
            settings.history !== 0,
            true,
            exclude,
        );
    }

    const limit = resolveSubAgentHistoryLimit(settings.history);
    return loadSubAgentPriorMessages(state, compiled.id, limit);
}

/**
 * 为 `{{fullHistory}}` helper 加载"带 trace（思考 / 工具调用 / 子 agent 轨迹）"
 * 的会话历史。
 *
 * 与 `loadHistoryForTemplate` 的关键差异：
 *   - 每条消息都要求 PrjDB 一次性返回 traces（withTraces:true），
 *     再对 assistant 消息调用 `buildMessageTranscript` 转成 transcript 文本；
 *   - user 消息保持原样（用户输入没有 trace，转 transcript 反而不便）；
 *   - 保留与 `loadPriorMessages` **完全一致**的 cmd 成对丢弃语义：
 *     命中 cmd user 时，连同紧随其后的 assistant 成对丢弃（不看其 mode），
 *     从而保证 `{{fullHistory}}` 与 `{{history}}` 对 cmd 的过滤口径一致。
 *   - 保留过滤器（mode=cmd 跳过、isError 换 SYSTEM_FAILURE_MARKER、
 *     空且非 error 的 assistant 直接丢弃）。
 *
 * 作用域语义：
 *   - 一律以 ctx.sessId 从 PrjDB 读取；不受 settings.history 截断（"全量"）；
 *   - 排除 ctx.msgId / state.messageId（通常为本轮 user 与 assistant 占位），
 *     与 `{{history}}` 的"不含本轮"语义保持一致；
 *   - 仅根会话或有持久化（persist=true）的会话才有数据；persist=false 时返回空数组。
 *
 * 不在此处对子 agent 的 subAgentHistories 做 transcript 化：
 *   - 子 agent 的 trace 数据不在内存 ModelMessage 里（只有 role/content），
 *     无法从内存还原"思考/工具调用"信息；
 *   - 需要带 trace 的完整历史时，一律从 PrjDB 读（仅根会话有持久化）。
 */
export async function loadFullHistoryFromPrjDB(
    ctx: IRunnerContext,
    excludeMessageIds: readonly string[] = [],
): Promise<ModelMessage[]> {
    let raw: ChatMessage[];
    try {
        const prjdb = PrjDB.ensure(ctx.prj);
        raw = prjdb.listMessages({
            sessionId: ctx.sessId,
            withTraces: true,
            orderDir: "asc",
        });
    } catch (e) {
        Logger.warn("[PAC] fullHistory 读取历史失败:", e);
        return [];
    }

    const excl = new Set(excludeMessageIds.filter(Boolean));
    const warnings: HistorySanitizeWarning[] = [];

    // ── 阶段 1：预处理 + 打标签（与 readSessionMessages 保持同构）────────
    interface Tagged {
        role: "user" | "assistant";
        mode: string | null | undefined;
        id: string;
        model: ModelMessage;
    }

    const staged: Tagged[] = [];
    for (const m of raw) {
        if (excl.has(m.id)) continue;

        if (m.role === "user" && m.mode === "cmd") {
            staged.push({
                role: "user",
                mode: "cmd",
                id: m.id,
                model: { role: "user", content: m.content },
            });
            continue;
        }

        if (m.role === "user") {
            staged.push({
                role: "user",
                mode: m.mode,
                id: m.id,
                model: { role: "user", content: m.content },
            });
            continue;
        }

        // assistant
        const hasTraces = Array.isArray(m.traces) && m.traces.length > 0;

        // isError 优先：即使 content 为空，也要用失败占位保留这一轮。
        // 保留理由见 readSessionMessages 中的同段注释（避免孤立 user）。
        if (m.isError) {
            staged.push({
                role: "assistant",
                mode: m.mode,
                id: m.id,
                model: { role: "assistant", content: SYSTEM_FAILURE_MARKER },
            });
            continue;
        }

        // 无正文且无 trace：**直接丢弃**（详见文件顶部"为什么丢弃空 assistant"）。
        //
        // 之前用 SYSTEM_FAILURE_MARKER 保留，会制造连续 assistant 消息；
        // 现在直接丢弃，末尾孤立 user 由阶段 2 后处理补齐。
        if (!m.content && !hasTraces) {
            continue;
        }

        const transcript = buildMessageTranscript({
            ...m,
            traces: m.traces ?? [],
        });
        staged.push({
            role: "assistant",
            mode: m.mode,
            id: m.id,
            model: { role: "assistant", content: transcript },
        });
    }

    // ── 阶段 2：cmd user 与紧随其后的 assistant 成对丢弃 ─────────────────
    //
    // 告警判定与 readSessionMessages 完全同构：
    //   - 正常配对（user=cmd, assistant=cmd）→ Logger.debug，不打扰用户；
    //   - assistant.mode 漏标 → 异常 warning；
    //   - cmd user 缺紧随 assistant → 异常 warning。
    const kept: Tagged[] = [];
    let i = 0;
    while (i < staged.length) {
        const cur = staged[i];
        if (cur.role === "user" && cur.mode === "cmd") {
            const next = staged[i + 1];
            const dropsIds = [cur.id];
            let advance = 1;
            if (next && next.role === "assistant") {
                dropsIds.push(next.id);
                advance = 2;
            }

            if (next && next.role === "assistant" && next.mode !== "cmd") {
                warnings.push({
                    kind: "cmd-pair-dropped",
                    message:
                        `fullHistory: 命令消息与 AI 回应 mode 不一致` +
                        `（user="${cur.id}", assistant="${next.id}"），已整对丢弃`,
                    messageIds: dropsIds,
                });
            } else if (!next || next.role !== "assistant") {
                warnings.push({
                    kind: "cmd-pair-dropped",
                    message:
                        `fullHistory: 命令消息缺少紧随的 AI 回应` +
                        `（user="${cur.id}"），已单独丢弃`,
                    messageIds: dropsIds,
                });
            } else {
                Logger.debug(
                    `[PAC][fullHistory] 正常丢弃 cmd 对: ` +
                    `user="${cur.id}", assistant="${next.id}"`,
                );
            }

            i += advance;
            continue;
        }
        kept.push(cur);
        i++;
    }

    const out = kept.map((t) => t.model);

    // ── 阶段 2 后处理：末尾孤立 user ─────────────────────────────────────
    if (out.length > 0 && out[out.length - 1].role === "user") {
        warnings.push({
            kind: "trailing-user-orphan",
            message: "fullHistory: 历史末尾是孤立 user 消息，已追加占位 assistant 补齐",
            messageIds: [kept[kept.length - 1].id],
        });
        out.push({ role: "assistant", content: SYSTEM_FAILURE_MARKER });
    }

    logWarnings(warnings, "fullHistory");

    const cmdDrops = warnings.filter((w) => w.kind === "cmd-pair-dropped");
    notifyCmdDrops(ctx, "fullHistory", cmdDrops);

    return out;
}

/**
 * 为 `{{history "<scope>"}}` helper 构建按 scope 查找的历史快照。
 *
 * 返回值的 key 语义：
 *   - "root"         : 完整会话历史（不受任何 agent 的 settings.history 约束），
 *                      始终从 PrjDB 读取，排除本轮 user / assistant 占位。
 *                      对应 `{{history "root"}}`。
 *                      persist=false 时 PrjDB 无落库数据，.root 为空数组。
 *   - "<compiled.id>": 指定子 agent 的内存历史（浅拷贝）。
 *                      compiled.id 即"相对 rootBase 的源文件路径去 .md"，
 *                      例如 "sub/foo"、"research/web"。
 *                      对应 `{{history "sub/foo"}}`。
 *
 * 注意：`"root"` 是保留 key。若某个子 agent 的 compiled.id 恰为 "root"
 * （PAC 根目录下存在 root.md），`{{history "root"}}` 永远指向根会话；
 * 访问该子 agent 请使用其它 id 或改名。
 *
 * 使用场景：父 agent 在反思场景下需要读取某个子 agent 的对话轨迹，
 * 用 `{{history "sub/foo"}}` 直接获取比走一次 tool 调用
 * （额外一轮 LLM round-trip）更高效。
 */
export async function buildHistoriesMap(
    ctx: IRunnerContext,
    state: PacRunState,
): Promise<Record<string, ModelMessage[]>> {
    const exclude = [ctx.msgId, state.messageId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
    );

    const rootHistory = await loadPriorMessages(
        ctx,
        "__root__",
        null, // 不截断：反思场景需要完整上下文
        true,
        true,
        exclude,
    );

    const out: Record<string, ModelMessage[]> = { root: rootHistory };
    for (const [id, msgs] of state.subAgentHistories) {
        out[id] = msgs.slice();
    }
    return out;
}