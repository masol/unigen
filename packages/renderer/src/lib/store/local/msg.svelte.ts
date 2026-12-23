// packages/renderer/src/lib/store/local/msg.svelte.ts

import { channelsStore } from "$lib/store/channel/channelsStore.svelte";
import { diagnosticsStore } from "$lib/store/diagnostics.svelte";
import { projectStore } from "$lib/store/project.svelte";
import { safeApi } from "$lib/utils/api";
import evtbus from "$lib/utils/evtbus";
import { hooks } from "$lib/utils/hook";
import type { BuiltinTool, SendMessageResponse } from "@app/main/types";
import log from 'electron-log/renderer';
import Logger from "electron-log/renderer.js";
import pTimeout, { TimeoutError } from "p-timeout";
import { getErrorMessage } from "radashi";
import { toast } from "svelte-sonner";
import { configStore } from "../config.svelte";
import type { ChatMessage, ChatStreamEvent } from "./chat.types";
import { modelConfigStore } from "./model-config.store.svelte";
import {
    appendPassivePrompt,
    buildAutoRuntime,
    decideAutoContinue,
    shouldAppendFirstUserContent,
} from "./msg/auto";
import {
    createDeferred,
    findMessageIn,
    findPairBoundary,
    findTraceNodeIn,
    forceEndTraces,
    newId,
} from "./msg/helpers";
import {
    buildPayload,
    canSubmitDraft,
    dispatchInterject,
    type InterjectDraft
} from "./msg/interject";
import {
    repairIdleMessages,
    restoreRunningMessages,
} from "./msg/recovery";
import type { PendingSend, SendMessageStatus } from "./msg/sendqueue";
import { applyStreamEvent } from "./msg/stream";
import { buildSessionTitle } from "./msg/title";
import type {
    AgentLiveUsage,
    RunState,
    SelectedItem,
    StreamSideEffects,
} from "./msg/types";
import { readAutoTaskConfig } from "./sess/session.types";
import { sessionStore } from "./session.store.svelte";

export type { BuiltinTool } from "@app/main/types";
export type { SelectedItem } from "./msg/types";

const RUNCOMMAND_END_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 1 day
const SELECTED_TOOLS_KEY = "selected_tools";
const SELECTED_SKILLS_KEY = "selected_skills";

class MessageStore {
    constructor() {
        evtbus.on("runcommand-end", ({ suc, seq }) => {
            const state = this.#runsBySeq.get(seq);
            if (state) {
                this.#runsBySeq.delete(seq);
                state.deferred.resolve(suc);
            } else {
                Logger.debug("runcommand-end received with no pending waiter", {
                    suc,
                    seq,
                });
            }
        });
        evtbus.on("switch-session", ({ state }) => {
            if (state === "start") {
                this.isReloading = true;
            } else if (state == "failed") {
                this.isReloading = false;
            }
        });

        /**
         * 服务器裁决「被标记为 cmd 的用户消息不再是命令」。
         *
         * 客户端在发送前会把疑似命令的用户消息标 `mode: "cmd"`；
         * 服务器若判定不是命令，会带 seq + msgId 下发该事件。
         * 校验 seq **以及** msgId，双重防线：
         *   - seq 必须仍是当前活跃 run；
         *   - 必须命中当前会话消息中的同 id 消息，防止会话切换窗口内错写。
         */
        evtbus.on("runcommand-noty", (payload) => {
            if (payload.type !== "not-command") return;
            const { seq, msgId } = payload;
            const state = this.#runsBySeq.get(seq);

            if (!state) return;
            if (state.sessionId !== sessionStore.activeSessionId) return;

            const target =
                findMessageIn(this.messages, msgId) ??
                (state.messages
                    ? findMessageIn(state.messages, msgId)
                    : undefined);

            if (!target) return;
            if (target.role !== "user") return;
            // 只对曾经被标记为 cmd 的消息生效，避免错误事件误改普通消息
            if (target.mode !== "cmd") return;

            // 服务器裁决为普通消息 —— 清空 mode，让渲染层走普通样式
            target.mode = null;
        });

        hooks.hook("session:changed", async () => {
            await this.reload();
            this.#syncRunStateForActive();
        });
        hooks.hook("project:loaded", async () => {
            await this.#loadSelectedFromProject();
        });
        hooks.hook("project:closed", async () => {
            this.selectedTools = [];
            this.selectedSkills = [];
        });
    }

    // ── Public reactive state ───────────────────────────────────
    messages = $state<ChatMessage[]>([]);
    isLoading = $state(false);
    isAborting = $state(false);
    isReloading = $state(true);
    isDeleting = $state(false);

    deletingMessages = $state<Record<string, boolean>>({});
    collapsedMessages = $state<Record<string, boolean>>({});

    /**
     * 全局思考信息（trace）显示开关。
     */
    tracesVisible = $state(true);

    /**
     * 全局命令类消息（mode === "cmd"）显示开关。
     * 与 tracesVisible 并列控制；隐藏后 minimap 也应跳过命令消息。
     */
    commandsVisible = $state(true);

    selectedTools = $state<SelectedItem[]>([]);
    selectedSkills = $state<SelectedItem[]>([]);
    builtinTools = $state<BuiltinTool[]>([]);

    hasMessages = $derived(this.messages.length > 0);
    lastMessage = $derived(
        this.messages.length > 0
            ? this.messages[this.messages.length - 1]
            : null,
    );

    /**
     * 活跃 agent 节点的「当前上下文占用」实时态。
     *
     * key: agent trace nodeId (UUID)；value: { lastUsage?, contextLimit? }
     *
     * 由 msg/stream.ts 的 message.usage（带 traceId）驱动；供 TraceNode 的
     * circular-progress 环使用。
     *
     * 生命周期：
     *   - 随 message.usage 事件实时更新；
     *   - trace.end 后由 UI 用 node.status 门控不再展示（记录保留，UUID 不冲突）；
     *   - 不持久化（DB 中只存 agent 最终 usage，历史回放直接读 node.usage 即可）。
     */
    agentLiveUsage = $state<Record<string, AgentLiveUsage>>({});

    /**
     * 插话草稿（按 traceId 存放，一份 / 目标 agent）。
     *
     * key 用 traceId 而非 messageId:traceId：
     *   - traceId 是全局唯一 UUID，不会跨会话串味；
     *   - 会话切换时主动清理（见 reload），避免"切回来还能看到上次插话"的
     *     认知偏差。
     *
     * 之所以放 store：
     *   - 弹窗关闭 / 重开时保留编辑内容；
     *   - 工具 / 技能选择面板（PickerMenu）需要绑定到这里，保持与主输入区
     *     一致的"选择与输入分离"语义。
     */
    interjectDrafts = $state<Record<string, InterjectDraft>>({});

    /**
     * 生成草稿的唯一 key。外部（TraceNode）只需要 messageId + traceId。
     */
    interjectDraftKey(messageId: string, traceId: string): string {
        return `${messageId}:${traceId}`;
    }

    /**
     * 显式暴露给 UI 的"该 agent 是否仍在运行"查询。
     *
     * 之所以不直接暴露运行中的 runState，是因为它是一个 **立即失效** 的
     * 私有结构（run 一结束就删除）。UI 需要在点击发送瞬间判断，因此
     * 这里只暴露"能 / 不能"这一最终语义。
     */
    isAgentRunning(messageId: string, traceId: string): boolean {
        const msg = findMessageIn(this.messages, messageId);
        if (!msg) return false;
        const node = findTraceNodeIn(this.messages, messageId, traceId);
        if (!node) return false;
        return node.status === "running" && node.streaming !== false;
    }

    // ── Internals ───────────────────────────────────────────────
    /**
     * 上一次 reload() 完成时的 sessionId。
     *
     * 用来感知"会话切换"——只有 sid 变化时才清理一次 interjectDrafts，
     * 避免同会话内的键盘级 reload 也叫"切换"。
     */
    #lastReloadedSid: string | null = null;

    #nextSeq = 1;

    #runsBySession = new Map<string, RunState>();
    #runsBySeq = new Map<number, RunState>();

    /**
     * crpc_sendmessage 的待执行队列（按 sessionId 分组）。
     *
     * 语义：
     *   - 仅存在于 renderer 内存中（不持久化）；每次应用启动时为清空状态；
     *   - 每个 session 一个 FIFO 队列，顺序按入队先后；
     *   - 执行时机：当前该 session 的 run（含自动续写）自然结束后，由
     *     #run finally 内的 #dequeuePendingForSession + #startPendingRound
     *     触发；
     *   - 未被执行的队列会一直等待，直到目标 session 有空闲时机。
     */
    #pendingQueue = new Map<string, PendingSend[]>();

    /**
     * 已执行的 sendmessage 任务 messageId 集合（用于 querySendStatus 的
     * "executed" 状态回查）。
     *
     * 采用 Set + 简单 FIFO 容量裁剪策略：超出 MAX_EXECUTED_SEND_IDS 时，
     * 依据 Set 迭代顺序删除最早入集合的一项（重插会刷新"最近使用"顺序）。
     */
    #executedSendIds = new Set<string>();

    /**
     * stream.ts 纯函数的副作用集合。
     *
     * 之所以放在类内部而非模块顶层：
     *   - `updateAgentLiveUsage` 需要写 `this.agentLiveUsage` —— 依赖实例；
     *   - 但 loop 反向依赖（streamSide 引用 sessionStore，sessionStore 的 hooks
     *     又回调 messageStore）在模块顶层很容易踩 "used before declaration"；
     *     放入实例内由 `#runsBySession` 等字段按「Public state → Internals」
     *     声明顺序自然规避。
     */
    #side: StreamSideEffects = {
        bumpMessageCount: (delta, sid) =>
            sessionStore.updMessageCount(delta, sid),
        reportMessageError: (msg, from) => {
            try {
                diagnosticsStore.addProblem({
                    type: "error",
                    msg,
                    ...(from ? { from } : {}),
                });
            } catch (err) {
                Logger.error(
                    "[MessageStore] diagnosticsStore.addProblem failed",
                    err,
                );
            }
        },
        updateAgentLiveUsage: (nodeId, patch) => {
            const prev = this.agentLiveUsage[nodeId];
            this.agentLiveUsage[nodeId] = { ...prev, ...patch };
        },
    };

    async init(): Promise<void> {
        try {
            const result = await safeApi().agent.loadBuildin();
            if (!result) {
                Logger.error(
                    "[MessageStore] init builtin tools: loadBuildin 返回空结果（API 层可能尚未就绪或业务失败）",
                );
                return;
            }
            this.builtinTools = result.tools;
        } catch (err) {
            Logger.error("[MessageStore] init builtin tools failed", err);
        }
    }

    async #loadSelectedFromProject(): Promise<void> {
        this.selectedTools = [];
        this.selectedSkills = [];

        try {
            const [tools, skills] = await Promise.all([
                safeApi().project.get(SELECTED_TOOLS_KEY),
                safeApi().project.get(SELECTED_SKILLS_KEY),
            ]);
            this.selectedTools = this.#parseSelectedItems(tools);
            this.selectedSkills = this.#parseSelectedItems(skills);
        } catch (err) {
            Logger.error(
                "[MessageStore] load selected tools/skills failed",
                err,
            );
        }
    }

    #parseSelectedItems(value: unknown): SelectedItem[] {
        if (!Array.isArray(value)) return [];

        const result: SelectedItem[] = [];
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const seen = new Set<string>();

        for (const raw of value) {
            if (!raw || typeof raw !== "object") continue;
            const id = (raw as { id?: unknown }).id;
            if (typeof id !== "string" || !id || seen.has(id)) continue;

            const rawName = (raw as { name?: unknown }).name;
            const name =
                typeof rawName === "string" && rawName.trim()
                    ? rawName
                    : id;

            result.push({ id, name });
            seen.add(id);
        }

        return result;
    }

    persistSelected(kind: "tools" | "skills", items: SelectedItem[]): void {
        if (!projectStore.opened) return;

        const key =
            kind === "tools" ? SELECTED_TOOLS_KEY : SELECTED_SKILLS_KEY;
        const payload: Array<Record<string, string>> = items.map((it) => ({
            id: it.id,
            name: it.name,
        }));

        try {
            void Promise.resolve(
                safeApi().project.set({ key, value: payload }),
            ).catch((err: unknown) => {
                Logger.error(
                    "[MessageStore] persist selected items failed",
                    { key, err },
                );
            });
        } catch (err) {
            Logger.error(
                "[MessageStore] persist selected items failed synchronously",
                { key, err },
            );
        }
    }

    private async reload(): Promise<void> {
        const sid = sessionStore.activeSessionId
        const runState = sid ? this.#runsBySession.get(sid) : undefined
        const running = runState !== undefined

        let liveSnapshot: ChatMessage[] = []
        if (runState?.messages && runState.messages.length > 0) {
            liveSnapshot = runState.messages
        }

        // 会话切换：跨会话的插话草稿一律作废。
        // 判断依据是"新的 sid 和上一次 reload 的 sid 不同"，
        // 同会话内的软 reload（切回来 / 手动刷新）不清，保留编辑语义。
        if (sid && sid !== this.#lastReloadedSid) {
            this.interjectDrafts = {};
        }
        this.#lastReloadedSid = sid ?? null;

        this.messages = []
        // log.debug('[MessageStore] reload() called', {
        //     sid,
        //     running,
        //     liveSnapshot: liveSnapshot.length,
        // })
        this.isReloading = true

        try {
            const loaded = await safeApi().project.listMessage({
                sessionId: sid,
                withTraces: true,
            })
            this.messages = running
                ? restoreRunningMessages(loaded, runState, liveSnapshot)
                : repairIdleMessages(loaded)
            if (runState) {
                runState.messages = this.messages
                if (runState.auto) {
                    runState.auto.messages = this.messages
                }
            }
            log.info(
                `[MessageStore] reload completed, loaded ${this.messages.length} messages, running=${running}`,
            )
        } catch (err) {
            const errMessage = err instanceof Error ? err.message : String(err);
            toast.error(errMessage);
            log.error('[MessageStore] reload() failed', err)
        } finally {
            this.isReloading = false
        }
    }

    // ── Message CRUD ────────────────────────────────────────────
    addMessage(partial: Omit<ChatMessage, "id" | "timestamp" | "sessionId">): ChatMessage {
        const msg: ChatMessage = {
            sessionId: sessionStore.activeSessionId ?? "error",
            id: newId(),
            timestamp: Date.now(),
            ...partial,
        };

        this.messages = [...this.messages, msg];
        sessionStore.updMessageCount();
        return msg;
    }

    async clear(): Promise<void> {
        if (this.isDeleting || this.isLoading || this.isReloading) return;

        const sid = sessionStore.activeSessionId;
        if (!sid) {
            this.messages = [];
            this.collapsedMessages = {};
            return;
        }

        this.isDeleting = true;
        try {
            await safeApi().project.deleteMessagesAfter({ sid, fromTs: 0 });
            this.messages = [];
            this.collapsedMessages = {};
            const state = this.#runsBySession.get(sid);
            if (state) state.messages = null;
        } catch (err) {
            const errText = err instanceof Error ? err.message : String(err);
            toast.error(`清空会话失败：${errText}`);
            Logger.error("[MessageStore] clear() failed", err);
        } finally {
            this.isDeleting = false;
        }
    }

    async deleteMessage(id: string): Promise<void> {
        if (this.isDeleting || this.isLoading || this.isReloading) {
            toast.error("当前有其他操作正在进行，请稍后");
            return;
        }

        const idx = this.messages.findIndex((m) => m.id === id);
        if (idx < 0) return;

        const { start, end } = findPairBoundary(this.messages, idx);
        const targets = this.messages.slice(start, end + 1);
        const ids = targets.map((m) => m.id);

        ids.forEach((mid) => { this.deletingMessages[mid] = true; });
        this.isDeleting = true;

        try {
            for (const mid of ids) {
                await safeApi().project.deleteMessage(mid);
                this.messages = this.messages.filter((m) => m.id !== mid);
                delete this.collapsedMessages[mid];
                delete this.deletingMessages[mid];
            }
        } catch (err) {
            const errText = err instanceof Error ? err.message : String(err);
            toast.error(`删除失败：${errText}`);
            Logger.error("[MessageStore] deleteMessage() failed", { id, err });
        } finally {
            ids.forEach((mid) => { delete this.deletingMessages[mid]; });
            this.isDeleting = false;
        }
    }

    async resendFrom(messageId: string, newContent?: string): Promise<void> {
        if (this.isDeleting || this.isLoading || this.isReloading) {
            toast.error("当前有其他操作正在进行，请稍后");
            return;
        }
        if (!projectStore.opened) {
            toast.error("请先打开一个项目");
            return;
        }

        const idx = this.messages.findIndex((m) => m.id === messageId);
        if (idx < 0) return;
        const target = this.messages[idx];
        if (target.role !== "user") {
            toast.warning("只能从用户消息重新运行");
            return;
        }

        const sid = sessionStore.activeSessionId;
        if (!sid) return;

        const fromTs = target.timestamp - 1;

        this.isDeleting = true;
        try {
            await safeApi().project.deleteMessagesAfter({ sid, fromTs });
            this.messages = this.messages.slice(0, idx);
        } catch (err) {
            const errText = err instanceof Error ? err.message : String(err);
            toast.error(`重新运行前的删除失败：${errText}`);
            Logger.error("[MessageStore] resendFrom() delete failed", err);
            return;
        } finally {
            this.isDeleting = false;
        }

        const userMsg = this.addMessage({
            role: "user",
            content: newContent ?? target.content,
            files: target.files ?? [],
            // 保留原消息的 mode：重新执行时必须沿用"命令/普通消息"意图，
            // 由用户在原始输入内容不变时保持相同语义。
            mode: target.mode ?? null,
        });

        await this.AIResponse(userMsg);
    }

    async regenerate(messageId: string): Promise<void> {
        void messageId;
        toast.warning("重新生成功能尚未实现");
    }

    setLoading(loading: boolean) {
        this.isLoading = loading;
    }

    toggleMessage(messageId: string) {
        this.collapsedMessages[messageId] = !this.collapsedMessages[messageId];
    }

    toggleAllMessages() {
        if (this.messages.length === 0) return;
        const allCollapsed = this.messages.every(
            (m) => this.collapsedMessages[m.id] === true,
        );
        const target = !allCollapsed;
        this.messages.forEach((m) => {
            this.collapsedMessages[m.id] = target;
        });
    }

    toggleTracesVisible() {
        this.tracesVisible = !this.tracesVisible;
    }

    /**
     * 切换命令类消息（mode === "cmd"）的全局显隐。
     * 与 tracesVisible 语义并列；只影响渲染，不影响数据。
     */
    toggleCommandsVisible() {
        this.commandsVisible = !this.commandsVisible;
    }

    // ── Sendmessage queue (crpc) ─────────────────────────────────
    /**
     * 该 session 是否处于任务中（含自动续写）。
     *
     * 只读判断，供 dispatch 层的"入队 or 立即执行"决策；不触碰运行态。
     */
    isSessionRunning(sessionId: string): boolean {
        return this.#runsBySession.has(sessionId);
    }

    /**
     * 把一个待执行的发送任务加入指定 session 的队列。
     *
     * 返回值为该任务在当前 session 队列中的既有任务数量（即前方已有多少）。
     * 用于 crpc_sendmessage 响应中的 queuePosition。
     */
    enqueuePending(pending: PendingSend): number {
        const list = this.#pendingQueue.get(pending.sessionId) ?? [];
        const positionBefore = list.length;
        list.push(pending);
        this.#pendingQueue.set(pending.sessionId, list);
        return positionBefore;
    }

    /**
     * 立即执行一个待执行的发送任务（对应 crpc_sendmessage 在目标 session
     * 空闲时的分支）。
     *
     * 前置：目标 session 当前未处于任务中；若目标 session 不是 active 会话，
     * 这里会先切换（session:changed hook 触发 reload，await 完成后继续）。
     * 切换期间若目标 session 抢占进入 running（极罕见竞态），回退到入队。
     *
     * 流程：
     *   1. 若必要，切换到目标会话；
     *   2. 构造 user 消息（预分配的 messageId），追加到当前 messages；
     *   3. fire-and-forget 触发 AIResponse（不阻塞到 run 结束）；
     *   4. 立即返回 SendMessageResponse（queuePosition=0）。
     */
    async executePendingNow(
        pending: PendingSend,
    ): Promise<SendMessageResponse> {
        const { sessionId: sid, messageId, content, files, mode } = pending;

        if (sid !== sessionStore.activeSessionId) {
            await sessionStore.setActiveSession(sid);
        }

        // 防御：切换/await 期间目标 session 可能已被其它路径占用运行态，
        // 此时回退到入队以避免并发 run。
        if (this.#runsBySession.has(sid)) {
            const queuePosition = this.enqueuePending(pending);
            return { id: messageId, sessionId: sid, queuePosition };
        }

        const userMsg: ChatMessage = {
            sessionId: sid,
            id: messageId,
            role: "user",
            content,
            files,
            timestamp: Date.now(),
            mode,
        };
        this.messages = [...this.messages, userMsg];
        sessionStore.updMessageCount(1, sid);
        this.#recordExecuted(messageId);

        // fire-and-forget：AIResponse 内部包含完整 run 生命周期，
        // 调用方不应阻塞到 run 结束；失败由 AIResponse 内部转为 error message。
        this.AIResponse(userMsg, mode).catch(Logger.error);

        return { id: messageId, sessionId: sid, queuePosition: 0 };
    }

    /**
     * 查询 crpc_sendmessage 的任务状态。
     *
     * - "queued"    ：仍在对应会话的 pendingQueue 中等待；
     * - "executed"  ：已创建对应的 user 消息（内存记录 / active messages 反查）；
     * - "not_found" ：两边都查不到（可能已删除、跨应用重启，或 id 有误）。
     *
     * 说明：`#executedSendIds` 覆盖"本应用生命周期"内的执行记录；跨越重启
     * 后依赖 active messages 反查（仅 active session 可查）。若长期要支持
     * "重启后仍可查"，需要扩展持久化。
     */
    querySendStatus(sessionId: string, messageId: string): SendMessageStatus {
        if (!sessionId || !messageId) return "not_found";

        const queue = this.#pendingQueue.get(sessionId);
        if (queue?.some((p) => p.messageId === messageId)) {
            return "queued";
        }

        if (this.#executedSendIds.has(messageId)) {
            return "executed";
        }

        if (sessionStore.activeSessionId === sessionId) {
            const msg = findMessageIn(this.messages, messageId);
            if (msg) return "executed";
        }

        return "not_found";
    }

    #dequeuePendingForSession(sessionId: string): PendingSend | null {
        const list = this.#pendingQueue.get(sessionId);
        if (!list || list.length === 0) return null;
        const next = list.shift();
        if (!next) return null;
        if (list.length === 0) {
            this.#pendingQueue.delete(sessionId);
        }
        return next;
    }

    #recordExecuted(messageId: string): void {
        // 先 delete 再 add，保证 Set 的迭代顺序反映"最近使用"语义，
        // 供容量裁剪时删除最旧条目使用。
        this.#executedSendIds.delete(messageId);
        this.#executedSendIds.add(messageId);
        const MAX_EXECUTED_SEND_IDS = 1000;
        if (this.#executedSendIds.size > MAX_EXECUTED_SEND_IDS) {
            const oldest = this.#executedSendIds.values().next().value;
            if (oldest !== undefined) {
                this.#executedSendIds.delete(oldest);
            }
        }
    }

    // ── Interject ───────────────────────────────────────────────
    /**
     * 从 traceId 反查所属 messageId。
     *
     * 契约：
     *   - 返回 undefined 表示该 traceId 已不在当前 messages 中；
     *   - 只读，不触碰运行态，UI 由 launcher 侧调用时使用。
     */
    findMessageIdByTraceNodeId(traceId: string): string | undefined {
        if (!traceId) return undefined;
        for (const msg of this.messages) {
            if (!Array.isArray(msg.traces) || msg.traces.length === 0) continue;
            if (findTraceNodeIn(this.messages, msg.id, traceId)) {
                return msg.id;
            }
        }
        return undefined;
    }

    /**
     * 该 agent 当前是否可插话。
     *
     * 判据：
     *   - 有匹配的 trace 节点；
     *   - kind === "agent"；
     *   - status === "running"（不要求 streaming：见 TraceNode 侧注释）。
     *
     * 之所以不用 `streaming` 再叠加一次：
     *   - message.end / trace.end 都会置终态，forceEndTraces 兜底；
     *   - 子 agent 常见 "trace.start 后立刻跟 trace.detail.delta 或直接 end"
     *     的紧凑形态，若 strict 依赖 streaming 会导致短暂窗口里图标不出现。
     */
    isAgentInterjectable(traceId: string): boolean {
        const messageId = this.findMessageIdByTraceNodeId(traceId);
        if (!messageId) return false;
        const node = findTraceNodeIn(this.messages, messageId, traceId);
        if (!node) return false;
        return node.kind === "agent" && node.status === "running";
    }

    /**
     * 获取指定 traceId 的 agent 展示名。
     *
     * 用于 UI（插话对话框标题等）让用户看清"打断的是哪一个 agent"。
     * 语义与 `isAgentInterjectable` 平行：
     *   - 优先 node.agent.name（真实 agent 名，语义清晰）；
     *   - 回退 node.title（部分老协议节点只填 title 而不填 agent.name）；
     *   - 找不到 / 非 agent 节点 / 全都空 → 返回 undefined
     *     （由调用方决定是否在 UI 里呈现名字）。
     */
    getAgentDisplayName(traceId: string): string | undefined {
        const messageId = this.findMessageIdByTraceNodeId(traceId);
        if (!messageId) return undefined;
        const node = findTraceNodeIn(this.messages, messageId, traceId);
        if (!node || node.kind !== "agent") return undefined;
        const name = node.agent?.name?.trim();
        if (name) return name;
        return node.title?.trim() || undefined;
    }

    /**
     * 保存一份插话草稿。
     *
     * 之所以拆成独立 setter（而不是让 UI 直接操作 interjectDrafts）：
     *   - 未来可能要知道"保存时机"做持久化 / 上报；
     *   - 只有 store 有权改内部数据结构，UI 走 setter 是清晰契约。
     */
    setInterjectDraft(draft: InterjectDraft): void {
        if (!draft.traceId) return;
        this.interjectDrafts[draft.traceId] = draft;
    }

    /**
     * 清除某条草稿（成功提交后由 #doInterject 内部调用）。
     */
    clearInterjectDraft(traceId: string): void {
        if (!traceId) return;
        delete this.interjectDrafts[traceId];
    }

    /**
     * 提交插话。
     *
     * 完整职责：
     *   1. 校验 draft（canSubmitDraft）；
     *   2. 通过 traceId 反查 messageId；
     *   3. 通过 #runsBySession 反查 runState 以获取 seqId；
     *   4. 校验 agent 是否仍在运行（isAgentInterjectable + runState 活）；
     *   5. buildPayload → dispatchInterject；
     *   6. 成功清草稿 + toast.success；失败 toast.error + 保留草稿。
     *
     * 返回 true 表示对话框可以关闭（成功）；
     * 返回 false 表示保留对话框（失败 / 校验未通过）。
     */
    async interject(draft: InterjectDraft): Promise<boolean> {
        if (!canSubmitDraft(draft)) {
            toast.warning("请至少填写插话内容、附加文件，或勾选固定指令");
            return false;
        }

        if (!this.isAgentInterjectable(draft.traceId)) {
            toast.warning("该 Agent 已结束运行，无法插话");
            return false;
        }

        const messageId = this.findMessageIdByTraceNodeId(draft.traceId);
        if (!messageId) {
            toast.warning("无法定位目标消息，无法插话");
            return false;
        }

        const sid = sessionStore.activeSessionId;
        const runState = sid ? this.#runsBySession.get(sid) : undefined;
        if (!runState || runState.activeAssistantId !== messageId) {
            toast.warning("无法定位当前运行任务，请稍后再试");
            return false;
        }

        const payload = buildPayload(messageId, runState.seq, draft);

        try {
            await dispatchInterject(payload);
            this.clearInterjectDraft(draft.traceId);
            toast.success("已向 Agent 插话");
            return true;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            Logger.error("[MessageStore] interject failed", err);
            toast.error(`插话失败：${msg}`);
            return false;
        }
    }

    // ── Stream event entry ──────────────────────────────────────
    handleStreamEvent(event: ChatStreamEvent, state?: RunState): void {
        applyStreamEvent(this.messages, event, state, this.#side);
    }

    #syncRunStateForActive(): void {
        const sid = sessionStore.activeSessionId;
        const state = sid ? this.#runsBySession.get(sid) : undefined;
        this.setLoading(Boolean(state));
        this.isAborting = state?.aborting ?? false;
    }

    async #updateSessionTitle(
        sessionId: string,
        userMessage: ChatMessage,
    ): Promise<void> {
        try {
            const title = await buildSessionTitle(this.messages, userMessage);
            if (!title) return;

            // autoTitle 只能作用于当前 active session。
            // 如果标题生成期间用户已切换会话，则避免把标题写到错误的会话上。
            if (sessionStore.activeSessionId !== sessionId) return;

            sessionStore.autoTitle(sessionId, title);
        } catch (err) {
            Logger.error("[MessageStore] update session title failed", err);
        }
    }

    #buildUnpersistedErrorContent(detail: string): string {
        const normalized = detail.trim() || "未知错误";
        const head = normalized.startsWith("处理失败：")
            ? normalized
            : `处理失败：${normalized}`;

        return `${head}\n\n提示：这条提示和触发它的输入不会保存到会话记录，重新加载会话后会丢失。`;
    }

    #appendLocalAssistantError(
        state: RunState,
        content: string,
        targetMessages?: ChatMessage[] | null,
    ): ChatMessage | null {
        const target =
            targetMessages ??
            state.messages ??
            (sessionStore.activeSessionId === state.sessionId
                ? this.messages
                : null);
        if (!target) return null;

        const msg: ChatMessage = {
            id: newId(),
            sessionId: state.sessionId,
            role: "assistant",
            content,
            timestamp: Date.now(),
            streaming: false,
            isError: true,
            traces: [],
        };

        target.push(msg);
        state.localAssistantMessageCreated = true;
        state.autoBlocked = true;
        sessionStore.updMessageCount(1, state.sessionId);
        return msg;
    }

    #finalizeMissingAssistantReply(state: RunState): void {
        if (state.lastAssistantId || state.localAssistantMessageCreated) {
            return;
        }

        const errors = (
            Array.isArray(state.unassociatedErrors)
                ? state.unassociatedErrors
                : []
        )
            .map((e) => (typeof e === "string" ? e.trim() : ""))
            .filter((e) => e.length > 0);

        // 用户主动终止且没有任何错误信息时，不把“未收到 AI 回复”当成异常。
        if (state.controller.signal.aborted && errors.length === 0) {
            return;
        }

        const detail =
            errors.length === 0
                ? "本次没有收到 AI 回复，也没有收到明确错误信息。"
                : errors.length === 1
                    ? errors[0]
                    : errors.map((e, i) => `${i + 1}. ${e}`).join("\n");

        this.#appendLocalAssistantError(
            state,
            this.#buildUnpersistedErrorContent(detail),
        );
    }

    // ── Run lifecycle ───────────────────────────────────────────
    async AIResponse(userMessage: ChatMessage, mode: string | null = null): Promise<boolean> {
        if (this.isDeleting) {
            toast.error("正在删除消息，请稍后");
            return false;
        }
        if (this.isReloading) {
            toast.error("正在同步会话，请稍后");
            return false;
        }
        if (!projectStore.opened) {
            toast.error("请先打开一个项目");
            return false;
        }

        const sid = sessionStore.activeSessionId;
        if (!sid) {
            toast.error("请先选择会话");
            return false;
        }

        if (this.#runsBySession.has(sid)) {
            toast.error("当前会话已有任务正在进行，请等待完成或先终止");
            return false;
        }

        const tools = this.selectedTools.map((t) => t.id);
        const skills = this.selectedSkills.map((s) => s.id);

        const session = sessionStore.sessions.find((s) => s.id === sid);
        const completion = readAutoTaskConfig(session?.extra).completion;
        const autoRuntime = buildAutoRuntime(
            completion,
            mode,
            tools,
            skills,
            this.messages,
        );

        const seq = this.#nextSeq++;
        const runState: RunState = {
            seq,
            sessionId: sid,
            controller: new AbortController(),
            promise: null,
            deferred: createDeferred(),
            activeAssistantId: null,
            aborting: false,
            messages: this.messages,
            auto: autoRuntime,
            appendUserContent: shouldAppendFirstUserContent(autoRuntime),
            lastAssistantId: null,
            unassociatedErrors: [],
            localAssistantMessageCreated: false,
            autoBlocked: false,
        };

        this.#runsBySession.set(sid, runState);
        this.#runsBySeq.set(seq, runState);

        sessionStore.setSessionRunning(sid, true);
        this.isAborting = false;
        this.setLoading(true);

        // 如果model-config尚未保存，立即保存之。
        if (modelConfigStore.isSchedule()) {
            await modelConfigStore.flush();
        }

        const run = this.#run(runState, userMessage, mode, tools, skills);
        runState.promise = run;

        if (userMessage.content && !sessionStore.titleManual(sid)) {
            void this.#updateSessionTitle(sid, userMessage);
        }

        try {
            await run;
            return true;
        } finally {
            if (runState.promise === run) {
                runState.promise = null;
            }
        }
    }

    async #run(
        state: RunState,
        userMessage: ChatMessage,
        mode: string | null,
        tools: string[],
        skills: string[],
    ): Promise<void> {
        const { seq, sessionId } = state;
        const signal = state.controller.signal;
        let stream: AsyncGenerator<ChatStreamEvent> | null = null;

        try {
            Logger.debug("skills,tools:", skills, tools)
            const sendContent =
                state.appendUserContent && state.auto
                    ? appendPassivePrompt(userMessage.content, state.auto)
                    : userMessage.content;

            stream = await safeApi().project.runCommand(
                {
                    msg: sendContent,
                    msgId: userMessage.id,
                    files: userMessage.files ?? [],
                    tools,
                    skills,
                    timestamp: userMessage.timestamp,
                    seq,
                    mode,
                    sessId: sessionId
                },
                { signal },
            );

            for await (const evt of stream) {
                if (signal.aborted) break;
                if (
                    sessionStore.activeSessionId === sessionId &&
                    !this.isReloading
                ) {
                    applyStreamEvent(this.messages, evt, state, this.#side);
                } else if (state.messages) {
                    applyStreamEvent(state.messages, evt, state, this.#side);
                }
            }
        } catch (err) {
            if (signal.aborted) {
                Logger.info("runCommand aborted");
            } else {
                const errText =
                    err instanceof Error ? err.message : String(err);
                const targetMessages =
                    sessionStore.activeSessionId === sessionId
                        ? this.messages
                        : state.messages;

                if (targetMessages) {
                    if (
                        state.activeAssistantId &&
                        findMessageIn(targetMessages, state.activeAssistantId)
                    ) {
                        applyStreamEvent(
                            targetMessages,
                            {
                                type: "message.error",
                                messageId: state.activeAssistantId,
                                error: `处理失败：${errText}`,
                            },
                            state,
                            this.#side,
                        );
                    } else {
                        state.activeAssistantId = null;
                        this.#appendLocalAssistantError(
                            state,
                            this.#buildUnpersistedErrorContent(errText),
                            targetMessages,
                        );
                    }
                }

                if (sessionStore.activeSessionId !== sessionId) {
                    Logger.error("runCommand failed in background session", {
                        sessionId,
                        err,
                    });
                }
            }
        } finally {
            if (stream && typeof stream.return === "function") {
                try {
                    await stream.return(undefined);
                } catch (returnErr) {
                    Logger.error(
                        "Failed to close run command stream safely:",
                        returnErr,
                    );
                }
            }

            await this.#waitForRunEnd(seq, state);

            if (state.activeAssistantId) {
                const isActive = sessionStore.activeSessionId === sessionId;
                const targetMessages = isActive
                    ? this.messages
                    : (state.messages ?? []);
                const m = findMessageIn(targetMessages, state.activeAssistantId);
                if (m) {
                    m.streaming = false;
                    if (signal.aborted && m.content.length === 0) {
                        m.content = "您终止了当前任务,查看日志了解执行细节。";
                    }
                    forceEndTraces(m);
                }
            }

            this.#finalizeMissingAssistantReply(state);

            const nextContent = this.#computeNextAutoContent(state);

            state.activeAssistantId = null;
            state.aborting = false;

            if (this.#runsBySession.get(sessionId) === state) {
                this.#runsBySession.delete(sessionId);
            }
            this.#runsBySeq.delete(seq);

            if (nextContent) {
                this.#startAutoRound(state, nextContent);
            } else {
                // 自动续写已结束，检查该 session 是否有待执行的发送任务。
                // 有则直接接续（保持队列串行语义）；无才进入"结束流程"
                // （清除 running 标记 + IM 回声 + 通知）。
                const nextPending = this.#dequeuePendingForSession(sessionId);
                if (nextPending) {
                    this.#startPendingRound(state, nextPending);
                } else {
                    sessionStore.setSessionRunning(sessionId, false);

                    if (sessionStore.activeSessionId === sessionId) {
                        this.#syncRunStateForActive();
                    }

                    // ── 通道回声 ──
                    // 不再自动续写且当前项目绑定了在线通道时，把最终 AI 回复推回通道。
                    // 最佳努力、不阻塞 run 收尾；内部完整 try/catch。
                    // 触发判定由 #dispatchReplyToChannel 内部完成
                    // （先 channelsStore.isLinkedLoggedInAgentDir 门禁）。
                    void this.#dispatchReplyToChannel(state);

                    this.#notifyChatEnd(sessionId);
                }
            }
        }
    }

    #computeNextAutoContent(state: RunState): string | null {
        if (
            !state.auto ||
            state.autoBlocked ||
            state.controller.signal.aborted
        ) {
            return null;
        }

        const assistantId = state.lastAssistantId;
        if (!assistantId) return null;

        const messages = state.messages ?? [];
        const assistant = findMessageIn(messages, assistantId);
        if (!assistant) return null;

        return decideAutoContinue(state.auto, assistant);
    }

    /**
     * 把本次 run 的最后一条 AI 回复推回绑定的 IM 通道。
     *
     * 触发条件（全部满足才发送）：
     *   1. 当前打开的项目路径非空；
     *   2. 该路径存在「已关联 + 已登录」的通道（由 channelsStore 判定）；
     *   3. 本次 run 产生了「有 content 的非 error」的 assistant 消息；
     *   4. assistant.content trim 之后非空。
     *
     * 约定：
     *   - content 先经 `md2text` 转为纯文本（当前实现原文返回，后续可替换为
     *     实际 markdown 转换）；
     *   - `assistant.files` 为绝对路径数组，逐个作为附件传给通道；
     *   - 任何异常仅记录日志，不影响主流程（通道回声属最佳努力）。
     *
     * 注意：
     *   - `state.messages` 在 run 结束后仍指向该 session 的消息数组（见
     *     RunState.messages 注释），因此即使跑完 run 后用户切走 session，
     *     也能取到本次 run 的消息；
     *   - 不修改 `state` 的其它字段，纯读。
     */
    async #dispatchReplyToChannel(state: RunState): Promise<void> {
        try {
            const projectPath = projectStore.path;
            if (!projectPath) return;

            // 门禁：仅当该 agentDir 存在「已关联 + 已登录」的通道才走回声。
            if (!channelsStore.isLinkedLoggedInAgentDir(projectPath)) return;

            const messageSource = state.messages ?? this.messages;
            const assistantId = state.lastAssistantId;
            if (!assistantId) return;

            const assistant = findMessageIn(messageSource, assistantId);
            if (!assistant || assistant.role !== "assistant") return;
            if (assistant.isError) return;

            const rawContent =
                typeof assistant.content === "string" ? assistant.content : "";
            if (rawContent.trim().length === 0) return;

            const files = Array.isArray(assistant.files)
                ? assistant.files.filter(
                    (f): f is string =>
                        typeof f === "string" && f.trim().length > 0,
                )
                : [];

            await channelsStore.sendReplyByAgentDir(
                projectPath,
                rawContent,
                files.length > 0 ? files : undefined,
            );
        } catch (err) {
            Logger.error(
                "[MessageStore] dispatchReplyToChannel failed",
                err,
            );
        }
    }

    #startAutoRound(prevState: RunState, content: string): void {
        const runtime = prevState.auto;
        const sid = prevState.sessionId;

        if (!runtime) {
            sessionStore.setSessionRunning(sid, false);
            if (sessionStore.activeSessionId === sid) {
                this.#syncRunStateForActive();
            }
            this.#notifyChatEnd(sid);
            return;
        }

        const messages = prevState.messages ?? runtime.messages;
        runtime.messages = messages;

        const userMsg: ChatMessage = {
            id: newId(),
            sessionId: sid,
            role: "user",
            content,
            timestamp: Date.now(),
            // 自动续写轮次的消息不是用户主动发出的命令，始终保持普通消息语义。-- 这不对，但是自动续写在命令模式下好像无用？
            mode: null,
        };

        messages.push(userMsg);
        sessionStore.updMessageCount(1, sid);
        runtime.rounds += 1;

        const state: RunState = {
            seq: this.#nextSeq++,
            sessionId: sid,
            controller: new AbortController(),
            promise: null,
            deferred: createDeferred(),
            activeAssistantId: null,
            aborting: false,
            messages,
            auto: runtime,
            appendUserContent: false,
            lastAssistantId: null,
            unassociatedErrors: [],
            localAssistantMessageCreated: false,
            autoBlocked: false,
        };

        this.#runsBySession.set(sid, state);
        this.#runsBySeq.set(state.seq, state);
        sessionStore.setSessionRunning(sid, true);

        if (sessionStore.activeSessionId === sid) {
            this.isAborting = false;
            this.setLoading(true);
        }

        const run = this.#run(
            state,
            userMsg,
            runtime.mode,
            runtime.tools,
            runtime.skills,
        );
        state.promise = run;

        void run
            .finally(() => {
                if (state.promise === run) {
                    state.promise = null;
                }
            })
            .catch((err) => {
                Logger.error("[MessageStore] auto round failed", err);
                if (this.#runsBySession.get(sid) === state) {
                    this.#runsBySession.delete(sid);
                    this.#runsBySeq.delete(state.seq);
                    sessionStore.setSessionRunning(sid, false);
                    if (sessionStore.activeSessionId === sid) {
                        this.#syncRunStateForActive();
                    }
                    this.#notifyChatEnd(sid);
                }
            });
    }

    /**
     * 从 pendingQueue 取出的一条任务启动新一轮 run。
     *
     * 与 #startAutoRound 的区别：
     *   - 消息内容与 messageId 来自 PendingSend（预先分配），不是自动续写 runtime；
     *   - tools / skills / mode 沿用入队时的 capture 快照；
     *   - auto 配置按 prevState 结束时的 session 重新读取（若该 session 仍启用
     *     自动续写，则本轮也会走 auto 逻辑）。
     *
     * 与 #startAutoRound 共同的语义：
     *   - 创建新的 RunState，注册到 #runsBySession / #runsBySeq；
     *   - 设置 session running 标记；
     *   - fire-and-forget 启动 run，失败回落清理与 notify。
     *
     * 说明：pending 任务与 auto 续写是两条独立路径；二者交替运行直到都不再触发，
     * 才进入"结束流程"（清运行态 + IM 回声 + 通知）。
     */
    #startPendingRound(prevState: RunState, pending: PendingSend): void {
        const sid = pending.sessionId;

        // prevState.messages 指向的就是该 session 完整的消息数组。
        const messages = prevState.messages ?? this.messages;

        const userMsg: ChatMessage = {
            sessionId: sid,
            id: pending.messageId,
            role: "user",
            content: pending.content,
            files: pending.files,
            timestamp: Date.now(),
            mode: pending.mode,
        };
        messages.push(userMsg);
        sessionStore.updMessageCount(1, sid);
        this.#recordExecuted(pending.messageId);

        const session = sessionStore.sessions.find((s) => s.id === sid);
        const completion = readAutoTaskConfig(session?.extra).completion;
        const autoRuntime = buildAutoRuntime(
            completion,
            pending.mode,
            pending.tools,
            pending.skills,
            messages,
        );

        const state: RunState = {
            seq: this.#nextSeq++,
            sessionId: sid,
            controller: new AbortController(),
            promise: null,
            deferred: createDeferred(),
            activeAssistantId: null,
            aborting: false,
            messages,
            auto: autoRuntime,
            appendUserContent: shouldAppendFirstUserContent(autoRuntime),
            lastAssistantId: null,
            unassociatedErrors: [],
            localAssistantMessageCreated: false,
            autoBlocked: false,
        };

        this.#runsBySession.set(sid, state);
        this.#runsBySeq.set(state.seq, state);
        sessionStore.setSessionRunning(sid, true);

        if (sessionStore.activeSessionId === sid) {
            this.isAborting = false;
            this.setLoading(true);
        }

        const run = this.#run(
            state,
            userMsg,
            pending.mode,
            pending.tools,
            pending.skills,
        );
        state.promise = run;

        void run
            .finally(() => {
                if (state.promise === run) {
                    state.promise = null;
                }
            })
            .catch((err) => {
                Logger.error("[MessageStore] pending round failed", err);
                if (this.#runsBySession.get(sid) === state) {
                    this.#runsBySession.delete(sid);
                    this.#runsBySeq.delete(state.seq);
                    sessionStore.setSessionRunning(sid, false);
                    if (sessionStore.activeSessionId === sid) {
                        this.#syncRunStateForActive();
                    }
                    this.#notifyChatEnd(sid);
                }
            });
    }

    async #waitForRunEnd(seq: number, state: RunState): Promise<void> {
        try {
            const suc = await pTimeout(state.deferred.promise, {
                milliseconds: RUNCOMMAND_END_TIMEOUT_MS,
            });
            Logger.debug("runcommand-end confirmed", { seq, suc });
        } catch (err) {
            if (err instanceof TimeoutError) {
                this.#runsBySeq.delete(seq);
                Logger.error(
                    "Timed out waiting for runcommand-end confirmation",
                    { seq },
                );
                const msg =
                    "终止任务超时：未能确认主进程的任务已完全结束。为安全起见,请关闭全部窗口并重启应用。";
                if (sessionStore.activeSessionId === state.sessionId) {
                    this.#appendLocalAssistantError(
                        state,
                        this.#buildUnpersistedErrorContent(msg),
                        this.messages,
                    );
                    toast.error(msg);
                } else {
                    Logger.error(
                        "Timed out waiting for runcommand-end in background session",
                        { seq, sessionId: state.sessionId },
                    );
                }
            } else {
                Logger.error(
                    "Unexpected error while waiting for runcommand-end",
                    err,
                );
            }
        }
    }

    async #notifyChatEnd(sessionId: string): Promise<void> {
        try {
            if (configStore.noAutoNoty) return;
            const sess = sessionStore.getSession(sessionId);
            if (!sess || !sess.title) return;
            const doSwitch = await safeApi().project.notify_user({
                msg: `任务已结束：${sess.title || ""}`,
                // current: sessionId === sessionStore.activeSessionId
            });
            if (doSwitch === true) {
                await sessionStore.setActiveSession(sessionId);
            } else if (sessionId !== sessionStore.activeSessionId) {
                // 不是当前会话，提示一下么？
            }
        } catch (err) {
            Logger.error("[MessageStore] chat.onEnd 同步抛错", getErrorMessage(err));
        }
    }

    async abort(): Promise<void> {
        const sid = sessionStore.activeSessionId;
        if (!sid) return;

        const state = this.#runsBySession.get(sid);
        if (!state?.promise) return;

        state.aborting = true;
        this.isAborting = true;
        state.controller.abort();
        await state.promise;
    }
}

const KEY = Symbol.for("unigen.renderer.messageStore");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const messageStore: MessageStore = ((globalThis as any)[KEY] ??=
    new MessageStore());