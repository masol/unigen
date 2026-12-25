// packages/renderer/src/route/page/fallback/workbench/search/search-highlight.svelte.ts
//
// 基于 advanced-mark.js 的 Svelte action：
//   - 附着于「每条 message 的渲染容器」（ChatMessageList renderMessage 外 div）；
//   - 消费 searchStore 的 query/options，对 DOM 中已渲染的文本做高亮；
//   - 「数据层搜 + DOM 层亮」中的"DOM 层亮"角色（见 search.svelte.ts 顶部注释）；
//   - 内置 150ms debounce 且"首次立刻应用"：避免用户每敲一个字符把整块 DOM
//     unmark+mark（闪烁 + 卡顿）；但首次 mount（虚拟滚动将某条推入与视口）时
//     立即 mark，保证跳转后快速看到高亮。
//
// 目标容器约定（由渲染层设置）：
//   - data-search-content       消息正文 bubble 容器
//   - data-search-trace-detail  trace detail 容器（仅 includeTraces=true 时 mark）
//
// 与 advanced-mark 的选项映射（与 store 的搜索语义保持同一"输入 → 语义"）：
//   - caseSensitive           → caseSensitive
//   - wholeWord                → accuracy: "exactly" | "partially"
//   - useRegex                 → 用 markRegExp（RegExp 必带 g flag）
//   - separateWordSearch       → 恒为 false（query 视为整体，不走 advanced-mark 拆词）
//   - exclude                  → [data-search-ignore]（后续可给 tooltip / 时间等加标记）
//
// 新增：角色过滤（data-search-role）
//   - ChatMessageList 在外层 div 挂 `data-search-role={message.role}`；
//   - `includeUserMessages === false` 时，对 role=user 的 message 整块跳过；
//   - 依赖中显式登记 includeUserMessages，用户切换开关立即触发 clear+re-apply。
//
// 注意：本文件是 .svelte.ts（含有 runes 用法）。Svelte 5 的 $effect 在
// 组件上下文中展开（action 在组件渲染上下文中运行），因此可以工作。

import { searchStore } from "$lib/store/local/search.svelte";
import Mark from "advanced-mark.js";

const HIGHLIGHT_CLASS = "search-highlight";

/**
 * 150ms debounce：
 *  - 输入 query 每字符触发若干 effect 重跑 ——直接 unmark+mark 会闪烁；
 *  - 150ms 比典型"人停止输入"的间隔稍长/稍短都能接受（Cherry Studio 之类
 *    工业界搜索条通常 ~150~300ms）。
 */
const DEBOUNCE_MS = 150;

interface AppliedMark {
    instance: Mark;
    el: HTMLElement;
}

/**
 * 组装 advanced-mark 的高亮选项（每次调用都现取 store 的最新值）。
 */
function buildMarkOptions(): Record<string, unknown> {
    return {
        caseSensitive: searchStore.caseSensitive,
        accuracy: searchStore.wholeWord ? "exactly" : "partially",
        separateWordSearch: false,
        element: "mark",
        className: HIGHLIGHT_CLASS,
        exclude: "[data-search-ignore]",
    };
}

/**
 * 对单个容器实施"标记"。返回值失败时为 null（例如正则语法错误时）。
 */
function applyOnContainer(el: HTMLElement, regex: boolean): AppliedMark | null {
    try {
        const instance = new Mark(el);
        const opts = buildMarkOptions();

        if (regex) {
            try {
                const pattern = new RegExp(
                    searchStore.query,
                    searchStore.caseSensitive ? "g" : "gi",
                );
                instance.markRegExp(pattern, opts);
            } catch (e) {
                // 正则语法错误（store.regexInvalid 也会同步通知 UI）；直接跳过
                console.warn("[searchHighlight] invalid regex", e);
                return null;
            }
        } else {
            instance.mark(searchStore.query, opts);
        }
        return { instance, el };
    } catch (err) {
        console.warn("[searchHighlight] apply failed", err);
        return null;
    }
}

/**
 * 撤销单个 AppliedMark。
 *
 * 说明：
 *  - 用同一组 element / className 精确 unmark —— 这也是 advanced-mark
 *    能区分"该实例在该 context 上做过的标记"的官方契约；
 *  - 失败时（例如容器已在 unmark 前被卸载）仅记日志：此时 DOM 已无意义。
 */
function unapplyOne(m: AppliedMark): void {
    try {
        m.instance.unmark({
            element: "mark",
            className: HIGHLIGHT_CLASS,
        });
    } catch (err) {
        console.warn("[searchHighlight] unmark failed", err);
    }
}

/**
 * Svelte action：对 node（message 容器）内所有 content / trace-detail 子容器
 * 应用 advanced-mark.js 高亮。
 *
 * 用法（ChatMessageList）：
 *   <div data-message-id={message.id} use:searchHighlight> ... </div>
 */
export function searchHighlight(node: HTMLElement) {
    let applied: AppliedMark[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let firstRun = true;

    function clearAll(): void {
        for (const a of applied) unapplyOne(a);
        applied = [];
    }

    function applyAll(): void {
        if (!searchStore.isOpen) return;
        if (!searchStore.query.trim()) return;
        if (searchStore.regexInvalid) return;

        // 角色过滤：用户消息的搜索由 includeUserMessages 独立开关控制
        // —— search.svelte.ts 的 hits 计算里也会同步过滤，确保"数据命中"
        // 与"DOM 高亮"始终一致。
        if (
            node.dataset.searchRole === "user" &&
            !searchStore.includeUserMessages
        ) {
            return;
        }

        const regex = searchStore.useRegex;

        // 1) 正文 bubble
        const contentEls = node.querySelectorAll<HTMLElement>(
            "[data-search-content]",
        );
        for (const el of contentEls) {
            const a = applyOnContainer(el, regex);
            if (a) applied.push(a);
        }

        // 2) trace detail（仅 includeTraces=true）
        if (searchStore.includeTraces) {
            const traceEls = node.querySelectorAll<HTMLElement>(
                "[data-search-trace-detail]",
            );
            for (const el of traceEls) {
                const a = applyOnContainer(el, regex);
                if (a) applied.push(a);
            }
        }
    }

    function schedule(): void {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            clearAll();
            applyAll();
        }, DEBOUNCE_MS);
    }

    // 用 $effect 响应 store 变化。第一次立刻应用（不用等 150ms）——避免
    // 用户从 minimap/搜索 next 跳来后看到"空窗"。
    $effect(() => {
        // 显式登记依赖（Svelte 5 需要在不能在依赖追踪痕迹上 fall into 模糊：
        // 这里读一遍这些 reactive 字段即可）。
        void searchStore.isOpen;
        void searchStore.query;
        void searchStore.caseSensitive;
        void searchStore.useRegex;
        void searchStore.wholeWord;
        void searchStore.includeTraces;
        void searchStore.includeUserMessages;
        void searchStore.regexInvalid;

        if (firstRun) {
            firstRun = false;
            clearAll();
            applyAll();
            return;
        }
        schedule();
    });

    return {
        destroy() {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            clearAll();
        },
    };
}