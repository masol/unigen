// packages/renderer/src/route/page/settings/channels/channelsStore.svelte.ts
//
// 通道设置页专用 Store（v13）。
//
// 字段：`linked`（持久）/ `loggedIn`（runtime）/ `agentDir`（持久）/
//       `status`（runtime 完整状态，v13 新增）。
// 语义：见 main/types/shared/channels.ts 文件头。
//
// ── 真相源定位（v11） ───────────────────────────────────────────────
//
// 本 store 是**通道运行状态**的唯一真相源：
//   - 状态条 `ChannelRunningIndicator` 只读 `runningItems` 派生,不持有
//     任何状态,也不在 `onMount` 里触发数据拉取；
//   - 设置页 `ChannelCard` / `ChannelsSearchBar` 也只读 `items` /
//     `filtered` / `linkedCount` 等派生；
//   - `initialize()` 由应用启动流程在运行环境就绪后、任意 UI 进入前
//     调用一次；之后跟随 `channel:status` 事件做增量修补。任何组件都
//     **不应该**主动调用 `initialize()`。
//
// 之所以要把初始化从构造函数中移出,是因为:
//   - 构造时 `safeApi()` 可能尚不可用,不能在构造函数里触发 RPC；
//   - "谁先挂载"是不确定的(状态条可能比设置页更早,反之亦然),
//     如果为某个组件触发,数据正确性就会依赖那个组件的出现；
//   - 事件订阅在 `initialize()` 内同步建立(`#attach`),之后异步拉基线,
//     不存在"先拉到基线、之后事件覆盖"的窗口丢事件。
//
// ── v9 变更 ─────────────────────────────────────────────────────────
//
//   - `startLogin` **删除**原先的 `if (loggedIn) await cancelLogin(...)` 前置 stop：
//     该调用会 `stop + reconcile`，若配置 eligible 会立刻被拉起来，
//     导致后续 `qrLoginURL` 的 `getLoginQr` 因「当前会话运行中」被拒。
//     现在前置 stop 由主进程 `qrLoginURL` 内部处理（裸 stop，不 reconcile）。
//
// ── v10 变更（历史） ────────────────────────────────────────────────
//
//   - 构造函数中自动 `hydrate()`，作为"事件丢失兜底"；
//   - `channel:status` 订阅幂等(`#attached` 保护)；
//   - hydrate 的竞态仲裁改为"事件优先"：**已存在于 `runtimeByType` 的
//     通道,不被 hydrate 结果覆盖**。事件语义是"我变了",hydrate 是
//     "某一刻快照",两者混合时事件必然反映更新的状态；
//   - 新增 `runningItems` 派生,定死"运行中"的判定依据（`status ∈
//     {running, starting}`），供状态条消费。
//
// ── v11 变更 ────────────────────────────────────────────────────────
//
//   - 构造函数不再自动 attach / hydrate；新增公开 `initialize()`，
//     由应用在运行环境就绪后、任意 UI 进入前调用一次；
//   - 原 `hydrate()` 改为私有 `syncRuntimeSnapshot()`；
//   - `initialize()` 幂等，重复调用返回同一个 Promise；失败可重试；
//   - 事件订阅与基线同步顺序固定为：先 attach，再拉快照；
//   - 新增 `sendReplyByAgentDir`：对外暴露"按 agentDir 向对应通道回声"的
//     能力；供 messageStore 在 run 结束时推送最终 AI 回复。
//
// ── v13 变更 ────────────────────────────────────────────────────────
//
//   - `ChannelItem` 新增 `status: ChannelStatusKind` 字段 —— UI 组件
//     由此可精确区分 `starting` / `running` / `stopped` / `error`，
//     解决"从未启动直接跳变到已启动"的中间态缺失问题（v12 及以前
//     只能读 `loggedIn` 布尔，而 `starting` 期间 `loggedIn=false`）。
//   - 新增 `channel:login` 事件订阅（此前 **renderer 只订阅了
//     `channel:status`，`channel:login` 事件被静默丢弃**）：
//       - 主进程 `notifyLogin('scanned')` → 广播 `channel:login`
//         `state='scanned'` —— UI 据此灰化二维码，给予用户"已扫码"
//         视觉反馈（微信 / 钉钉都会发）；
//       - 主进程 `notifyLogin('authenticated')` / `'expired'` 同步记录。
//   - 新增 `loginStateByType` state + `getLoginState(type)` 方法：
//     按 type 记录该 type 最近一次 login 事件的 `state`；UI 通过
//     `getLoginState(loginType)` 读取当前 dialog 的登录状态。
//   - 新增 `startingItems` 派生：只含 `status === 'starting'` 的通道，
//     供 UI 若需精确渲染"启动中..."文案使用。
//   - `startLogin` / `closeLogin` 会在切换 / 关闭 dialog 时清空对应
//     type 的 `loginStateByType` —— 避免上一次 dialog 的残留状态污染。
//
//   为什么 `channel:login` 只在 `loginType === payload.type` 时记录：
//     微信 SDK 的 `session:expired`（runtime 会话过期）也会走
//     `notifyLogin('expired')` 广播 `channel:login state='expired'` ——
//     这是**运行期事件**，与 dialog 中"二维码过期"不同场景。若不加
//     `loginType` 过滤，会污染当前 dialog 的状态展示。通过"只在
//     dialog 对该 type 打开时记录"这一约定，两个语义自然分离。
//
//   为什么 `runningItems` 保持不变（仍含 `starting`）：
//     状态条（`ChannelRunningIndicator`）消费它，语义是"这个通道被
//     启动了"，`starting` 属于该范畴。若要精确区分"启动中"和"运行中"，
//     UI 组件读 `item.status` 即可 —— 不需要改变聚合视图。

import { configStore } from '$lib/store/config.svelte';
import { safeApi } from '$lib/utils/api';
import evtbus from '$lib/utils/evtbus';
import { PinyinFuseSearch } from '$lib/utils/fuse';
import type {
    ChannelLoginEvent,
    ChannelRuntimeInfo,
    ChannelStatusKind,
    ChannelType,
} from '@app/main/types';
import log from 'electron-log/renderer';
import { toast } from 'svelte-sonner';
import {
    openProjectDirectory,
    cancelLogin as rpcCancelLogin,
    sendChannelReply,
} from './channelsApi';
import {
    CHANNEL_CATALOG,
    type ChannelCatalogEntry,
} from './channelsCatalog';

export interface ChannelItem extends ChannelCatalogEntry {
    /** 是否已关联账号（= configStore.channels[i].linked）。持久化事实。 */
    linked: boolean;
    /** 是否在当前会话中（来自 channel:status 广播 / hydrate）。 */
    loggedIn: boolean;
    /** 用户选定的项目目录；空字符串表示未设置。 */
    agentDir: string;
    /**
     * 完整运行态（v13 新增）：`stopped` / `starting` / `running` / `error`。
     *
     * UI 组件应基于此字段而非 `loggedIn` 布尔来展示状态：
     *   - `stopped`  → "未启动"
     *   - `starting` → "启动中..."（**v13 之前无法表达**）
     *   - `running`  → "运行中"
     *   - `error`    → "异常 / 需重新关联"（配合 `linked` 可进一步细分：
     *                   `linked=false` → "重新扫码关联"，
     *                   `linked=true`  → "连接错误"）
     *
     * 若 runtime 尚未到达（首次启动，`runtimeByType` 无该 type 数据），
     * 默认 `'stopped'`。
     */
    status: ChannelStatusKind;
}

class ChannelsStore {
    readonly catalog = CHANNEL_CATALOG;

    /** 主进程广播过来的 runtime 快照表（type → status），用于见到 loggedIn / status。 */
    private runtimeByType: Record<string, ChannelRuntimeInfo> = $state({});

    /**
     * 各 type 最近一次 `channel:login` 事件的 state（v13 新增）。
     *
     * 用途：UI 展示"已扫码 / 二维码过期 / 已认证"等即时反馈 ——
     *   典型场景是扫码 dialog 中，收到 `scanned` 后灰化二维码。
     *
     * 生命周期：
     *   - `startLogin(type)` 时清空该 type 的条目（干净起点）；
     *   - dialog 打开期间，主进程的 `login` 事件依次到达并被记录；
     *   - `closeLogin()` 时清空该 type 的条目。
     *
     * 记录过滤：**仅当 `loginType === payload.type` 时记录**（见文件头
     *   v13 说明）。避免 runtime `session:expired` 事件污染 dialog。
     */
    private loginStateByType: Record<string, ChannelLoginEvent['state']> =
        $state({});

    /** 事件订阅幂等保护；全局单例只挂一次。 */
    #attached = false;

    /** `initialize()` 幂等缓存；失败时清空以便重试。 */
    private initializePromise: Promise<void> | null = null;

    items: ChannelItem[] = $derived(
        this.catalog.map((entry) => {
            const channels = configStore.channels ?? []; // 防御 undefined
            const found = channels.find((c) => c.type === entry.type);
            const rt = this.runtimeByType[entry.type];
            return {
                ...entry,
                linked: found?.linked ?? false,
                loggedIn: rt?.loggedIn ?? false,
                agentDir: found?.agentDir ?? '',
                status: rt?.status ?? 'stopped',
            };
        }),
    );

    /**
     * 只包含「运行中」的通道（`running` / `starting`）。
     *
     * 状态条（`ChannelRunningIndicator`）读取此派生，与设置页共享
     * 同一 truth source —— 状态条本身不持有独立状态。
     *
     * 过滤依据是 `runtimeByType[type].status` 而非 `loggedIn`：
     *   - `starting`（SDK 正在拉起但尚未进入会话）也属于"启动了"，
     *     用户预期能在状态条上看到；
     *   - `loggedIn` 是会话心跳，会在短暂掉线 / `session:expired` 后
     *     变 false，但通道本身仍在 `running`（等待 SDK 重连），
     *     不应因为一次心跳丢失就从状态条消失。
     */
    runningItems: ChannelItem[] = $derived(
        this.items.filter((item) => {
            const rt = this.runtimeByType[item.type];
            return rt?.status === 'running' || rt?.status === 'starting';
        }),
    );

    /**
     * 只包含「启动中」的通道（`status === 'starting'`，v13 新增）。
     *
     * 与 `runningItems` 的关系：`startingItems ⊂ runningItems`。
     *   - 状态条若想区分"启动中"和"运行中"，用 `startingItems` 过滤；
     *   - 卡片若想看单个通道状态，读 `item.status` 直接判定。
     */
    startingItems: ChannelItem[] = $derived(
        this.items.filter((item) => item.status === 'starting'),
    );

    searchQuery = $state('');
    showOnlyLinked = $state(false);

    isFiltering = $derived(
        this.searchQuery.trim() !== '' || this.showOnlyLinked,
    );

    loginType = $state<ChannelType | null>(null);

    private pinyinSearch: PinyinFuseSearch = $derived(
        new PinyinFuseSearch(
            this.items.map((item) => ({
                id: item.type,
                text: `${item.name} ${item.description} ${item.type}`,
            })),
            { threshold: 0.4, ignoreLocation: true },
        ),
    );

    filtered: ChannelItem[] = $derived.by(() => {
        let out = this.items;
        const q = this.searchQuery.trim();
        if (q) {
            const byType = new Map(
                this.items.map((item) => [item.type, item] as const),
            );
            out = this.pinyinSearch
                .search(q)
                .map((id) => byType.get(id as ChannelType))
                .filter((item): item is ChannelItem => item !== undefined);
        }
        if (this.showOnlyLinked) {
            out = out.filter((item) => item.linked);
        }
        return out;
    });

    linkedCount = $derived(this.items.filter((item) => item.linked).length);

    /**
     * 已关联且当前已登录的 agentDir 索引。
     *
     * 频繁查询走 Set.has，O(1)。
     * 空字符串 / 纯空白 agentDir 视为“未设置”，不进入索引。
     */
    private readonly linkedLoggedInAgentDirs: ReadonlySet<string> = $derived(
        new Set(
            this.items
                .filter(
                    (item) =>
                        item.linked &&
                        item.loggedIn &&
                        item.agentDir.trim() !== '',
                )
                .map((item) => item.agentDir),
        ),
    );

    constructor() {
        // 构造阶段只允许做不依赖运行环境的纯字段初始化。
        // 事件订阅与运行态基线同步统一由 initialize() 完成，
        // 避免在 safeApi() 尚不可用时触发 RPC。
    }

    /**
     * 应用级初始化入口。
     *
     * 必须在运行环境就绪后、任意 UI 进入前调用一次。
     * 幂等：重复调用返回同一个 Promise；若初始化失败，下次可重试。
     */
    initialize(): Promise<void> {
        if (this.initializePromise) return this.initializePromise;

        this.initializePromise = (async () => {
            // 顺序敏感：先同步挂事件订阅，再异步拉基线。
            // 若反过来，快照返回前到达的 channel:status 会丢失。
            this.#attach();
            await this.syncRuntimeSnapshot();
        })().catch((err) => {
            this.initializePromise = null;
            throw err;
        });

        return this.initializePromise;
    }

    /**
     * 挂载事件订阅（幂等）。由 `initialize()` 在拉取基线前调用。
     */
    #attach(): void {
        if (this.#attached) return;

        evtbus.on('channel:status', (info) => {
            log.debug(
                `[channelsStore] channel:status type=${info.type} ` +
                `status=${info.status} loggedIn=${info.loggedIn}`,
            );
            this.runtimeByType = {
                ...this.runtimeByType,
                [info.type]: info,
            };
        });

        // v13 新增：订阅 channel:login 事件。此前 renderer 只订阅
        // channel:status，channel:login 事件被静默丢弃 —— UI 看不到
        // "已扫码" / "二维码过期" / "已认证"，扫码 dialog 缺乏中间
        // 反馈的根源。
        evtbus.on('channel:login', (payload: ChannelLoginEvent) => {
            log.debug(
                `[channelsStore] channel:login type=${payload.type} ` +
                `state=${payload.state} retry=${payload.retry ?? false} ` +
                `currentLoginType=${this.loginType}`,
            );

            // 只在 dialog 对该 type 打开时记录 —— 见文件头 v13 说明：
            // runtime session:expired 也会广播 login state='expired'，
            // 那是运行期事件，不该污染 dialog 的登录状态。
            if (this.loginType !== payload.type) return;

            this.loginStateByType = {
                ...this.loginStateByType,
                [payload.type]: payload.state,
            };
        });

        this.#attached = true;
    }

    /**
     * 主动同步当前运行态快照（填补 initialize 之前丢失的事件）。
     *
     * 私有：只由 `initialize()` 调用。
     *
     * ── 竞态仲裁 ─────────────────────────────────────────────────────
     * 事件 vs 快照的语义差异：
     *   - `channel:status`：主进程"状态已变更"的**主动推送**；
     *   - `getRunningSnapshot`：某一时刻的**快照**。
     * 若两者混合,必然事件反映更新后的状态（因为事件是在状态变更**之后**
     * 才发出的）。故本方法严格遵守「事件优先」：
     *
     *   - `runtimeByType[type]` **已存在**（= 曾收到过该通道的 status 事件）
     *     → 不覆盖,保留事件值；
     *   - `runtimeByType[type]` **不存在** → 用快照填充(基线)。
     *
     * 唯一例外:快照中 `status` 与其一致但字段(如 `startedAt`)有细微差异
     * —— 我们**不覆盖**,因为事件是后来者。
     * 这避免了"旧快照回写覆盖新事件"的经典 bug。
     *
     * 幂等：多次调用对同一通道只会在首次缺失时填充,无副作用。
     */
    private async syncRuntimeSnapshot(): Promise<void> {
        try {
            const snap: ChannelRuntimeInfo[] = await safeApi().channels.getRunningSnapshot();

            log.debug(
                `[channelsStore] syncRuntimeSnapshot len=${snap?.length ?? 0}` +
                (snap && snap.length > 0
                    ? ` types=` +
                    snap.map((s) => `${s.type}:${s.status}`).join(',')
                    : ''),
            );

            if (!snap || snap.length === 0) return;

            let changed = false;
            const next: Record<string, ChannelRuntimeInfo> = { ...this.runtimeByType };
            for (const rt of snap) {
                if (next[rt.type] !== undefined) {
                    // 已有事件数据,不覆盖（事件优先）。
                    continue;
                }
                next[rt.type] = rt;
                changed = true;
            }
            if (changed) {
                this.runtimeByType = next;
            }
        } catch (err) {
            log.warn(
                `[channelsStore] syncRuntimeSnapshot() 拉取运行态快照失败：${err instanceof Error ? err.message : String(err)
                }`,
            );
            // 失败无副作用：状态条退回"0 个运行中"，等待后续事件修补。
        }
    }

    agentDirsInUse(excludeType: ChannelType): string[] {
        return this.items
            .filter(
                (item) =>
                    item.type !== excludeType && item.agentDir.trim() !== '',
            )
            .map((item) => item.agentDir.trim());
    }

    /**
     * 同步检查：是否存在一个通道同时满足
     *   linked === true
     *   loggedIn === true
     *   agentDir === path
     *
     * 频繁调用安全：内部只做 Set.has，O(1)。
     * 索引由 $derived 随 items 自动重建。
     *
     * 注意：这里保持“严格等于 path”的语义，不对 path 做 trim；
     * 只拒绝空 / 纯空白路径，避免把“未设置 agentDir”误判为命中。
     */
    isLinkedLoggedInAgentDir(path: string): boolean {
        if (path.trim() === '') return false;
        return this.linkedLoggedInAgentDirs.has(path);
    }

    /**
     * 通过 agentDir 向对应通道 Echo 一条 AI 回复。
     *
     * 使用场景：messageStore 在 run 结束、不再自动续写时，将最终 AI
     * 回复推回绑定通道。
     *
     * 调用前提：外部已通过 `isLinkedLoggedInAgentDir(agentDir)` 确认该
     * agentDir 有通道在线；本方法内部再次校验一次（防御性，避免直接
     * 调用时误发）。
     *
     * 匹配策略与 `isLinkedLoggedInAgentDir` 保持一致：
     *   `item.linked && item.loggedIn && item.agentDir === agentDir`
     * 找不到则**静默 return**（在线通道消失属正常业务状态，不视为异常）。
     *
     * 失败只记录日志，不抛 —— 通道回声属最佳努力，不应影响用户主流程。
     */
    async sendReplyByAgentDir(
        agentDir: string,
        text: string,
        files?: string[],
    ): Promise<void> {
        if (agentDir.trim() === '') return;

        const target = this.items.find(
            (item) =>
                item.linked &&
                item.loggedIn &&
                item.agentDir === agentDir,
        );
        if (!target) return;

        try {
            await sendChannelReply(target.type, text, files);
        } catch (err) {
            log.warn(
                `[channelsStore] sendReplyByAgentDir(${target.type}) 失败：${err instanceof Error ? err.message : String(err)
                }`,
            );
        }
    }

    toggleShowOnlyLinked(): void {
        this.showOnlyLinked = !this.showOnlyLinked;
    }

    clearAllFilters(): void {
        this.searchQuery = '';
        this.showOnlyLinked = false;
    }

    /**
     * 打开关联弹窗。
     *
     * **不再**预先把 `cancelLogin` 当「停止」用：
     *   - `cancelLogin` 是「取消当前这次关联」语义，会 `stop + reconcile`；
     *   - 若配置仍 eligible，`reconcile` 会立即把通道拉起来，
     *     导致后续 `qrLoginURL` 的 `getLoginQr` 因「当前会话运行中」被拒；
     *   - 现在前置 stop 由主进程 `qrLoginURL` 内部处理（裸 stop）。
     *
     * v13：同时清空该 type 的 `loginStateByType` —— 每次打开 dialog
     *      从干净状态开始，避免上一次的 scanned/expired 残留污染。
     */
    startLogin(type: ChannelType): void {
        this.loginType = type;
        if (this.loginStateByType[type] !== undefined) {
            const next = { ...this.loginStateByType };
            delete next[type];
            this.loginStateByType = next;
        }
    }

    /**
     * 关闭关联弹窗。
     *
     * v13：清空该 type 的 `loginStateByType` —— 下一次打开 dialog 时
     *      从干净状态开始。
     */
    closeLogin(): void {
        if (
            this.loginType !== null &&
            this.loginStateByType[this.loginType] !== undefined
        ) {
            const next = { ...this.loginStateByType };
            delete next[this.loginType];
            this.loginStateByType = next;
        }
        this.loginType = null;
    }

    /**
     * 读取某通道当前（最近一次）login 事件的 state（v13 新增）。
     *
     * UI 消费示例（扫码 dialog 内）：
     *   - `getLoginState('wechat') === 'scanned'` → 灰化二维码 + 提示
     *     "已扫码，请在手机确认"；
     *   - `=== 'expired'` → 提示"二维码已过期，请重新扫码"；
     *   - `=== 'authenticated'` → 关闭 dialog、刷新卡片；
     *   - `=== 'need-code'` → 展示 PIN 输入框（微信用到）。
     *
     * 返回 `null` 表示该 type 尚无 login 事件记录（刚从 startLogin 打开
     *   dialog / 或事件尚未到达）。
     */
    getLoginState(type: ChannelType): ChannelLoginEvent['state'] | null {
        return this.loginStateByType[type] ?? null;
    }

    async setAgentDir(type: ChannelType, value: string): Promise<void> {
        const current = configStore.channels.find((c) => c.type === type);
        if (!current?.linked) {
            toast.error('请先关联账号后再设置目标项目');
            return;
        }
        try {
            const trimmed = value.trim();
            await safeApi().channels.setAgentDir({
                type,
                path: trimmed ? trimmed : null,
            });
            // 主进程 setAgentDir 会 reconcile + 广播 status；
            // UI 由 runtimeByType 自动跟上，无需额外拉取。
        } catch (err) {
            toast.error(err instanceof Error ? err.message : '保存通道配置失败');
        }
    }

    async pickProject(type: ChannelType): Promise<void> {
        try {
            const dir = await openProjectDirectory();
            if (!dir) return;
            await this.setAgentDir(type, dir);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : '选择目标项目失败');
        }
    }

    /** 取消登录：调用主进程 cancelLogin，主进程会按配置 reconcile 收敛。 */
    async cancelLogin(type: ChannelType): Promise<void> {
        await rpcCancelLogin(type);
    }
}

const KEY = Symbol.for('unigen.renderer.channelsStore');

export const channelsStore: ChannelsStore =
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((globalThis as any)[KEY] ??= new ChannelsStore());