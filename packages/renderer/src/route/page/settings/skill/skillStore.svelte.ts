import { safeApi } from '$lib/utils/api';
import type { SkillSearchItem } from '@app/main/types';
import Logger from 'electron-log/renderer.js';

/**
 * 技能来源筛选维度。
 *
 * 命名与卡片徽章、筛选器文案严格共用同一套词汇（全部 / 内置 / 我的），
 * 用户不需要在两套语言之间做心智映射。
 */
export type SkillScope = 'all' | 'builtin' | 'user';

const PAGE_SIZE = 100;

/**
 * 搜索防抖延迟。
 *
 * 200ms 对齐 Algolia 对 type-ahead 的推荐值：低于 200ms 仍可能感到内容闪烁，
 * 高于 300ms 开始明显迟钝。Enter 与「立即搜索」路径会绕过防抖。
 */
const SEARCH_DEBOUNCE_MS = 200;

class SkillStore {
    /** 浏览态（query 为空）的全量分页数据。 */
    items = $state.raw<SkillSearchItem[]>([]);

    /**
     * 搜索态的服务端权威结果。
     * - null：尚未完成过搜索（此时展示列表回退到 items）；
     * - 数组：最近一次成功返回的结果。
     *
     * 搜索进行中绝不置空，保证「冻结当前内容、返回后一次性切换」。
     */
    searchResults = $state.raw<SkillSearchItem[] | null>(null);

    loading = $state(false);
    loadingMore = $state(false);
    searching = $state(false);
    error = $state('');
    hasMore = $state(false);
    searchHasMore = $state(false);
    installing = $state(false);
    removingIds = $state<string[]>([]);
    exportingIds = $state<string[]>([]);

    /** 正在单独刷新的技能 id 集合。允许多个不同技能并行刷新。 */
    reloadingIds = $state<string[]>([]);
    /** 是否正在刷新全部技能。刷新全部期间禁止单技能刷新。 */
    reloadingAll = $state(false);

    #query = $state('');
    #scope = $state<SkillScope>('all');
    #requestSeq = 0;
    #searchSeq = 0;
    #searchTimer: ReturnType<typeof setTimeout> | null = null;

    /**
     * 通过 getter/setter 触发搜索。
     *
     * 不用 $effect.root 的原因：skillStore 是模块顶层单例，构造时没有稳定的
     * 组件 owner，$effect 在部分运行时会静默失效。setter 方案不依赖 effect
     * 生命周期，每次 bind:query 赋值都会走 #scheduleSearch。
     */
    get query(): string {
        return this.#query;
    }
    set query(next: string) {
        if (this.#query === next) return;
        this.#query = next;
        this.#scheduleSearch(next);
    }

    /**
     * 来源筛选。
     *
     * 传入 undefined 时回落为 'all'：单选 ToggleGroup 允许用户再次点击已选项
     * 取消选中，若不兜底会出现「三个都没选中、列表却全是内置技能」的歧义态。
     */
    get scope(): SkillScope {
        return this.#scope;
    }
    set scope(next: SkillScope | undefined) {
        const value: SkillScope =
            next === 'builtin' || next === 'user' ? next : 'all';
        if (this.#scope === value) return;
        this.#scope = value;
    }

    /** 是否处于「搜索或筛选」态：决定 UI 是否展示匹配计数与清除入口。 */
    get filtering(): boolean {
        return this.#query.trim().length > 0 || this.#scope !== 'all';
    }

    /**
     * 当前应展示的列表。
     *
     * 关键：搜索进行中返回「上一份权威结果」，而不是本地即时过滤。
     * 这样输入时列表完全冻结，只在服务端返回后整体切换，配合父级遮罩与
     * autoAnimate 补间，彻底消除中途闪烁。
     *
     * 来源筛选是纯客户端过滤（服务端契约暂不支持 scope 参数）。这与分页
     * 语义存在张力：已加载集合之外的数据需要继续翻页才能被筛出来，
     * 因此 SkillGrid 在「筛选结果为空但 canLoadMore」时必须保留分页哨兵，
     * 否则会卡死在「该分类暂无技能」的假空态。
     */
    filteredItems = $derived.by(() => {
        const base = this.#query.trim()
            ? (this.searchResults ?? this.items)
            : this.items;

        if (this.#scope === 'all') return base;

        const wantUser = this.#scope === 'user';
        return base.filter((item) => item.userSkill === wantUser);
    });

    /** 当前模式（搜索态 / 浏览态）是否还有更多可加载。 */
    get canLoadMore(): boolean {
        return this.#query.trim() ? this.searchHasMore : this.hasMore;
    }

    async load(): Promise<void> {
        const seq = ++this.#requestSeq;

        this.loading = true;
        this.error = '';

        try {
            const result = await safeApi().agent.searchSkills({
                query: '',
                limit: PAGE_SIZE,
                offset: 0,
            });

            if (seq !== this.#requestSeq) return;
            if (result === null) return;

            this.items = result.items;
            this.hasMore = result.hasMore;
        } catch (err) {
            if (seq !== this.#requestSeq) return;
            this.error = err instanceof Error ? err.message : '技能列表加载失败';
        } finally {
            if (seq === this.#requestSeq) {
                this.loading = false;
            }
        }
    }

    /**
     * 追加下一页。
     *
     * 浏览态游标基于 items.length，搜索态游标基于 searchResults.length；
     * 通过对应的 seq 校验丢弃过期响应（期间用户改了 query）。
     */
    async loadMore(): Promise<void> {
        if (this.loading || this.loadingMore || this.searching) return;

        const q = this.#query.trim();
        if (!this.canLoadMore) return;

        const seq = q ? this.#searchSeq : this.#requestSeq;
        const offset = q ? (this.searchResults?.length ?? 0) : this.items.length;

        this.loadingMore = true;
        this.error = '';

        try {
            const result = await safeApi().agent.searchSkills({
                query: q,
                limit: PAGE_SIZE,
                offset,
            });

            const stale = q ? seq !== this.#searchSeq : seq !== this.#requestSeq;
            if (stale) return;
            if (result === null) return;

            if (q) {
                this.searchResults = [
                    ...(this.searchResults ?? []),
                    ...result.items,
                ];
                this.searchHasMore = result.hasMore;
            } else {
                this.items = [...this.items, ...result.items];
                this.hasMore = result.hasMore;
            }
        } catch (err) {
            const current = q
                ? seq === this.#searchSeq
                : seq === this.#requestSeq;
            if (current) {
                this.error = err instanceof Error ? err.message : '加载更多失败';
            }
        } finally {
            // 同一时刻只允许一个 loadMore，无条件复位即可。
            this.loadingMore = false;
        }
    }

    /**
     * 立即触发搜索，绕过防抖。
     *
     * 用于 Enter 键：用户显式提交时不应再等 200ms。
     * 同时取消尚未触发的防抖计时器，避免稍后重复请求。
     */
    searchNow(): void {
        const q = this.#query.trim();

        if (this.#searchTimer) {
            clearTimeout(this.#searchTimer);
            this.#searchTimer = null;
        }

        if (!q) {
            this.searchResults = null;
            this.searchHasMore = false;
            this.searching = false;
            return;
        }

        const seq = ++this.#searchSeq;
        this.searching = true;
        void this.#runSearch(q, seq);
    }

    /** 一次性恢复到「全部来源 + 空查询」的默认视图。 */
    resetFilters(): void {
        // query 走 setter，会自动取消防抖并清空 searchResults。
        this.query = '';
        this.scope = 'all';
    }

    /**
     * 安装技能。
     *
     * 来源选择与解压安装都由主进程完成（打开本地 zip 选择框）；
     * 安装成功后由客户端主动刷新列表。
     *
     * safeApi 不抛错，失败时返回 null；此处按失败静默处理，不额外抛错。
     *
     * @returns 是否真正完成安装；用户取消或失败时返回 false。
     */
    async install(): Promise<boolean> {
        if (this.installing) return false;

        this.installing = true;
        try {
            const result = await safeApi().agent.installSkill();
            if (result === null) return false;
            if (result.canceled) return false;

            await this.load();

            // query 未变时 setter 不会重跑，需要手动补一次搜索，
            // 否则刚安装的技能在搜索态下不可见。
            const q = this.#query.trim();
            if (q) {
                const seq = ++this.#searchSeq;
                await this.#runSearch(q, seq);
            }

            return true;
        } finally {
            this.installing = false;
        }
    }

    async remove(id: string): Promise<boolean> {
        if (this.removingIds.includes(id)) {
            return false;
        }

        this.removingIds = [...this.removingIds, id];
        try {
            const result = await safeApi().agent.deleteSkill({ id });
            if (result === null) return false;

            Logger.debug('delete skill result=', result);
            if (result) {
                this.items = this.items.filter((item) => item.id !== id);
                if (this.searchResults) {
                    this.searchResults = this.searchResults.filter(
                        (item) => item.id !== id,
                    );
                }
                return true;
            }
            return false;
        } finally {
            this.removingIds = this.removingIds.filter((item) => item !== id);
        }
    }

    async exportSkill(id: string): Promise<boolean> {
        if (this.exportingIds.includes(id)) {
            return false;
        }

        this.exportingIds = [...this.exportingIds, id];
        try {
            const result = await safeApi().agent.exportSkill({ id });
            if (result === null) return false;
            if (result.canceled) return false;

            return true;
        } finally {
            this.exportingIds = this.exportingIds.filter(
                (item) => item !== id,
            );
        }
    }

    /**
     * 重新加载单个技能。
     *
     * 约束：
     * - 刷新全部进行中时，禁止单技能刷新；
     * - 同一技能已在刷新中时，不重复触发；
     * - 不同技能之间允许并行刷新。
     */
    async reloadSkill(id: string, path: string): Promise<boolean> {
        if (this.reloadingAll) return false;
        if (!path.trim()) return false;
        if (this.reloadingIds.includes(id)) return false;

        this.reloadingIds = [...this.reloadingIds, id];
        try {
            const result = await safeApi().agent.reloadSkill(path);
            if (result === null) return false;
            return result === true;
        } finally {
            this.reloadingIds = this.reloadingIds.filter((item) => item !== id);
        }
    }

    /**
     * 重新加载全部技能。
     *
     * 只要任意单技能正在刷新，就拒绝刷新全部，避免主进程侧刷新语义交叉。
     */
    async reloadAllSkills(): Promise<boolean> {
        if (this.reloadingAll || this.reloadingIds.length > 0) return false;

        this.reloadingAll = true;
        try {
            const result = await safeApi().agent.reloadAllSkills();
            if (result === null) return false;
            return result === true;
        } finally {
            this.reloadingAll = false;
        }
    }

    isRemoving(id: string): boolean {
        return this.removingIds.includes(id);
    }

    isExporting(id: string): boolean {
        return this.exportingIds.includes(id);
    }

    isReloading(id: string): boolean {
        return this.reloadingIds.includes(id);
    }

    async openDirectory(): Promise<boolean> {
        const result = await safeApi().system.showItemInFolder({
            path: '::global-skill',
        });

        return result !== null;
    }

    #scheduleSearch(next: string): void {
        const q = next.trim();

        if (this.#searchTimer) {
            clearTimeout(this.#searchTimer);
            this.#searchTimer = null;
        }

        if (!q) {
            this.searchResults = null;
            this.searchHasMore = false;
            this.searching = false;
            return;
        }

        this.searching = true;
        const seq = ++this.#searchSeq;
        this.#searchTimer = setTimeout(() => {
            this.#searchTimer = null;
            void this.#runSearch(q, seq);
        }, SEARCH_DEBOUNCE_MS);
    }

    async #runSearch(query: string, seq: number): Promise<void> {
        try {
            const result = await safeApi().agent.searchSkills({
                query,
                limit: PAGE_SIZE,
                offset: 0,
            });

            if (seq !== this.#searchSeq) return;
            if (result === null) return;

            this.searchResults = result.items;
            this.searchHasMore = result.hasMore;
            this.error = '';
        } catch (err) {
            if (seq !== this.#searchSeq) return;

            // 失败时保留上一份结果（冻结内容），仅在顶部提示错误，
            // 避免列表被清空成「没有匹配的技能」造成误导。
            this.error = err instanceof Error ? err.message : '技能检索失败';
        } finally {
            if (seq === this.#searchSeq) {
                this.searching = false;
            }
        }
    }
}

const KEY = Symbol.for('unigen.renderer.skillStore');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const skillStore: SkillStore = ((globalThis as any)[KEY] ??= new SkillStore());