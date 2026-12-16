// packages/renderer/src/lib/store/local/session.store.svelte.ts
import { safeApi } from '$lib/utils/api';
import evtbus from '$lib/utils/evtbus';
import { PinyinFuseSearch } from '$lib/utils/fuse';
import { hooks } from "$lib/utils/hook";
import { DbKeys } from '$lib/utils/service/dbkeys';
import { default as log } from 'electron-log/renderer';
import { i18nStore } from '../i18n.svelte';
import type { ChatSession, SessionPatch } from './chat.types';
import { showAutoTaskDialog, type AutoTaskKind } from './sess/auto-task';
import { readAutoTaskConfig } from './sess/session.types';


// ── 类型定义 ──

export interface TimeGroup {
    id: string
    label: string
    sessions: ChatSession[]
}

/**
 * 默认折叠的分组 id：时间段越久远，默认越倾向折叠。
 * 与 `groupedSessions` 中定义的 group.id 一一对应。
 * 新项目加载后，本模块的 `#collapsedGroupIds` 会被重置为这份默认值。
 */
const DEFAULT_COLLAPSED_GROUP_IDS: readonly string[] = ['week', 'month', 'older']

/** 会话在列表中的排序键（降序排列，新的在前） */
function sessionOrderKey(s: Pick<ChatSession, 'createdAt' | 'updatedAt'>): number {
    return s.createdAt ?? s.updatedAt ?? 0
}

// ── SessionStore 类 ──

class SessionStore {
    // ── 私有状态 ──

    // 全量会话列表，需要细粒度 mutation（标题修改、按 id 删除）→ $state
    #sessions = $state<ChatSession[]>([])
    #activeSessionId = $state<string | undefined>(undefined)
    #searchQuery = $state('')

    /**
     * 运行中会话 id 列表（瞬态，不持久化、不属于 ChatSession）。
     *
     * 为什么用「数组 + 整体替换」而不是 Set：
     * $state(new Set()) 的深层响应式在「写入发生在方法内、读取穿透到另一个方法」
     * 这种间接访问路径下不可靠——add()/delete() 后，读取方的 $derived 不会重跑，
     * 表现为「状态已变但 UI 不刷新，切换其它过滤条件时才出现」。
     * 数组整体替换引用能 100% 触发所有读取方的派生重算。
     * running 数量通常为 0~数个，includes 的 O(n) 开销可忽略。
     */
    #runningSessionIds = $state<string[]>([])

    /**
     * 「只看进行中」过滤开关（瞬态、不持久化）。
     *
     * 语义（attentionOnly === true）：只显示「需要用户关注的会话」——
     *   running ∪ unreadCompleted ∪ activeSession
     *
     * 前两者是主体（正在跑 / 刚跑完但用户还没切过去）。active 的加入是
     * 交互闭环所必需的：用户点击一个 unread 会话后会触发 onSessionChange，
     * 该会话的 unread 标记随即被清除；若不加 active 保底，会话会在点击的
     * 同一瞬间从列表里消失，表现为「点了它反而它不见了」。同理，从 URL 或
     * 其它入口切到非 running/unread 的会话时，也该能看到自己正在交互的那一项。
     */
    #attentionOnly = $state(false)

    /**
     * 「已完成但未查看」的会话 id 列表（瞬态、仅内存）。
     *
     * 语义：某会话从运行态退出（`setSessionRunning(id, false)`）且**不是**
     * 当前激活会话时记入；切换该会话（`onSessionChange`）或重新进入运行态
     * （`setSessionRunning(id, true)`）时清除。用于在左侧列表提示「这个任务
     * 已经跑完了但用户还没看」，弥补「多个并行运行时找不到哪个没收尾」的盲区。
     *
     * 与 `#runningSessionIds` 同构，采用「数组 + 整体替换」以确保派生重算可靠。
     * 刷新/项目切换会按 `validIds` 兜底清理，不会持久化。
     */
    #unreadCompletedIds = $state<string[]>([])

    /**
     * 折叠中的分组 id 列表。
     *
     * - 瞬态、不持久化：切到别的项目再切回来会重置为本模块的默认值（见 reload）；
     * - 与 #runningSessionIds 一样采用「数组整体替换」以触发可靠的响应式。
     * - 数组元素是固定的 alpha 分组 id（pinned/today/yesterday/week/month/older），
     *   数量极小，includes 的开销可忽略。
     */
    #collapsedGroupIds = $state<string[]>([...DEFAULT_COLLAPSED_GROUP_IDS])

    // 异步状态机 - init（唯一需要完整状态机的操作）
    #isLoadingInit = $state(false)
    #errorInit = $state<string | null>(null)
    #lastUpdatedInit = $state<number | null>(null)

    // 次要操作的 loading 标记
    #isCreating = $state(false)
    #isDeleting = $state(false)
    #isUpdating = $state(false)

    constructor() {
        log.info('[SessionStore] initialized')

        hooks.hook("project:loaded", async () => {
            //项目加载完毕，开始加载其session list.
            await this.reload();
        })
    }

    // ── 只读门面 ──
    get sessions() { return this.#sessions }
    get activeSessionId() { return this.#activeSessionId }
    get searchQuery() { return this.#searchQuery }
    /** 「只看进行中」过滤是否开启（语义见 `#attentionOnly`） */
    get attentionOnly() { return this.#attentionOnly }

    get isLoadingInit() { return this.#isLoadingInit }
    get errorInit() { return this.#errorInit }
    get lastUpdatedInit() { return this.#lastUpdatedInit }
    get isCreating() { return this.#isCreating }
    get isDeleting() { return this.#isDeleting }
    get isUpdating() { return this.#isUpdating }
    /** 按 id 获取会话；不存在时返回 undefined。返回的是深层代理，调用方可直接读字段 */
    getSession(id: string): ChatSession | undefined {
        return this.#sessions.find((s) => s.id === id)
    }

    // ── 派生状态 ──

    readonly hasSearch = $derived(this.#searchQuery.trim().length > 0)

    /**
     * Fuse 索引：只在 #sessions 变化时重建；
     * 由于 $derived 是惰性的，无搜索时 filteredSessions 不会读取它，索引不会构造。
     */
    #fuseIndex = $derived.by(() =>
        new PinyinFuseSearch(
            this.#sessions.map((s) => ({ id: s.id, text: s.title })),
        ),
    )

    /**
     * 过滤结果：搜索词（Fuse）与「只看进行中」可组合。
     * 无搜索词时不构建/读取 Fuse 索引。
     *
     * 「只看进行中」（attentionOnly）时保留：running ∪ unread ∪ active。
     * 三个依赖数组均在此处被读取，任一变化都会触发本派生重算。
     */
    readonly filteredSessions = $derived.by((): ChatSession[] => {
        let result = this.#sessions

        if (this.hasSearch) {
            const query = this.#searchQuery.trim()
            const matchedIds = new Set(this.#fuseIndex.search(query))
            result = result.filter((s) => matchedIds.has(s.id))
        }

        if (this.#attentionOnly) {
            const runningIds = this.#runningSessionIds
            const unreadIds = this.#unreadCompletedIds
            const activeId = this.#activeSessionId
            // active 保底：
            //   - 用户点 unread 会话 → onSessionChange 会清 unread → 若不加此保底，
            //     该会话会在点击同一瞬间从列表消失（"点了它反而看不到了"）；
            //   - 从 URL 等入口切到非 running/unread 会话时，也应能看到正在交互的项。
            result = result.filter(
                (s) =>
                    runningIds.includes(s.id) ||
                    unreadIds.includes(s.id) ||
                    s.id === activeId,
            )
        }

        return result
    })

    /** 按时间分组：基于 filteredSessions，而非全量 */
    readonly groupedSessions = $derived.by((): TimeGroup[] => {
        const now = i18nStore.dayjs();
        const groups: TimeGroup[] = [
            { id: 'pinned', label: '置顶', sessions: [] },
            { id: 'today', label: '今天', sessions: [] },
            { id: 'yesterday', label: '昨天', sessions: [] },
            { id: 'week', label: '7 天内', sessions: [] },
            { id: 'month', label: '30 天内', sessions: [] },
            { id: 'older', label: '更早', sessions: [] },
        ]

        const sorted = [...this.filteredSessions].sort(
            (a, b) =>
                (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt),
        )

        for (const session of sorted) {
            if (session.pinned) {
                groups[0].sessions.push(session)
                continue
            }

            const ts = i18nStore.dayjs(session.lastMessageAt ?? session.updatedAt)
            const diffDays = now.diff(ts, 'day')

            if (diffDays === 0) groups[1].sessions.push(session)
            else if (diffDays === 1) groups[2].sessions.push(session)
            else if (diffDays <= 7) groups[3].sessions.push(session)
            else if (diffDays <= 30) groups[4].sessions.push(session)
            else groups[5].sessions.push(session)
        }

        return groups.filter((g) => g.sessions.length > 0)
    })

    // ── 主要 Action（完整状态机）──

    /** 加载全量会话；重复调用等于刷新 */
    private async reload(): Promise<void> {
        log.debug('[SessionStore] init() called')
        this.#isLoadingInit = true
        this.#errorInit = null

        try {
            const sessInfo = await safeApi().project.listSessions();
            this.#sessions = sessInfo.sesses;
            // 丢弃已不存在的会话的运行标记（刷新可能发生在项目切换后）
            const validIds = new Set(sessInfo.sesses.map((s) => s.id))
            this.#runningSessionIds = this.#runningSessionIds.filter((id) => validIds.has(id))
            // 同理，清理悬空的「已完成未读」标记，防止指向已删除/旧项目的会话
            this.#unreadCompletedIds = this.#unreadCompletedIds.filter((id) => validIds.has(id))
            // 项目切换后折叠状态回到默认：只保留近期分组展开
            this.#collapsedGroupIds = [...DEFAULT_COLLAPSED_GROUP_IDS]
            this.#lastUpdatedInit = Date.now()
            await this.onSessionChange(sessInfo.active);
            log.info(`[SessionStore] init completed, loaded ${sessInfo.sesses.length} sessions`)
        } catch (err) {
            this.#errorInit = err instanceof Error ? err.message : String(err)
            log.error('[SessionStore] init() failed', err)
        } finally {
            this.#isLoadingInit = false
        }
    }

    private async onSessionChange(newId: string): Promise<void> {
        this.#activeSessionId = newId;

        // 切换到某会话即视为已查看：清除其「已完成未读」标记。
        // 放在 activeSessionId 赋值之后、hook 触发之前，
        // 保证 hook 中读取 sessionStore 状态时已是最新快照。
        if (this.#unreadCompletedIds.includes(newId)) {
            this.#unreadCompletedIds = this.#unreadCompletedIds.filter(
                (x) => x !== newId,
            )
        }

        await hooks.callHookParallel("session:changed");
        // log.debug("session:changed hook over")
    }

    // ── 次要 Action（简化状态机）──

    async createSession(): Promise<string | null> {
        log.debug('[SessionStore] createSession() called')
        this.#isCreating = true
        try {
            const newSession = await safeApi().project.createSession();
            this.#sessions = [newSession, ...this.#sessions]
            // 已经保存为当前激活session了。
            await this.onSessionChange(newSession.id);
            log.info(`[SessionStore] session created, id=${newSession.id}`)
            return newSession.id
        } catch (err) {
            log.error('[SessionStore] createSession() failed', err)
            return null
        } finally {
            this.#isCreating = false
        }
    }

    async deleteSession(id: string): Promise<boolean> {
        log.debug(`[SessionStore] deleteSession() called, id=${id}`)
        this.#isDeleting = true
        try {
            await safeApi().project.deleteSession(id);

            this.#sessions = this.#sessions.filter((s) => s.id !== id)
            this.#runningSessionIds = this.#runningSessionIds.filter((x) => x !== id)
            // 一并清理「已完成未读」标记，避免 id 泄漏到已删除会话上
            this.#unreadCompletedIds = this.#unreadCompletedIds.filter((x) => x !== id)
            if (this.#sessions.length === 0) {
                await this.reload();
            } else if (this.#activeSessionId === id) {
                await this.onSessionChange(this.#sessions[0].id);
            }
            log.info(`[SessionStore] session deleted, id=${id}`)
            return true
        } catch (err) {
            log.error(`[SessionStore] deleteSession() failed, id=${id}`, err)
            return false
        } finally {
            this.#isDeleting = false
        }
    }

    /**
     * 增加session的message Count.不再通知主进程，而是在消息追加时自动更新。
     * @param sessId 对应的sessionId
     */
    updMessageCount(cnt = 1, sessId?: string): void {
        const sid = sessId ?? this.#activeSessionId;
        const session = this.#sessions.find((s) => s.id === sid)
        if (session) {
            session.messageCount += cnt;
        }
    }

    // 指示给定sid的标题是否已经手动修改过了。
    titleManual(sid: string): boolean {
        const session = this.#sessions.find((s) => s.id === sid)
        if (session?.titleManual) {
            return true;
        }
        return false;
    }

    // 自动更新title，不调用主进程，而是采用相同算法。
    autoTitle(sid: string, newTitle: string): void {
        const session = this.#sessions.find((s) => s.id === sid)
        // Logger.debug(newTitle, " session autoTitle session=", session)
        if (session && !session.titleManual) {
            session.title = newTitle
        }
    }

    async updateSessionTitle(id: string, newTitle: string): Promise<boolean> {
        log.debug(`[SessionStore] updateSessionTitle() called, id=${id}`)
        this.#isUpdating = true
        try {
            await safeApi().project.updateSessTitle({ id, title: newTitle })
            const session = this.#sessions.find((s) => s.id === id)
            if (session) {
                session.title = newTitle
                session.titleManual = true
            }
            log.info(`[SessionStore] session title updated, id=${id}`)
            return true
        } catch (err) {
            log.error(`[SessionStore] updateSessionTitle() failed, id=${id}`, err)
            return false
        } finally {
            this.#isUpdating = false
        }
    }

    async setPinned(id: string, pinned: boolean): Promise<boolean> {
        log.debug(`[SessionStore] setPinned() called, id=${id}, pinned=${pinned}`)
        const session = this.#sessions.find((s) => s.id === id)
        if (!session) return false
        if (session.pinned === pinned) return true

        try {
            await safeApi().project.pinSession({ id, pin: pinned })
            session.pinned = pinned
            log.info(`[SessionStore] session pinned updated, id=${id}, pinned=${pinned}`)
            return true
        } catch (err) {
            log.error(`[SessionStore] setPinned() failed, id=${id}`, err)
            return false
        }
    }

    // ── 扩展配置（extra）──

    /**
     * 合并写入 session.extra 的顶层 key。
     *
     * 语义：**顶层浅合并**（不覆盖未提及的 key）。
     * 服务端 updateSessionExtra 以整体替换语义持久化，合并逻辑在客户端完成，
     * 这样调用方只需关心自己那一片配置。
     */
    async updateSessionExtra(
        id: string,
        patch: Record<string, unknown>,
    ): Promise<boolean> {
        const session = this.#sessions.find((s) => s.id === id)
        if (!session) return false

        const currentExtra =
            session.extra && typeof session.extra === 'object'
                ? session.extra
                : {}
        const nextExtra = { ...currentExtra, ...patch }

        this.#isUpdating = true
        try {
            await safeApi().project.updateSessionExtra({ id, extra: nextExtra })
            session.extra = nextExtra
            log.info(`[SessionStore] session extra updated, id=${id}`)
            return true
        } catch (err) {
            log.error(`[SessionStore] updateSessionExtra() failed, id=${id}`, err)
            return false
        } finally {
            this.#isUpdating = false
        }
    }

    /**
     * 打开「自动任务」对话框，并在确认后写回 session.extra.autoTask。
     *
     * - kind 默认为 "completion"（自动续写，目前唯一完成实现的策略）；
     * - 对话框本身按 kind 拆分到 sess/auto-*，store 只负责编排；
     * - 取消（onCancel）时 showAutoTaskDialog 返回 null，不写库。
     */
    async openAutoTaskDialog(
        sessionId: string,
        kind: AutoTaskKind = "completion",
    ): Promise<void> {
        const session = this.#sessions.find((s) => s.id === sessionId)
        if (!session) return

        const initialConfig = readAutoTaskConfig(session.extra)
        const result = await showAutoTaskDialog(kind, initialConfig)
        if (result == null) return

        await this.updateSessionExtra(sessionId, { autoTask: result })
    }

    // ── 运行状态（瞬态、本地）──

    /**
     * 设置某会话的运行状态。
     * 由消息流 / 任务执行事件源调用；重复设置相同值不做任何事。
     *
     * 用数组整体替换（而非 Set.add/delete），确保写入一定触发
     * filteredSessions 与 session.item 中 isRunning 的派生重算。
     *
     * 副作用（`#unreadCompletedIds`）：
     *   - 进入运行态（false → true）：若之前残留「已完成未读」标记，
     *     则清除——用户主动触发了新的运行，视为已关注。
     *   - 退出运行态（true → false）：若此会话不是当前激活会话，
     *     记入「已完成未读」，让左侧显示绿色圆点提示用户。
     */
    setSessionRunning(id: string, running: boolean): void {
        const current = this.#runningSessionIds
        const exists = current.includes(id)
        if (exists === running) return

        this.#runningSessionIds = running
            ? [...current, id]
            : current.filter((x) => x !== id)

        if (running) {
            // 进入运行态：清除可能残留的「已完成未读」标记
            if (this.#unreadCompletedIds.includes(id)) {
                this.#unreadCompletedIds = this.#unreadCompletedIds.filter(
                    (x) => x !== id,
                )
            }
        } else if (
            id !== this.#activeSessionId &&
            !this.#unreadCompletedIds.includes(id)
        ) {
            // 退出运行态且非当前激活会话 → 标记为「已完成未读」
            this.#unreadCompletedIds = [...this.#unreadCompletedIds, id]
        }
    }

    /** 供条目组件在 $derived 中读取；includes 遍历数组会建立依赖 */
    isRunning(id: string): boolean {
        return this.#runningSessionIds.includes(id)
    }

    /**
     * 某会话是否处于「已完成但未查看」状态。
     *
     * 供条目组件在 `$derived` 中读取，与 `isRunning` 同构：
     * 读取 `#unreadCompletedIds` 会建立响应式依赖，任意 toggle 均会触发重算。
     */
    isUnreadCompleted(id: string): boolean {
        return this.#unreadCompletedIds.includes(id)
    }

    /**
     * 需要用户关注的会话数：运行中 + 「已完成但未查看」的合计。
     *
     * 供左侧 activity「会话管理」入口的 badge 使用（与「对话设置」的
     * `modelConfigStore.overrideCount` badge 风格一致，数字由 UI 层负责
     * 0 隐藏与 99+ 折叠）。
     *
     * ⚠️ 语义已由「仅运行中」扩展为包含「已完成未查看」的会话：让 badge 同时
     * 提示两类需要用户关注的状态。两类集合互斥（进入运行态时会清除未读标记），
     * 合计无重复计数。若需单独获取某一类，请使用 `runningOnlyCount` 或
     * `unreadCompletedCount`。
     *
     * 读取 `#runningSessionIds.length` 与 `#unreadCompletedIds.length` 均会
     * 追踪数组引用（每次 toggle 整体替换），因此在响应式上下文（如 `$derived`
     * 或模板内）中调用可自动响应状态切换。
     */
    get runningSessionCount(): number {
        return this.#runningSessionIds.length + this.#unreadCompletedIds.length
    }

    /** 仅「运行中」的会话数（不含「已完成未查看」）。 */
    get runningOnlyCount(): number {
        return this.#runningSessionIds.length
    }

    /** 「已完成但未查看」的会话数。 */
    get unreadCompletedCount(): number {
        return this.#unreadCompletedIds.length
    }

    /** 设置「只看进行中」过滤开关（语义见 `#attentionOnly`）。 */
    setAttentionOnly(value: boolean): void {
        this.#attentionOnly = value
    }

    /** 切换「只看进行中」过滤开关。 */
    toggleAttentionOnly(): void {
        this.#attentionOnly = !this.#attentionOnly
    }

    // ── 分组折叠状态（瞬态、本地）──

    /**
     * 某分组当前是否折叠。
     *
     * 读取 `#collapsedGroupIds`（整体引用）即建立响应式依赖：
     * 在 `$derived` / 模板表达式中调用即可随 toggle 自动重算。
     */
    isGroupCollapsed(id: string): boolean {
        return this.#collapsedGroupIds.includes(id)
    }

    /** 切换某分组的折叠状态。重复调用同一 id 会来回翻转。 */
    toggleGroupCollapsed(id: string): void {
        const current = this.#collapsedGroupIds
        this.#collapsedGroupIds = current.includes(id)
            ? current.filter((x) => x !== id)
            : [...current, id]
    }

    /**
     * 显式设置某分组是否折叠（幂等；状态未变则直接返回）。
     * 保留给外部 UI（例如未来「折叠全部 / 展开全部」按钮），
     * 目前由 `isGroupCollapsed` + `toggleGroupCollapsed` 覆盖主路径。
     */
    setGroupCollapsed(id: string, collapsed: boolean): void {
        const current = this.#collapsedGroupIds
        if (current.includes(id) === collapsed) return
        this.#collapsedGroupIds = collapsed
            ? [...current, id]
            : current.filter((x) => x !== id)
    }

    /** 折叠状态回到出厂默认（week/month/older 折叠）。 */
    resetCollapsedGroups(): void {
        this.#collapsedGroupIds = [...DEFAULT_COLLAPSED_GROUP_IDS]
    }

    // ── 本地状态操作（无异步、无状态机）──

    /**
     * Upsert 一条会话：
     * - 已存在（同 id）→ 用 patch 就地合并字段（细粒度 mutation，$state 深度代理保证响应式）
     * - 不存在 → 构造一条会话，按 createdAt 降序插入到正确位置
     *
     * 纯本地操作：不发请求、不改 activeSessionId。
     * #sessions 变化后，#fuseIndex / filteredSessions / groupedSessions 会自动重算。
     */
    upsertSession(patch: SessionPatch): void {
        const idx = this.#sessions.findIndex((s) => s.id === patch.id)

        if (idx !== -1) {
            Object.assign(this.#sessions[idx], patch)
            log.debug(`[SessionStore] session merged, id=${patch.id}`)
            return
        }

        // 补全排序所需的时间戳；其余字段由调用方保证完整
        const now = Date.now()
        const incoming = {
            ...patch,
            createdAt: patch.createdAt ?? now,
            updatedAt: patch.updatedAt ?? now,
        } as ChatSession

        const incomingKey = sessionOrderKey(incoming)

        // 列表按 key 降序：插在第一个比它「旧」的元素之前
        const insertAt = this.#sessions.findIndex((s) => sessionOrderKey(s) < incomingKey)

        if (insertAt === -1) {
            this.#sessions.push(incoming)
        } else {
            this.#sessions.splice(insertAt, 0, incoming)
        }

        log.info(
            `[SessionStore] session inserted, id=${patch.id}, at=${insertAt === -1 ? 'tail' : insertAt}`,
        )
    }

    setSearchQuery(value: string): void {
        this.#searchQuery = value
    }

    clearSearch(): void {
        this.setSearchQuery('')
    }

    async setActiveSession(id: string): Promise<boolean> {
        if (id === this.#activeSessionId) return false;
        evtbus.emit("switch-session", { state: "start" });
        log.debug(`[SessionStore] setActiveSession() called, id=${id}`)
        const bOk = await safeApi().project.set({
            key: DbKeys.sessionId,
            value: id
        })
        // 发生错误，set返回undefined.
        if (!bOk) {
            evtbus.emit("switch-session", { state: "failed" });
            return false;
        }
        // 不失败时，在message reload会自行重置为false.
        await this.onSessionChange(id);
        return true;
    }
}

// ── 单例导出 ──
const KEY = Symbol.for('unigen.renderer.sessionStore')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const sessionStore: SessionStore = ((globalThis as any)[KEY] ??= new SessionStore())