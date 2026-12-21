// packages/renderer/src/route/page/settings/channels/channelsStore.svelte.ts
//
// 通道设置页专用 Store（v7）。
//
// 字段改名：`authenticated` → `linked`。
// 语义：见 main/types/shared/channels.ts 文件头。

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

export interface ChannelItem extends ChannelCatalogEntry {
    /** 是否已关联账号（= configStore.channels[i].linked）。持久化事实。 */
    linked: boolean;
    /** 是否在当前会话中（本地展示用，来自 channel:status 广播，缺省 false）。 */
    loggedIn: boolean;
    /** 用户选定的项目目录；空字符串表示未设置。 */
    agentDir: string;
}

class ChannelsStore {
    readonly catalog = CHANNEL_CATALOG;

    /** 主进程广播过来的 runtime 快照表（type → status），用于见到 loggedIn。 */
    private runtimeByType: Record<string, { loggedIn: boolean }> = $state({});

    items: ChannelItem[] = $derived(
        this.catalog.map((entry) => {
            const found = configStore.channels.find((c) => c.type === entry.type);
            return {
                ...entry,
                linked: found?.linked ?? false,
                loggedIn: this.runtimeByType[entry.type]?.loggedIn ?? false,
                agentDir: found?.agentDir ?? '',
            };
        }),
    );

    searchQuery = $state('');
    showOnlyLinked = $state(false);   // 语义不变（"已关联"），只是 field 换名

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
}

const KEY = Symbol.for('unigen.renderer.channelsStore');

export const channelsStore: ChannelsStore =
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((globalThis as any)[KEY] ??= new ChannelsStore());