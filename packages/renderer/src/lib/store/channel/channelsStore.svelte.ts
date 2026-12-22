// packages/renderer/src/route/page/settings/channels/channelsStore.svelte.ts
//
// 通道设置页专用 Store（v10）。
//
// 字段：`linked`（持久）/ `loggedIn`（runtime）/ `agentDir`（持久）。
// 语义：见 main/types/shared/channels.ts 文件头。
//
// ── 真相源定位（v10） ───────────────────────────────────────────────
//
// 本 store 是**通道运行状态**的唯一真相源：
//   - 状态条 `ChannelRunningIndicator` 只读 `runningItems` 派生,不持有
//     任何状态,也不在 `onMount` 里触发数据拉取；
//   - 设置页 `ChannelCard` / `ChannelsSearchBar` 也只读 `items` /
//     `filtered` / `linkedCount` 等派生；
//   - `hydrate()` 由**构造函数自动触发一次**,之后跟随
//     `channel:status` 事件做增量修补。任何组件都**不应该**主动调
//     `hydrate()` —— 该方法保留 public 仅为了测试 / 手动刷新等边缘场景。
//
// 之所以要把 hydrate 放在构造函数里,是因为:
//   - "谁先挂载"是不确定的(状态条可能比设置页更早,反之亦然),
//     如果为某个组件触发,数据正确性就会依赖那个组件的出现；
//   - 事件订阅在 `constructor` 里同步建立(`#attach`),之后异步拉基线,
//     不存在"先拉到基线、之后事件覆盖"的窗口丢事件。
//
// ── v9 变更 ─────────────────────────────────────────────────────────
//
//   - `startLogin` **删除**原先的 `if (loggedIn) await cancelLogin(...)` 前置 stop：
//     该调用会 `stop + reconcile`，若配置 eligible 会立刻被拉起来，
//     导致后续 `qrLoginURL` 的 `getLoginQr` 因「当前会话运行中」被拒。
//     现在前置 stop 由主进程 `qrLoginURL` 内部处理（裸 stop，不 reconcile）。
//
// ── v10 变更（本文件） ──────────────────────────────────────────────
//
//   - 构造函数中自动 `hydrate()`，作为"事件丢失兜底"；
//   - `channel:status` 订阅幂等(`#attached` 保护)；
//   - hydrate 的竞态仲裁改为"事件优先"：**已存在于 `runtimeByType` 的
//     通道,不被 hydrate 结果覆盖**。事件语义是"我变了",hydrate 是
//     "某一刻快照",两者混合时事件必然反映更新的状态；
//   - 新增 `runningItems` 派生,定死"运行中"的判定依据（`status ∈
//     {running, starting}`），供状态条消费。

import { configStore } from '$lib/store/config.svelte';
import { safeApi } from '$lib/utils/api';
import evtbus from '$lib/utils/evtbus';
import { PinyinFuseSearch } from '$lib/utils/fuse';
import type {
    ChannelRuntimeInfo,
    ChannelType,
} from '@app/main/types';
import log from 'electron-log/renderer';
import { toast } from 'svelte-sonner';
import { openProjectDirectory, cancelLogin as rpcCancelLogin } from './channelsApi';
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
}

class ChannelsStore {
    readonly catalog = CHANNEL_CATALOG;

    /** 主进程广播过来的 runtime 快照表（type → status），用于见到 loggedIn。 */
    private runtimeByType: Record<string, ChannelRuntimeInfo> = $state({});

    /** 事件订阅幂等保护；全局单例只挂一次。 */
    #attached = false;

    items: ChannelItem[] = $derived(
        this.catalog.map((entry) => {
            const found = configStore.channels.find((c) => c.type === entry.type);
            const rt = this.runtimeByType[entry.type];
            return {
                ...entry,
                linked: found?.linked ?? false,
                loggedIn: rt?.loggedIn ?? false,
                agentDir: found?.agentDir ?? '',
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

    constructor() {
        // 顺序敏感：先挂事件订阅（同步），再异步拉基线。
        // 若反过来,hydrate 期间到达的 channel:status 就会丢。
        this.#attach();
        // fire-and-forget:内部 catch,失败仅日志,不阻塞构造。
        void this.hydrate();
    }

    /**
     * 挂载事件订阅（幂等）。`hydrate()` 内部也会调用它作为双保险，
     * 但正常路径下 `constructor` 已先完成一次。
     */
    #attach(): void {
        if (this.#attached) return;
        this.#attached = true;

        evtbus.on('channel:status', (info) => {
            this.runtimeByType = {
                ...this.runtimeByType,
                [info.type]: info,
            };
        });
    }

    /**
     * 主动同步当前运行态快照（填补 store 初始化之前丢失的事件）。
     *
     * 由 `constructor` 自动调用；保留 public 仅为测试 / 手动刷新场景。
     *
     * ── 竞态仲裁 ─────────────────────────────────────────────────────
     * 事件 vs hydrate 的语义差异：
     *   - `channel:status`：主进程"状态已变更"的**主动推送**；
     *   - `getRunningSnapshot`：某一时刻的**快照**。
     * 若两者混合,必然事件反映更新后的状态（因为事件是在状态变更**之后**
     * 才发出的）。故本方法严格遵守「事件优先」：
     *
     *   - `runtimeByType[type]` **已存在**（= 曾收到过该通道的 status 事件）
     *     → 不覆盖,保留事件值；
     *   - `runtimeByType[type]` **不存在** → 用快照填充(基线)。
     *
     * 唯一例外:hydrate 返回的快照中 `status` 与其一致但字段(如
     * `startedAt`)有细微差异 —— 我们**不覆盖**,因为事件是后来者。
     * 这避免了"旧快照回写覆盖新事件"的经典 bug。
     *
     * 幂等：多次调用对同一通道只会在首次缺失时填充,无副作用。
     */
    async hydrate(): Promise<void> {
        this.#attach();

        try {
            const snap = await safeApi().channels.getRunningSnapshot();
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
                `[channelsStore] hydrate() 拉取运行态快照失败：${err instanceof Error ? err.message : String(err)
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
     */
    startLogin(type: ChannelType): void {
        this.loginType = type;
    }

    closeLogin(): void {
        this.loginType = null;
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