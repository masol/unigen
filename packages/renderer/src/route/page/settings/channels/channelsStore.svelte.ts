// packages/renderer/src/route/page/settings/channels/channelsStore.svelte.ts
//
// 通道设置页专用 Store。
//
// 数据模型：
//   - 「目录」写死在 `channelCatalog.ts`；
//   - 「用户配置」以 `configStore.channels` 为唯一真源；
//   - 页面读取为**两者合并**后的派生视图（`items`）。
//
// 状态语义（与 v3 设计对齐）：
//   - **`authenticated`** 是「已关联账号」的标志，由登录/注销事件驱动写入，
//     不由 UI 直接写入；
//   - **`agentDir`**（= 目标项目）仅在 `authenticated === true` 时允许设置；
//   - 启用/禁用开关已移除：运行时由 `authenticated === true` 决定
//     （见 ChannelManager）。
//
// 写操作：
//   - 一律走 `channelsApi`（即 safeApi 层）；
//   - `startLogin` → 触发登录弹窗（UI 内自行调用 `qrLoginURL` + evtbus）；
//   - `setAgentDir` → 交由 `safeApi().channels.setAgentDir` 落盘；
//   - 成功后主进程广播 `cfg:set` → `configStore.channels` 自动更新 →
//     `items` → `filtered` → 模板——UI 因此自动「准确反映当前设置」。
//
// 搜索 / 过滤：
//   - 使用 `PinyinFuseSearch`（Fuse + pinyin-pro），支持中文 / 拼音 / 首字母；
//   - 唯一显式过滤维度是「仅显示已关联」。

import { configStore } from '$lib/store/config.svelte';
import { safeApi } from '$lib/utils/api';
import { PinyinFuseSearch } from '$lib/utils/fuse';
import type { ChannelType } from '@app/main/types';
import { toast } from 'svelte-sonner';
import { openProjectDirectory } from './channelsApi';
import {
    CHANNEL_CATALOG,
    type ChannelCatalogEntry,
} from './channelsCatalog';

/** 页面消费的合成实体：目录元信息 + 当前用户配置。 */
export interface ChannelItem extends ChannelCatalogEntry {
    /** 是否已关联账号（准确反映 `configStore.channels[i].authenticated`）。 */
    authenticated: boolean;
    /**
     * 用户选定的 agent 目录（即「与通路通信的项目」）；
     * 空字符串表示「未设置」。
     *
     * 这里以 `''` 而非 `undefined` 表示「未设置」——原因：
     * 1) 选择器/展示需要确定的 string；
     * 2) 与 `ChannelConfig.agentDir?: string` 语义解耦：
     *    `''` → 不落该字段；`string` → 落该字段。
     */
    agentDir: string;
}

class ChannelsStore {
    // ── 目录（只读） ────────────────────────────────────────
    readonly catalog = CHANNEL_CATALOG;

    // ── 合并视图（目录 × 用户配置） ─────────────────────────
    items: ChannelItem[] = $derived(
        this.catalog.map((entry) => {
            const found = configStore.channels.find((c) => c.type === entry.type);
            return {
                ...entry,
                authenticated: found?.authenticated ?? false,
                agentDir: found?.agentDir ?? '',
            };
        }),
    );

    // ── 搜索 / 过滤状态 ─────────────────────────────────────
    searchQuery = $state('');

    showOnlyAuthenticated = $state(false);

    isFiltering = $derived(
        this.searchQuery.trim() !== '' || this.showOnlyAuthenticated,
    );

    // ── 登录弹窗状态（页面顶层渲染 ChannelLoginDialog） ─────
    /**
     * 当前登录弹窗所对应的通道类型；`null` 表示不显示。
     *
     * 单例：同一时刻只允许一个登录弹窗存在（点击其它卡片前须先关闭当前弹窗）。
     * 弹窗本身在 `ChannelLoginDialog.svelte` 内自管二维码 / 状态机 / 取消，
     * Store 只负责「打开/关闭」这一最薄的控制信号。
     */
    loginType = $state<ChannelType | null>(null);

    /**
     * 拼音 / 模糊搜索索引（随 `items` 变化自动重建）。
     *
     * 把 name / description / type 拼成一个 text 交给 `PinyinFuseSearch`：
     * `pinyin-pro` 对英文原样保留，因此搜索「中文名、拼音、首字母、简介、
     * 类型标识」都能命中；默认权重下 text 权重最高。
     */
    private pinyinSearch: PinyinFuseSearch = $derived(
        new PinyinFuseSearch(
            this.items.map((item) => ({
                id: item.type,
                text: `${item.name} ${item.description} ${item.type}`,
            })),
            {
                // 0.4：比 Fuse 默认 0.6 更严格，减少中文长文本的误命中。
                threshold: 0.4,
                ignoreLocation: true,
            },
        ),
    );

    /**
     * 过滤后的列表。
     * 搜索优先使用拼音 Fuse（已按相关度排序），再叠加「仅显示已关联」。
     */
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
        if (this.showOnlyAuthenticated) {
            out = out.filter((item) => item.authenticated);
        }
        return out;
    });

    // ── 派生统计 ────────────────────────────────────────────
    authenticatedCount = $derived(
        this.items.filter((item) => item.authenticated).length,
    );

    /**
     * 除指定通道外、其它通道已占用的 agentDir（用于目录选择器去重）。
     * 注意：即使对方通道当前处于未关联态，其已配置的目录仍视为占用
     * （避免重连后被无声抢占）。
     */
    agentDirsInUse(excludeType: ChannelType): string[] {
        return this.items
            .filter(
                (item) =>
                    item.type !== excludeType && item.agentDir.trim() !== '',
            )
            .map((item) => item.agentDir.trim());
    }

    // ── 过滤操作 ────────────────────────────────────────────
    toggleShowOnlyAuthenticated(): void {
        this.showOnlyAuthenticated = !this.showOnlyAuthenticated;
    }

    clearAllFilters(): void {
        this.searchQuery = '';
        this.showOnlyAuthenticated = false;
    }

    // ── 写操作 ──────────────────────────────────────────────

    /**
     * 打开「关联账号 / 重新关联账号」登录弹窗。
     *
     * 是**纯 UI 状态**切换：不发起任何网络/持久化调用；
     * 登录流程（`qrLoginURL` + evtbus）完全由 `ChannelLoginDialog` 组件
     * 在 mount 时自行完成。
     */
    startLogin(type: ChannelType): void {
        this.loginType = type;
    }

    /** 关闭登录弹窗。由 `ChannelLoginDialog` 在成功/取消后调用。 */
    closeLogin(): void {
        this.loginType = null;
    }

    /**
     * 设置/清除某条通道的 agent 目录（= 目标项目）。
     *
     * 不变量：
     *   - 仅允许在 `authenticated === true` 时修改；
     *   - 传空串 → 清除目录（`path: null`），保留 `authenticated` 态；
     *   - 交由 `safeApi().channels.setAgentDir` 落盘；成功后由
     *     `cfg:set` 广播回传 `configStore.channels`，UI 自动同步。
     */
    async setAgentDir(type: ChannelType, value: string): Promise<void> {
        const current = configStore.channels.find((c) => c.type === type);
        if (!current?.authenticated) {
            toast.error('请先关联账号后再设置目标项目');
            return;
        }

        try {
            const trimmed = value.trim();
            await safeApi().channels.setAgentDir({
                type,
                path: trimmed ? trimmed : null,
            });
        } catch (err) {
            toast.error(err instanceof Error ? err.message : '保存通道配置失败');
        }
    }

    /**
     * 选择器最后一项「选择项目…」：
     * 调系统目录选择对话框（`channelsApi.openProjectDirectory`），
     * 返回有效路径后落盘。
     */
    async pickProject(type: ChannelType): Promise<void> {
        try {
            const dir = await openProjectDirectory();
            if (!dir) return;
            await this.setAgentDir(type, dir);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : '选择目标项目失败');
        }
    }
}

const KEY = Symbol.for('unigen.renderer.channelsStore');

export const channelsStore: ChannelsStore =
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((globalThis as any)[KEY] ??= new ChannelsStore());