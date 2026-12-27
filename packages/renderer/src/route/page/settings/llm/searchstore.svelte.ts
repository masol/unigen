/**
 * 私有搜索/筛选 Store —— 仅供当前目录下的模型配置组件族共享。
 * 使用 Svelte 5 Runes class 模式。
 */
import {
    FUNCTION_CAPABILITIES,
    type ModelAbility
} from "$lib/utils/model/types";

export class SearchStore {
    searchQuery = $state("");
    /** 当前选中的功能 Tab（null 表示"全部"）；与 abilities 多选互不影响 */
    activeFunctionTab = $state<ModelAbility | null>(null);
    activeAbilityFilters = $state<string[]>([]);

    /**
     * 说明：防御性写法 `?? ""` / `?.length ?? 0` 是为了避免病态输入（例如
     * 旧的、字段缺失的实例）让 derived 求值直接抛错。它们不会破坏响应式，
     * 因为 `this.searchQuery` / `this.activeAbilityFilters` 本身仍是被读取的
     * `$state` 字段。
     */
    isFiltering = $derived(
        (this.searchQuery ?? "").trim() !== "" ||
        this.activeFunctionTab !== null ||
        (this.activeAbilityFilters?.length ?? 0) > 0,
    );

    /**
     * 当前 function 下允许出现的能力 chips。
     * · 未选中 function 时返回空数组（搜索界面据此隐藏能力筛选区）
     * · 选中 function 时仅返回该 function 拥有的 tag（不含 function/version 自身）
     */
    currentFunctionCapabilities = $derived(
        (this.activeFunctionTab &&
            FUNCTION_CAPABILITIES[this.activeFunctionTab]) ||
        [],
    );

    /**
     * 切换功能 Tab：
     * · 再次点击同一项 → 回到"全部"并清空所有能力标签
     * · 切换到不同 function → 清空所有能力标签（强制对齐新 function 的能力集合）
     */
    toggleFunctionTab(ability: ModelAbility) {
        if (this.activeFunctionTab === ability) {
            this.activeFunctionTab = null;
            this.activeAbilityFilters = [];
            return;
        }
        this.activeFunctionTab = ability;
        this.activeAbilityFilters = [];
    }

    toggleAbilityFilter(ability: string) {
        // 防御：仅允许勾选当前 function 拥有的能力
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const allowed = new Set<string>(this.currentFunctionCapabilities as string[]);
        if (this.activeFunctionTab && !allowed.has(ability)) return;
        const idx = this.activeAbilityFilters.indexOf(ability);
        if (idx >= 0) {
            this.activeAbilityFilters.splice(idx, 1);
        } else {
            this.activeAbilityFilters.push(ability);
        }
    }

    clearAllFilters() {
        this.searchQuery = "";
        this.activeFunctionTab = null;
        this.activeAbilityFilters = [];
    }
}

/**
 * Module-level 单例。
 *
 * 为什么不再使用 `((globalThis as any)[Symbol.for(...)] ??= new SearchStore())`：
 *  1. 在 Vite / ESM 环境下，`export const` 本身就是单例——每次 import 同一模块
 *     得到的就是同一个对象，不需要人工"注入 globalThis"。
 *  2. 该缓存会**保留上一份旧实例**：在 HMR 或跨构建缓存场景中，旧实例的字段
 *     可能已与当前代码期望不同（例如缺字段），随后读取 `searchQuery` 得到
 *     `undefined`，在 `.trim()` 处直接抛出
 *     `Cannot read properties of undefined (reading 'trim')`。
 *  3. 只有"跨 realm / 跨 bundle 必须共享同一实例"才需要该模式；本项目没有
 *     这种需求。
 */
export const searchStore = new SearchStore();