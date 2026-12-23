// packages/renderer/src/lib/store/croner/cronerStore.svelte.ts
//
// 定时任务设置页专用 Store。

import { PinyinFuseSearch } from '$lib/utils/fuse';
import type { CronerEntry, CronerEntryInput } from '@app/main/types';
import log from 'electron-log/renderer';
import { toast } from 'svelte-sonner';
import {
    createCronerEntry,
    listCronerEntries,
    pickProjectDirectory,
    removeCronerEntry,
    updateCronerEntry,
} from './cronerApi';

class CronerStore {
    /** 服务端 croner 条目的本地投影。 */
    items: CronerEntry[] = $state([]);

    /** 首次进入页面拉基线时为 true，用于展示 Skeleton 占位。 */
    loading = $state(false);

    /** 是否至少成功加载过一次（用于区分"首屏加载中" / "加载失败" / "真空态"）。 */
    loaded = $state(false);

    /**
     * 与 `refresh()` 的竞态仲裁：每次本地 CRUD 成功后自增一次。
     * `refresh()` 在发起前记录此值，返回时若发现 version 已变化，则丢弃结果
     * —— 否则会覆盖掉期间已发生的 CRUD。
     */
    private mutationVersion = 0;

    searchQuery = $state('');

    isFiltering = $derived(this.searchQuery.trim() !== '');

    /**
     * 拼音搜索索引 —— 只覆盖 `name` 与 `message` 字段。
     *
     * 为什么不用 `id`：id 是 UUID，用户既记不住也没法用来搜 —— 暴露它
     * 只会污染搜索权重。为什么不用 `schedule` / `agentDir`：
     * 用户明确要求对 name + message 搜；其余字段本就技术性很强，搜了也
     * 不会命中。
     */
    private pinyinSearch: PinyinFuseSearch = $derived(
        new PinyinFuseSearch(
            this.items.map((item) => ({
                id: item.id,
                text: `${item.name ?? ''} ${item.message}`,
            })),
            { threshold: 0.4, ignoreLocation: true },
        ),
    );

    filtered: CronerEntry[] = $derived.by(() => {
        const q = this.searchQuery.trim();
        if (!q) return this.items;
        const byId = new Map(this.items.map((item) => [item.id, item] as const));
        return this.pinyinSearch
            .search(q)
            .map((id) => byId.get(id as string))
            .filter((item): item is CronerEntry => item !== undefined);
    });

    /** 已启用的条目数量（用于统计行）。 */
    enabledCount = $derived(this.items.filter((i) => i.enabled).length);

    /**
     * 拉取服务端条目列表。
     *
     * 幂等：多次调用只是重复拉一次。
     * 失败不抛 —— 记日志 + 保留当前 items（首次失败时为 []），
     * 由页面根据 `loaded` 状态决定提示。
     *
     * 竞态仲裁：见类字段 `mutationVersion`。
     */
    async refresh(): Promise<void> {
        this.loading = true;
        const version = this.mutationVersion;
        try {
            const entries = await listCronerEntries();
            if (this.mutationVersion !== version) {
                // 中间发生了本地 CRUD，本次 refresh 结果已过期。
                // 宁可让用户下次进入页面再对齐，也不要覆盖本地最新状态。
                log.debug(
                    '[cronerStore] refresh 结果已过期（中间有 CRUD），丢弃',
                );
                return;
            }
            this.items = entries;
            this.loaded = true;
        } catch (err) {
            log.warn(
                `[cronerStore] refresh() 失败：${err instanceof Error ? err.message : String(err)
                }`,
            );
        } finally {
            this.loading = false;
        }
    }

    /**
     * 新建条目。
     *
     * 成功后把服务端返回的完整条目（含 id）追加进 items；
     * 失败异常原样上抛，由调用方（对话框）转为表单错误提示。
     *
     * 去重：防止 refresh 在 create 落盘之后、response 到达之前拉到含新
     * 条目的数据 —— 那样这两者会产出同一 id 的重复项。
     */
    async create(input: CronerEntryInput): Promise<CronerEntry> {
        const entry = await createCronerEntry(input);
        this.mutationVersion++;
        this.items = [...this.items.filter((i) => i.id !== entry.id), entry];
        return entry;
    }

    /**
     * 整体替换条目。
     *
     * 服务端返回 null（条目不存在）时不动 items，返回 null。
     */
    async update(entry: CronerEntry): Promise<CronerEntry | null> {
        const result = await updateCronerEntry(entry);
        if (result) {
            this.mutationVersion++;
            this.items = this.items.map((i) =>
                i.id === result.id ? result : i,
            );
        }
        return result;
    }

    /**
     * 删除条目；成功后就地从 items 中移除。
     */
    async remove(id: string): Promise<boolean> {
        const ok = await removeCronerEntry(id);
        if (ok) {
            this.mutationVersion++;
            this.items = this.items.filter((i) => i.id !== id);
        }
        return ok;
    }

    /**
     * 更新单条条目的 agentDir（卡片上的内联项目选择器用）。
     *
     * 行为：
     *   - 不校验 enabled / 运行状态 —— croner 没有 channels 的 linked 概念；
     *   - 空值表示清除（agentDir = ''）；
     *   - 失败 toast + 不改 items（update 内部抛错时，items 不会被改）。
     */
    async setAgentDir(id: string, value: string): Promise<void> {
        const entry = this.items.find((i) => i.id === id);
        if (!entry) return;
        const next: CronerEntry = { ...entry, agentDir: value.trim() };
        try {
            await this.update(next);
        } catch (err) {
            toast.error(
                err instanceof Error ? err.message : '保存目标项目失败',
            );
        }
    }

    /**
     * 内联"选择项目…"：打开系统目录选择对话框，成功后回填 agentDir。
     */
    async pickProject(id: string): Promise<void> {
        try {
            const dir = await pickProjectDirectory();
            if (!dir) return;
            await this.setAgentDir(id, dir);
        } catch (err) {
            toast.error(
                err instanceof Error ? err.message : '选择目标项目失败',
            );
        }
    }

    /**
     * 行内切换 enabled：直接调用 update 整体替换；
     * 服务端会按 `enabled` 的变化重建 / 移除对应调度。
     */
    async toggleEnabled(id: string): Promise<void> {
        const entry = this.items.find((i) => i.id === id);
        if (!entry) return;
        try {
            await this.update({ ...entry, enabled: !entry.enabled });
        } catch (err) {
            toast.error(
                err instanceof Error ? err.message : '切换启用状态失败',
            );
        }
    }

    clearFilters(): void {
        this.searchQuery = '';
    }
}

const KEY = Symbol.for('unigen.renderer.cronerStore');

export const cronerStore: CronerStore =
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((globalThis as any)[KEY] ??= new CronerStore());