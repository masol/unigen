// packages/renderer/src/route/page/settings/channels/channelsStore.svelte.ts
//
// 通道设置页专用 Store。
//
// 数据模型：
//   - 「目录」写死在 `channelCatalog.ts`；
//   - 「用户配置」以 `configStore.channels` 为唯一真源；
//   - 页面读取为**两者合并**后的派生视图（`items`）。
//
// 写操作：
//   - 一律走 `channelsApi`（即 safeApi 层）；
//   - 成功后主进程广播 `cfg:set` → `configStore.channels` 自动更新 →
//     `items` → `filtered` → 模板——UI 因此自动「准确反映当前设置」。
//
// 搜索 / 过滤：
//   - 使用 `PinyinFuseSearch`（Fuse + pinyin-pro），支持中文 / 拼音 / 首字母；
//   - 唯一显式过滤维度是「仅显示已启用」。
//
// 不变量：
//   - `agentDir` 未设置时通道不可启用（启用前必须先设置目录）；
//   - 清除 `agentDir` 时自动 `enabled = false`，避免悬挂态。

import { configStore } from '$lib/store/config.svelte';
import { safeApi } from '$lib/utils/api';
import { PinyinFuseSearch } from '$lib/utils/fuse';
import type { ChannelConfig, ChannelType } from '@app/main/types';
import { toast } from 'svelte-sonner';
import { openProjectDirectory, saveChannelConfig } from './channelsApi';
import {
    CHANNEL_CATALOG,
    type ChannelCatalogEntry,
} from './channelsCatalog';

/** 页面消费的合成实体：目录元信息 + 当前用户配置。 */
export interface ChannelItem extends ChannelCatalogEntry {
    /** 用户是否启用该通道（准确反映 `configStore.channels`）。 */
    enabled: boolean;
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
                enabled: found?.enabled ?? false,
                agentDir: found?.agentDir ?? '',
            };
        }),
    );

    // ── 搜索 / 过滤状态 ─────────────────────────────────────
    searchQuery = $state('');

    showOnlyEnabled = $state(false);

    isFiltering = $derived(
        this.searchQuery.trim() !== '' || this.showOnlyEnabled,
    );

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
     * 搜索优先使用拼音 Fuse（已按相关度排序），再叠加「仅显示已启用」。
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
        if (this.showOnlyEnabled) {
            out = out.filter((item) => item.enabled);
        }
        return out;
    });

    // ── 派生统计 ────────────────────────────────────────────
    enabledCount = $derived(
        this.items.filter((item) => item.enabled).length,
    );

    /**
     * 当前过滤结果中的已启用数量。
     *
     * 语义：与 `filtered` 一一对应，用于搜索下方「找到 N 个 · K 个已启用」
     * 的提示——避免无过滤时用 `enabledCount`（全局）、过滤时也用全局数，
     * 导致「找到 1 个 · 2 个已启用」的语义矛盾。
     */
    filteredEnabledCount = $derived(
        this.filtered.filter((item) => item.enabled).length,
    );

    /**
     * 除指定通道外、其它通道已占用的 agentDir（用于目录选择器去重）。
     * 注意：即使对方通道处于禁用态，其已配置的目录仍视为占用。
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
    toggleShowOnlyEnabled(): void {
        this.showOnlyEnabled = !this.showOnlyEnabled;
    }

    clearAllFilters(): void {
        this.searchQuery = '';
        this.showOnlyEnabled = false;
    }

    // ── 写操作 ──────────────────────────────────────────────
    //
    // 每次写入都基于「当前 configStore.channels 快照」重新组装完整
    // ChannelConfig，避免局部覆盖（enabled / agentDir 互不影响）。

    /**
     * 组装一条完整的 `ChannelConfig`。
     *
     * 空值处理：
     *   - `agentDir` trimmed 为空 → 省略该字段；
     *   - `enabled` 未提供时，沿用当前配置（避免覆盖）；缺省 false。
     */
    private buildConfig(
        type: ChannelType,
        patch: Partial<Pick<ChannelConfig, 'enabled' | 'agentDir'>>,
    ): ChannelConfig {
        const current = configStore.channels.find((c) => c.type === type);

        const enabled = patch.enabled ?? current?.enabled ?? false;

        // 用 `in` 检查区分「显式传 undefined」与「未传」：
        //   - 未传：沿用当前值；
        //   - 传 undefined / 空串：视为「清除自定义目录」。
        const raw = 'agentDir' in patch ? patch.agentDir : current?.agentDir;
        const trimmed = raw?.trim() ?? '';
        const agentDir = trimmed.length > 0 ? trimmed : undefined;

        const next: ChannelConfig = { type, enabled };
        if (agentDir) next.agentDir = agentDir;
        return next;
    }

    /** 切换某条通道的启用状态。 */
    async setEnabled(type: ChannelType, enabled: boolean): Promise<void> {
        // 不变量：启用前必须已设置 agentDir。
        // （目录未设置时 UI 不显示开关，这里再防御一次，防止程序化调用绕过。）
        if (enabled) {
            const current = configStore.channels.find((c) => c.type === type);
            if ((current?.agentDir ?? '').trim() === '') {
                toast.error('请先设置 Agent 目录后再启用');
                return;
            }
        }
        try {
            await saveChannelConfig(this.buildConfig(type, { enabled }));
        } catch (err) {
            toast.error(err instanceof Error ? err.message : '保存通道配置失败');
        }
    }

    /**
     * 设置/清除某条通道的 agent 目录。
     * 传入空串 → 清除目录，并同时禁用该通道。
     */
    async setAgentDir(type: ChannelType, value: string): Promise<void> {
        try {
            const trimmed = value.trim();

            const result = await safeApi().channels.setAgentDir({
                type,
                path: trimmed ? trimmed : null
            });
            if (result) {
                // 
            }
        } catch (err) {
            toast.error(err instanceof Error ? err.message : '保存通道配置失败');
        }
    }

    /**
     * 选择器最后一项「选择项目…」：
     * 调系统目录选择对话框（`channelsApi.openProjectDirectory`，占位），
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