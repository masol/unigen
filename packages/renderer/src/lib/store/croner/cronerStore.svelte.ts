// packages/renderer/src/lib/store/croner/cronerStore.svelte.ts
//
// 定时任务设置页专用 Store。

import { PinyinFuseSearch } from '$lib/utils/fuse';
import type { CronerEntry, CronerEntryInput } from '@app/main/types';
import log from 'electron-log/renderer';
import { toast } from 'svelte-sonner';
import { createCronerEntry, listCronerEntries, pickProjectDirectory, removeCronerEntry, updateCronerEntry } from './cronerApi';
import { detectUnrunnableReason } from './cronerSchedule';

class CronerStore {
    /** 服务端 croner 条目的本地投影。 */
    items: CronerEntry[] = $state([]);

    /** 首次进入页面拉基线时为 true，用于展示 Skeleton 占位。 */
    loading = $state(false);

    /** 是否至少成功加载过一次（用于区分"首屏加载中" / "加载失败" / "真空态"）。 */
    loaded = $state(false);

    /**
     * 与 `refresh()` 的竞态仲裁（一）：每次本地 CRUD 成功后自增一次。
     * `refresh()` 在发起前记录此值，返回时若发现 version 已变化，则丢弃结果
     * —— 否则会覆盖掉期间已发生的 CRUD。
     */
    private mutationVersion = 0;

    /**
     * 与 `refresh()` 的竞态仲裁（二）：每次 refresh 发起时自增一次。
     *
     * 用于丢弃"重叠的 refresh"中较早发起的结果 —— 例如主进程 `croner:changed`
     * 事件触发 refresh 时，若上一次 refresh（首屏或用户「重试」）尚在飞行中，
     * 一旦它晚于本次返回就会覆盖掉本次校验后的最新结果。`refreshSeq` 保证
     * 只有最新发起的 refresh 才会写回 `items` 和关闭 `loading`。
     */
    private refreshSeq = 0;

    searchQuery = $state('');

    /**
     * 启用状态筛选：为 true 时只看 enabled=true 且已选目标项目的条目。
     * 与 `searchQuery` 正交 —— 用户可同时「已启用 + 搜索关键字」。
     */
    onlyEnabled = $state(false);

    /**
     * 条目是否处于「可运行的最低条件」：enabled=true 且已选择目标项目。
     *
     * 只用于 UI 展示 / 筛选的「已启用」语义；真正是否调度还取决于服务端的
     * 调度有效性（例如单次已过期、cron 永远不命中），那部分由主进程负责。
     */
    isActive(entry: CronerEntry): boolean {
        return entry.enabled && entry.agentDir.trim() !== '';
    }

    /**
     * 是否有任何筛选条件生效（搜索词非空 或 启用筛选打开）。
     *
     * 用于驱动：SearchBar 的「清除」按钮 / CronerEmptyState 显示条件 /
     * 统计行是否切到「找到 N 个」文案。
     */
    isFiltering = $derived(
        this.searchQuery.trim() !== '' || this.onlyEnabled,
    );

    /**
     * 拼音搜索索引 —— 只覆盖 `name` 与 `message` 字段。
     *
     * 为什么不用 `id`：id 是 UUID，用户既记不住也没法用来搜 —— 暴露它
     * 只会污染搜索权重。为什么不用 `schedule` / `agentDir`：
     * 用户明确要求对 name + message 搜；其余字段本就技术性很强，搜了也
     * 不会命中。
     *
     * 当 `onlyEnabled=true` 时索引同步收窄到有效启用条目 —— 否则 Fuse 的
     * 评分会被大量禁用条目稀释。
     */
    private pinyinSearch: PinyinFuseSearch = $derived(
        new PinyinFuseSearch(
            (this.onlyEnabled
                ? this.items.filter((i) => this.isActive(i))
                : this.items
            ).map((item) => ({
                id: item.id,
                text: `${item.name ?? ''} ${item.message}`,
            })),
            { threshold: 0.4, ignoreLocation: true },
        ),
    );

    filtered: CronerEntry[] = $derived.by(() => {
        const q = this.searchQuery.trim();
        const scoped = this.onlyEnabled
            ? this.items.filter((i) => this.isActive(i))
            : this.items;

        if (!q) return scoped;

        const byId = new Map(scoped.map((item) => [item.id, item] as const));
        return this.pinyinSearch
            .search(q)
            .map((id) => byId.get(id as string))
            .filter((item): item is CronerEntry => item !== undefined);
    });

    /** 已启用的条目数量（用于统计行 / header 上的 enabled filter 徽标）。 */
    enabledCount = $derived(this.items.filter((i) => this.isActive(i)).length);

    /**
     * 拉取服务端条目列表。
     *
     * 幂等：多次调用只是重复拉一次。
     * 失败不抛 —— 记日志 + 保留当前 items（首次失败时为 []），
     * 由页面根据 `loaded` 状态决定提示。
     *
     * 竞态仲裁：
     *   - `mutationVersion`：中间发生了本地 CRUD → 丢弃（防覆盖 CRUD）。
     *   - `refreshSeq`      ：中间发起了较新的 refresh → 丢弃（防覆盖新结果）。
     */
    async refresh(): Promise<void> {
        this.loading = true;
        const version = this.mutationVersion;
        const seq = ++this.refreshSeq;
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
            if (seq !== this.refreshSeq) {
                // 中间又发起了更新的 refresh，本次结果已非最新。
                log.debug(
                    '[cronerStore] refresh 结果已过期（更新的 refresh 已发起），丢弃',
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
            // 只有当自己是"最新的那次 refresh"时才关 loading —— 否则一个
            // 已经过期（被丢弃结果）的旧 refresh 会把正在进行的 refresh
            // 的 loading 遮掉。
            if (seq === this.refreshSeq) {
                this.loading = false;
            }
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
     *   - 空值表示清除（agentDir = ''），同时如果当前处于 enabled 状态，
     *     必须同步置为 false，避免留下「已启用但无目录」的脏状态；
     *   - 服务端返回 `null` 表示条目已消失（可能被其它窗口删掉）——
     *     给出 toast.warning，避免静默无反馈。
     */
    async setAgentDir(id: string, value: string): Promise<void> {
        const entry = this.items.find((i) => i.id === id);
        if (!entry) {
            toast.warning('定时任务已不存在（可能被其他窗口删除）');
            return;
        }

        const nextDir = value.trim();
        const next: CronerEntry = {
            ...entry,
            agentDir: nextDir,
            // 清空目标项目时，已启用状态必须停止。
            enabled: nextDir === '' ? false : entry.enabled,
        };

        try {
            const result = await this.update(next);
            if (!result) {
                toast.warning('定时任务已不存在（可能被其他窗口删除）');
            }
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
     *
     * 「启用」动作有两道闸，都必须给视觉反馈（不能静默不生效）：
     *   1) 启用前必须已有目标项目 —— 没目录的启用没有意义；
     *   2) 还要能真正跑起来（不是已过期的 once / 已过期的 stopAt /
     *      参数不合法的 cron）—— 客户端先用 `detectUnrunnableReason` 预判，
     *      若预判会因不可运行而被服务端 `normalizeEnabled()` 降级，就直接
     *      toast.warning 并 return（省一次 RPC，也让用户立刻看到原因）；
     *   3) 兜底：客户端判不出来的场景（例如 cron 语法合法但永远命中不了），
     *      服务端会把 `enabled` 降级为 false 返回 —— 这里检查回执，给出
     *      toast.warning，避免"点了没反应"。
     */
    async toggleEnabled(id: string): Promise<void> {
        const entry = this.items.find((i) => i.id === id);
        if (!entry) {
            toast.warning('定时任务已不存在（可能被其他窗口删除）');
            return;
        }

        const nextEnabled = !entry.enabled;
        if (nextEnabled) {
            if (entry.agentDir.trim() === '') {
                toast.warning('请先选择目标项目');
                return;
            }

            const reason = detectUnrunnableReason(
                entry.schedule,
                entry.startAt,
                entry.stopAt,
            );
            if (reason) {
                toast.warning(`无法启用：${reason}`);
                return;
            }
        }

        try {
            const result = await this.update({ ...entry, enabled: nextEnabled });
            if (!result) {
                toast.warning('定时任务已不存在（可能被其他窗口删除）');
                return;
            }
            // 客户端预判已通过、但服务端仍降级为 enabled=false ——
            // 说明存在纯前端判不出的不可运行场景（特殊 cron pattern 等）。
            // 给用户明确反馈，而不是静默让它保持暂停。
            if (nextEnabled && !result.enabled) {
                toast.warning('当前调度在未来不会触发，无法启用');
            }
        } catch (err) {
            toast.error(
                err instanceof Error ? err.message : '切换启用状态失败',
            );
        }
    }

    /**
     * 清「搜索词」—— SearchBar 的清除按钮用它，**不**动 `onlyEnabled`。
     *
     * 与 `clearFilters` 拆开：搜索和启用筛选是两条独立通道，各自有独立清除
     * 控件（SearchBar 内的「清除」 / Header chip 的 X）。
     */
    clearSearch(): void {
        this.searchQuery = '';
    }

    /** 清「全部筛选条件」（搜索 + 启用筛选）。空态的「清除筛选」用它。 */
    clearFilters(): void {
        this.searchQuery = '';
        this.onlyEnabled = false;
    }
}

const KEY = Symbol.for('unigen.renderer.cronerStore');

export const cronerStore: CronerStore =
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((globalThis as any)[KEY] ??= new CronerStore());