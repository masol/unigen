// packages/renderer/src/lib/store/local/msg.svelte.ts

import { channelsStore } from "$lib/store/channel/channelsStore.svelte";
import { diagnosticsStore } from "$lib/store/diagnostics.svelte";
import { projectStore } from "$lib/store/project.svelte";
import { safeApi } from "$lib/utils/api";
import evtbus from "$lib/utils/evtbus";
import { hooks } from "$lib/utils/hook";
import type {
    BuiltinTool,
    QueryMsgQueueItem,
    QueryMsgQueuePayload,
    QueryMsgQueueResponse,
    SendMessageResponse,
} from "@app/main/types";
import log from 'electron-log/renderer';
import Logger from "electron-log/renderer.js";
import pTimeout, { TimeoutError } from "p-timeout";
import { getErrorMessage } from "radashi";
import { toast } from "svelte-sonner";
import { configStore } from "../config.svelte";
import type { ChatMessage, ChatStreamEvent } from "./chat.types";
import { modelConfigStore } from "./model-config.store.svelte";
import { normalizeApproval, type ApprovalId } from "./msg/approval";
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
export type { ApprovalId } from "./msg/approval";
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
            if (target.mode !== "cmd") return;

            target.mode = null;
        });

        hooks.hook("session:changed", async () => {
            await this.reload();
            this.#syncRunStateForActive();
        });
        hooks.hook("project:loaded", async () => {
            await Promise.all([
                this.#loadSelectedFromProject(),
                this.#loadApprovalFromProject(),
            ]);
            // 项目切换：清空输入草稿 —— 草稿属于上一条项目上下文的临时输入，
            // 不应带入新项目。同项目内用户"刷新页面 / 切会话 / 去配置再回"
            // 不会触发此 hook，草稿保留。
            this.clearInputDraft();
        });
        hooks.hook("project:closed", async () => {
            this.selectedTools = [];
            this.selectedSkills = [];
            this.#resetApproval();
            // 关闭项目时同样清空草稿；防止下一个项目打开瞬间闪过上一项目的输入。
            this.clearInputDraft();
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
     * 用户消息「长内容展开」状态（按 messageId 索引）。
     *
     * 语义与「整条消息折叠」(collapsedMessages) 平行但互相独立：
     *   - collapsedMessages[id] === true → 用户点消息 header 的折叠按钮，
     *     整条消息只显示「消息已折叠 · 点击展开」占位；
     *   - contentExpandedMessages[id] === true → 用户点长内容底部的
     *     「展开全部」按钮，把被 line-clamp-6 裁剪的正文展开。
     *
     * 提升到 store（而非留在 UserMessage 组件内 $state）的两个原因：
     *   1. SvelteVirtualChat 会卸载/重挂载消息组件 —— 本地 $state 丢失。
     *      store 保留状态，虚拟滚动往返后用户展开的长内容不会「自己折回去」。
     *   2. 搜索命中定位（Workbench.locateHit）需要在跨组件的位置把它置为 true，
     *      使命中的 mark 从 line-clamp 裁剪区进入可视区。
     *
     * 生命周期：clear() 时置空；deleteMessage() 时按 id 清理。
     */
    contentExpandedMessages = $state<Record<string, boolean>>({});

    /**
     * 全局思考信息（trace）显示开关。
     */
    tracesVisible = $state(true);

    /**
     * 全局命令类消息（mode === "cmd"）显示开关。
     */
    commandsVisible = $state(true);

    selectedTools = $state<SelectedItem[]>([]);
    selectedSkills = $state<SelectedItem[]>([]);
    builtinTools = $state<BuiltinTool[]>([]);

    /**
     * 输入框草稿文本（用户尚未提交的原样文本）。
     *
     * 提升到 store 的原因：ChatInput 的 textarea 是**非受控 DOM**，
     * `bind:this` 只拿到引用，content 本身不在任何 Svelte 状态中。组件卸载
     * 就会丢失 textarea.value。把它提升到 store（单例、随 globalThis 存活），
     * 就能在「切路由到配置页再回来 / 切换会话」这类组件重挂载场景下恢复。
     *
     * 生命周期（本字段唯一需要保护的边界）：
     *   - 用户输入时实时同步 —— ChatInput 的 syncInputState 中调用 setInputDraft；
     *   - 发送成功后清空 —— ChatInput 的 resetInput 中调用 clearInputDraft；
     *   - 项目切换 / 关闭 —— 上方 constructor 的 project hook 中清空；
     *   - 组件卸载**不清空** —— 这正是本字段存在的意义；
     *   - 应用重启 —— store 重建，自然丢失（未落盘，用户未表达此需求）。
     *
     * 注意：不是"发送前规范化内容"，而是 UI 原样文本 —— 不做 trim / 规范化，
     * 保证用户看到的是自己输入的字符；发送链路会自行处理 trim。
     */
    inputDraft = $state("");

    /**
     * 项目级权限（真源：project.approval）。
     *
     * 命名与后端 PERMITTYPE 枚举对齐；值域见 `msg/approval.ts` 的 ApprovalId。
     * 生命周期：
     *   - project:loaded → 读 project.get("approval")，normalize 后写入；
     *   - project:closed → 重置为 default；
     *   - 用户切换 → 走 setApproval() 完成持久化 + 本地更新；
     *   - UI（PermissionPicker）只消耗此状态，不直接触碰 safeApi。
     */
    approval = $state<ApprovalId>("default");

    /**
     * 权限加载态：project:loaded 期间为 true。
     *
     * 用于 PermissionPicker 显示"正在读取当前项目的权限"的 spinner，
     * 避免 UI 短暂展示上一个项目的残留值造成误解。
     */
    approvalLoading = $state(false);

    hasMessages = $derived(this.messages.length > 0);
    lastMessage = $derived(
        this.messages.length > 0
            ? this.messages[this.messages.length - 1]
            : null,
    );

    /**
     * 活跃 agent 节点的「当前上下文占用」实时态。
     */
    agentLiveUsage = $state<Record<string, AgentLiveUsage>>({});

    /**
     * 插话草稿（按 traceId 存放，一份 / 目标 agent）。
     */
    interjectDrafts = $state<Record<string, InterjectDraft>>({});

    /**
     * 生成草稿的唯一 key。外部（TraceNode）只需要 messageId + traceId。
     */
    interjectDraftKey(messageId: string, traceId: string): string {
        return `${messageId}:${traceId}`;
    }

    isAgentRunning(messageId: string, traceId: string): boolean {
        const msg = findMessageIn(this.messages, messageId);
        if (!msg) return false;
        const node = findTraceNodeIn(this.messages, messageId, traceId);
        if (!node) return false;
        return node.status === "running" && node.streaming !== false;
    }

    // ── Internals ───────────────────────────────────────────────
    #lastReloadedSid: string | null = null;

    #nextSeq = 1;

    /**
     * approval 加载的对抗 token：取"最新 seq 的请求"作为权威结果。
     *
     * 场景：
     *   - 切项目时 project.get("approval") 是异步的；若用户在旧请求返回前
     *     又切到下一个项目（或 project:closed 后又 loaded），旧请求的结果
     *     必须被丢弃，否则会写回过期值。
     *   - #resetApproval 递增该 seq，把进行中的 load 直接作废。
     */
    #approvalLoadSeq = 0;

    #runsBySession = new Map<string, RunState>();
    #runsBySeq = new Map<number, RunState>();

    #pendingQueue = new Map<string, PendingSend[]>();
    #executedSendIds = new Set<string>();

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

    /**
     * 读取当前项目 approval（真源 storage）并写入 state。
     *
     * 调用时机：project:loaded hook（每次项目打开 / 切换都会触发）。
     * 语义：
     *   - 若项目未打开（理论不可达，防御）→ 强制回落 default；
     *   - 通过 seq 判定，避免切换项目时旧请求晚到覆盖新值；
     *   - 任意失败回落 default，同时记日志，不阻塞加载流程。
     */
    async #loadApprovalFromProject(): Promise<void> {
        if (!projectStore.opened) {
            this.approval = "default";
            this.approvalLoading = false;
            return;
        }

        const seq = ++this.#approvalLoadSeq;
        this.approvalLoading = true;
        try {
            const stored = await safeApi().project.get("approval");
            if (seq !== this.#approvalLoadSeq) return;
            this.approval = normalizeApproval(stored);
        } catch (err) {
            if (seq !== this.#approvalLoadSeq) return;
            Logger.error("[MessageStore] load approval failed", err);
            this.approval = "default";
        } finally {
            if (seq === this.#approvalLoadSeq) {
                this.approvalLoading = false;
            }
        }
    }

    /**
     * project:closed 时使用：把 approval 重置回 default。
     *
     * 递增 seq 让进行中的 load 失效，避免"关闭项目瞬间旧 load 完成并写回旧值"
     * 这种鬼故事。
     */
    #resetApproval(): void {
        this.#approvalLoadSeq++;
        this.approval = "default";
        this.approvalLoading = false;
    }

    /**
     * 用户切换权限 → 持久化 + 本地更新。
     *
     * 顺序：先 set 后更新本地 —— 若 set 抛错，本地保持原值，避免 UI 与后端真值
     * 漂移；错误由调用方（PermissionPicker）转成 toast。
     *
     * 幂等：next === 当前值直接短路，避免无意义 Io。
     *
     * 并发安全：UI 层在 saving 期间会禁用按钮，正常不会连续调用；
     * 若外部路径并发调用（未来扩展），行为等价于"最后调用者胜" —— 与
     * project.set 的语义一致，不做超出 UI 层保护之外的额外序列化。
     */
    async setApproval(next: ApprovalId): Promise<void> {
        if (next === this.approval) return;
        await safeApi().project.set({ key: "approval", value: next });
        this.approval = next;
    }

    /**
     * 写入输入框草稿。
     *
     * 幂等：值未变化时跳过赋值 —— 避免每次按键都触发响应式更新与下游
     * 依赖（未来若出现"草稿预览"之类的订阅会重算）。
     *
     * 说明：ChatInput 的 syncInputState 会反复调用本方法（value 相同），
     * 幂等保证它不引起循环更新。
     */
    setInputDraft(content: string): void {
        if (this.inputDraft === content) return;
        this.inputDraft = content;
    }

    /**
     * 清空输入框草稿。
     *
     * 调用时机（唯二）：
     *   - ChatInput 发送成功后的 resetInput；
     *   - project:loaded / project:closed（项目切换，见 constructor 上方 hook）。
     * 不用于组件卸载 —— 卸载是"过桥换船"，草稿必须保留。
     */
    clearInputDraft(): void {
        this.inputDraft = "";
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

        if (sid && sid !== this.#lastReloadedSid) {
            this.interjectDrafts = {};
        }
        this.#lastReloadedSid = sid ?? null;

        this.messages = []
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
            this.contentExpandedMessages = {};
            return;
        }

        this.isDeleting = true;
        try {
            await safeApi().project.deleteMessagesAfter({ sid, fromTs: 0 });
            this.messages = [];
            this.collapsedMessages = {};
            this.contentExpandedMessages = {};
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
                delete this.contentExpandedMessages[mid];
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

    toggleCommandsVisible() {
        this.commandsVisible = !this.commandsVisible;
    }

    // ── Sendmessage queue (crpc) ─────────────────────────────────
    isSessionRunning(sessionId: string): boolean {
        return this.#runsBySession.has(sessionId);
    }

    enqueuePending(pending: PendingSend): number {
        const list = this.#pendingQueue.get(pending.sessionId) ?? [];
        const positionBefore = list.length;
        list.push(pending);
        this.#pendingQueue.set(pending.sessionId, list);
        return positionBefore;
    }

    async executePendingNow(
        pending: PendingSend,
    ): Promise<SendMessageResponse> {
        const { sessionId: sid, messageId, content, files, mode } = pending;

        if (sid !== sessionStore.activeSessionId) {
            await sessionStore.setActiveSession(sid);
        }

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

        // 关键：此处必须把 pending 上固化的 tools/skills 显式传给 AIResponse。
        // 否则 AIResponse 会退回用「当下输入栏 selectedTools/selectedSkills」，
        // 使 payload.tools 覆盖与入队时点 capture 快照语义全部失效。
        this.AIResponse(userMsg, mode, {
            tools: pending.tools,
            skills: pending.skills,
        }).catch(Logger.error);

        return { id: messageId, sessionId: sid, queuePosition: 0 };
    }

    /**
     * 查询指定会话（或当前 active 会话）的消息队列；可额外查询某条消息状态。
     *
     * 行为：
     *   - payload.sessionId 空/省略 → 使用 sessionStore.activeSessionId；
     *   - 无 active session 且未指定 sessionId → 抛错（调用方自行处理）；
     *   - payload.messageId 提供 → 额外回填该消息在目标会话下的状态。
     *
     * 状态判定：
     *   "queued"   → 尚在目标会话的 pendingQueue 中等待；
     *   "executed" → 已执行（命中全局 executed 集合 / active session 的
     *                当前 messages / 目标会话当前 runState.messages）；
     *   "not_found" → 三者皆不命中。
     *
     * 备注：`#executedSendIds` 为有限容量 LRU（1000 条），极旧消息可能滚出
     * 从而落入 not_found —— 属于既有设计的权衡，本次重构不动。
     */
    queryMsgQueue(payload: QueryMsgQueuePayload): QueryMsgQueueResponse {
        const target =
            payload.sessionId?.trim() || sessionStore.activeSessionId;
        if (!target) {
            throw new Error(
                "querymsgqueue: 没有可用的会话（active session 为空，且未指定 sessionId）",
            );
        }

        const queue = this.#pendingQueue.get(target) ?? [];
        const queueItems: QueryMsgQueueItem[] = queue.map((p, idx) => ({
            messageId: p.messageId,
            content: p.content,
            files: [...p.files],
            mode: p.mode,
            position: idx,
        }));

        const response: QueryMsgQueueResponse = {
            sessionId: target,
            queue: queueItems,
            queueLength: queueItems.length,
        };

        const queriedMessageId = payload.messageId?.trim();
        if (queriedMessageId) {
            response.messageStatus = {
                messageId: queriedMessageId,
                status: this.#queryMessageStatusInSession(
                    target,
                    queriedMessageId,
                ),
            };
        }

        return response;
    }

    #queryMessageStatusInSession(
        sessionId: string,
        messageId: string,
    ): SendMessageStatus {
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

        // 非活跃但仍在运行的会话：runState.messages 是内存权威快照；
        // 若请求时恰在切换窗口（DB 落盘尚未跟进），从这里兜底可避免误报
        // not_found。
        const runState = this.#runsBySession.get(sessionId);
        if (runState?.messages && findMessageIn(runState.messages, messageId)) {
            return "executed";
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

    isAgentInterjectable(traceId: string): boolean {
        const messageId = this.findMessageIdByTraceNodeId(traceId);
        if (!messageId) return false;
        const node = findTraceNodeIn(this.messages, messageId, traceId);
        if (!node) return false;
        return node.kind === "agent" && node.status === "running";
    }

    getAgentDisplayName(traceId: string): string | undefined {
        const messageId = this.findMessageIdByTraceNodeId(traceId);
        if (!messageId) return undefined;
        const node = findTraceNodeIn(this.messages, messageId, traceId);
        if (!node || node.kind !== "agent") return undefined;
        const name = node.agent?.name?.trim();
        if (name) return name;
        return node.title?.trim() || undefined;
    }

    setInterjectDraft(draft: InterjectDraft): void {
        if (!draft.traceId) return;
        this.interjectDrafts[draft.traceId] = draft;
    }

    clearInterjectDraft(traceId: string): void {
        if (!traceId) return;
        delete this.interjectDrafts[traceId];
    }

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
    /**
     * 启动一次 run。
     *
     * @param overrides 可选覆盖本次 run 的工具 / 技能列表。
     *   - 未提供（undefined）→ 使用入参时点 selectedTools / selectedSkills 快照；
     *   - 提供 → 覆盖对应项，且作为本次 AutoCompletionRuntime 的 tools/skills
     *     快照（自动续写轮次沿用同值，保持整条链路一致）。
     *
     * 之所以需要此参数：
     *   - sendmessage 链路中 PendingSend 已在入队时固化了 tools/skills
     *     （含 payload.tools 的用户显式覆盖），AIResponse 必须尊重该快照，
     *     否则首次「立即执行」路径会用错值（且 payload.tools 覆盖会失效）；
     *   - 直接调用方（resendFrom 等）不传 overrides → 行为与旧版一致。
     */
    async AIResponse(
        userMessage: ChatMessage,
        mode: string | null = null,
        overrides?: { tools?: string[]; skills?: string[] },
    ): Promise<boolean> {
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

        const tools =
            overrides?.tools ?? this.selectedTools.map((t) => t.id);
        const skills =
            overrides?.skills ?? this.selectedSkills.map((s) => s.id);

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
                const nextPending = this.#dequeuePendingForSession(sessionId);
                if (nextPending) {
                    this.#startPendingRound(state, nextPending);
                } else {
                    sessionStore.setSessionRunning(sessionId, false);

                    if (sessionStore.activeSessionId === sessionId) {
                        this.#syncRunStateForActive();
                    }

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

    async #dispatchReplyToChannel(state: RunState): Promise<void> {
        try {
            const projectPath = projectStore.path;
            if (!projectPath) return;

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

    #startPendingRound(prevState: RunState, pending: PendingSend): void {
        const sid = pending.sessionId;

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