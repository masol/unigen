// packages/renderer/src/route/page/fallback/workbench/search/search-highlight.svelte.ts
//
// 基于 advanced-mark.js 的 Svelte action：
//   - 附着于「每条 message 的渲染容器」（ChatMessageList renderMessage 外 div）；
//   - 消费 searchStore 的 query/options/activeIndex/expandedTraceNodes；
//   - 通过 each 回调为 "当前命中" 的 mark 加 ACTIVE_CLASS，区分颜色；
//   - 接受 snapshot 参数，action.update 响应"虚拟滚动复用 DOM"后新 message；
//
// ── 三段式策略（本轮核心重构，解决"闪烁 + active 丢失 + trace 展开不重高亮"）──
//
//   ① `applyAll`      —— 只创建普通高亮 mark（`HIGHLIGHT_CLASS`），**不**加 active。
//   ② `applyActiveOnly` —— 只切 active class（清 + 给当前 activeHit 对应的 mark 加），
//                          **不做 unmark/mark**，**无 DOM 重排**，**无闪**。
//   ③ `$effect`        —— 分四档：
//                         · firstRun                        → clear+applyAll+applyActiveOnly
//                         · expandedTraceNodes 变化          → 若本 message 有 trace 展开则
//                                                              **sync** re-applyAll；否则仅 applyActiveOnly
//                         · activeIndex 变化                 → 仅 applyActiveOnly（**sync**，即时）
//                         · query/options/isOpen/regexInvalid → 走 150ms debounce → clear+applyAll+applyActiveOnly
//
// ── 为什么 activeIndex 变化不 re-applyAll ──────────────────────────────────
//   之前实现中把 activeIndex 变化也塞进了 `clearAll + applyAll` 分支。当一条消息里有
//   几十个 mark 时（一条长 AI 回复可能 50+ 命中），一帧内 `unmark 全部 → mark 全部`
//   在视觉上表现为"高亮全灭 + 刷一下全亮"——这就是用户感知到的 **闪烁**。
//   改用 class 切换（applyActiveOnly）：无 unmark，无 mark，无重排，一次 querySelector
//   + classList 操作。**瞬时、无闪烁**。
//
// ── 为什么 expandedTraceNodes 变化必须 re-applyAll ────────────────────────
//   TraceNode 的 detail 是懒渲染（`open === true` 才进 DOM）。trace 命中触发
//   `expandTracePath` 展开后，`[data-search-trace-detail]` 容器是**新**从 DOM 里
//   冒出来的 → 里面**没有** `<mark>` → `applyActiveOnly` 找不到目标 → 无法居中。
//   必须重跑 applyAll 才会给新 detail 内部创建 mark。因为展开是低频显式操作（用户
//   点折叠），走 **sync**（不等 debounce），换取"展开后立即可见"的体感。
//
// 目标容器约定（由渲染层设置）：
//   - data-search-content                      消息正文 bubble（content 命中）
//   - data-search-trace-detail                  trace detail 容器（trace 命中）
//   - data-search-trace-detail + data-trace-node-id  ← 本轮新增，用于精确对齐 trace 命中
//
// 角色过滤（data-search-role）：
//   - includeUserMessages === false → role=user 整块跳过（口径与 collectSearchHits 一致）。
//
// 虚拟滚动：
//   - @humanspeak/svelte-virtual-chat 复用 DOM 节点 → action 不重新 init；
//   - 传 snapshot 参数（{ id, content, role }），update 捕捉到 id/content/role 变化后
//     clearAll + applyAll 两次即可恢复高亮。

import type { SearchHit } from "$lib/store/local/search.svelte";
import { searchStore } from "$lib/store/local/search.svelte";
import Mark from "advanced-mark.js";

const HIGHLIGHT_CLASS = "search-highlight";
const ACTIVE_CLASS = "search-highlight-active";

/**
 * 150ms debounce：
 *  - 输入 query 每字符触发若干 effect 重跑 —— 直接 unmark+mark 会闪烁；
 *  - activeIndex 变化不走 debounce（应用 applyActiveOnly，sync 瞬时）；
 *  - expandedTraceNodes 变化也不走 debounce（sync re-applyAll，展开后立即可见）。
 */
const DEBOUNCE_MS = 150;

interface AppliedMark {
    instance: Mark;
    el: HTMLElement;
}

/**
 * 传入 action 的"内容快照"。
 *
 * 之所以不直接传 `message`：Svelte 5 action 的 args 用 `Object.is` 比较，
 * 每次 `{...}` 都是新引用 → update 每次都会触发；因此我们在 update **内部**做真正
 * 的 `changed` 检查（id/content/role），无变化时什么也不做。
 */
export interface SearchHighlightSnapshot {
    id: string;
    content: string;
    role: string;
}

/** CSS.escape 兜底。UUID 里没有特殊字符，正常情况直接用即可。 */
function cssEscape(s: string): string {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
        return CSS.escape(s);
    }
    return s.replace(/[^a-zA-Z0-9_-]/g, (m) => "\\" + m);
}

/**
 * 对单个容器实施"标记"（只加普通高亮，**不加 active**）。
 *
 * active 一律由 applyActiveOnly 单独处理 —— 解耦"命中=高亮"与"当前=高亮+active"，
 * 这样 applyAll 结果稳定（query 不变时永远相同），active 切换不进 re-mark 路径。
 */
function applyOnContainer(el: HTMLElement, regex: boolean): AppliedMark | null {
    try {
        const instance = new Mark(el);
        const opts: Record<string, unknown> = {
            caseSensitive: searchStore.caseSensitive,
            accuracy: searchStore.wholeWord ? "exactly" : "partially",
            separateWordSearch: false,
            element: "mark",
            className: HIGHLIGHT_CLASS,
            exclude: "[data-search-ignore]",
        };

        if (regex) {
            try {
                const pattern = new RegExp(
                    searchStore.query,
                    searchStore.caseSensitive ? "g" : "gi",
                );
                instance.markRegExp(pattern, opts);
            } catch (e) {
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
 * 用同一组 element / className 精确 unmark —— 与 mark 时保持一致。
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
 * 计算"在 message 内 content 命中中，当前 active 是第几个（0-based）"。
 *   - active 属于本 message 且 kind === "content" → 返回局部序号；
 *   - 否则返回 -1。
 */
function localIndexForContent(
    messageId: string,
    validActiveIndex: number,
    hits: readonly SearchHit[],
): number {
    const activeHit = hits[validActiveIndex];
    if (!activeHit) return -1;
    if (activeHit.kind !== "content") return -1;
    if (activeHit.messageId !== messageId) return -1;

    let count = 0;
    for (let i = 0; i < hits.length; i++) {
        const h = hits[i];
        if (!h) continue;
        if (h.messageId !== messageId || h.kind !== "content") continue;
        if (i === validActiveIndex) return count;
        count++;
    }
    return -1;
}

/**
 * 计算"在给定 traceNodeId 的 trace 命中中，当前 active 是第几个（0-based）"。
 * 用于给 `[data-search-trace-detail][data-trace-node-id="..."]` 容器内的第 N 个 mark 加 active。
 */
function localIndexForTrace(
    messageId: string,
    traceNodeId: string,
    validActiveIndex: number,
    hits: readonly SearchHit[],
): number {
    const activeHit = hits[validActiveIndex];
    if (!activeHit) return -1;
    if (activeHit.kind !== "trace") return -1;
    if (activeHit.messageId !== messageId) return -1;
    if (activeHit.traceNodeId !== traceNodeId) return -1;

    let count = 0;
    for (let i = 0; i < hits.length; i++) {
        const h = hits[i];
        if (!h) continue;
        if (
            h.messageId !== messageId ||
            h.kind !== "trace" ||
            h.traceNodeId !== traceNodeId
        ) {
            continue;
        }
        if (i === validActiveIndex) return count;
        count++;
    }
    return -1;
}

/**
 * Svelte action：对 node（message 容器）内所有 content / trace-detail 子容器
 * 应用 advanced-mark.js 高亮。
 *
 * 用法（ChatMessageList）：
 *   <div use:searchHighlight={{ id: message.id, content: message.content, role: message.role }}>
 *     ...
 *   </div>
 */
export function searchHighlight(
    node: HTMLElement,
    initialSnapshot: SearchHighlightSnapshot,
) {
    let snapshot = initialSnapshot;
    let applied: AppliedMark[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let firstRun = true;
    let lastActiveIndex = 0;
    let lastExpandedKeys = "";

    function clearAll(): void {
        for (const a of applied) unapplyOne(a);
        applied = [];
    }

    function applyAll(): void {
        if (!searchStore.isOpen) return;
        if (!searchStore.query.trim()) return;
        if (searchStore.regexInvalid) return;
        // 角色过滤（与 search.svelte.ts 的 hits 计算一致）
        if (snapshot.role === "user" && !searchStore.includeUserMessages) {
            return;
        }

        const regex = searchStore.useRegex;

        // content 层
        const contentEls = node.querySelectorAll<HTMLElement>(
            "[data-search-content]",
        );
        for (const el of contentEls) {
            const a = applyOnContainer(el, regex);
            if (a) applied.push(a);
        }

        // trace 层（仅 includeTraces）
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

    /**
     * 只切 active class：
     *   1. 清除本 message 内全部 `mark.search-highlight-active`；
     *   2. 若当前 activeHit 属于本 message → 找到其对应 mark 加 active。
     *
     * 无 unmark，无 mark，无 DOM 重排 —— 瞬时且不闪。
     */
    function applyActiveOnly(): void {
        if (!searchStore.isOpen) return;
        if (!searchStore.query.trim()) return;
        if (searchStore.regexInvalid) return;
        if (snapshot.role === "user" && !searchStore.includeUserMessages) return;

        // 清（本 message 内可能残留的旧 active）
        const oldActives = node.querySelectorAll<HTMLElement>(
            `mark.${ACTIVE_CLASS}`,
        );
        oldActives.forEach((el) => el.classList.remove(ACTIVE_CLASS));

        const activeHit = searchStore.hits[searchStore.validActiveIndex];
        if (!activeHit) return;
        if (activeHit.messageId !== snapshot.id) return;

        if (activeHit.kind === "content") {
            const idx = localIndexForContent(
                snapshot.id,
                searchStore.validActiveIndex,
                searchStore.hits,
            );
            if (idx < 0) return;
            const container = node.querySelector<HTMLElement>(
                "[data-search-content]",
            );
            if (!container) return;
            const marks = container.querySelectorAll<HTMLElement>(
                `mark.${HIGHLIGHT_CLASS}`,
            );
            marks[idx]?.classList.add(ACTIVE_CLASS);
            return;
        }

        if (activeHit.kind === "trace" && activeHit.traceNodeId) {
            const idx = localIndexForTrace(
                snapshot.id,
                activeHit.traceNodeId,
                searchStore.validActiveIndex,
                searchStore.hits,
            );
            if (idx < 0) return;
            const container = node.querySelector<HTMLElement>(
                `[data-search-trace-detail][data-trace-node-id="${cssEscape(
                    activeHit.traceNodeId,
                )}"]`,
            );
            if (!container) return;
            const marks = container.querySelectorAll<HTMLElement>(
                `mark.${HIGHLIGHT_CLASS}`,
            );
            marks[idx]?.classList.add(ACTIVE_CLASS);
        }
    }

    function schedule(): void {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            clearAll();
            applyAll();
            applyActiveOnly();
        }, DEBOUNCE_MS);
    }

    $effect(() => {
        // ── 登记依赖（顺序：先 open/query，让"关闭" 的影响最小）──
        void searchStore.isOpen;
        void searchStore.query;
        void searchStore.caseSensitive;
        void searchStore.useRegex;
        void searchStore.wholeWord;
        void searchStore.includeTraces;
        void searchStore.includeUserMessages;
        void searchStore.regexInvalid;
        const activeIdx = searchStore.activeIndex;
        const expandedKeys = Object.keys(searchStore.expandedTraceNodes)
            .filter((k) => searchStore.expandedTraceNodes[k])
            .sort()
            .join(",");

        // ★★★ 第一优先：搜索关闭 / query 为空 → 立刻 clearAll 并 return。
        //
        // 修复的 bug（用户实测："搜索被关闭时高亮未消失"）：
        //   关闭通常走 `reset() + close()` 或 `toggle()`。前者会把 activeIndex
        //   归 0（导致 activeChanged=true），后者会同时置 isOpen=false 且保留
        //   query（activeIdx 不变）。
        //   原逻辑里 activeChanged 分支 / expandedChanged 分支各自 return，**不**
        //   调 clearAll → 只清 active class 或什么都不做 → 旧 mark 残留。
        //   把"关闭/清空"提到所有分支之前 —— 无论变化是什么，先清 mark。
        if (!searchStore.isOpen || !searchStore.query.trim()) {
            clearAll();
            lastActiveIndex = activeIdx;
            lastExpandedKeys = expandedKeys;
            return;
        }

        const activeChanged = activeIdx !== lastActiveIndex;
        const expandedChanged = expandedKeys !== lastExpandedKeys;

        if (firstRun) {
            firstRun = false;
            lastActiveIndex = activeIdx;
            lastExpandedKeys = expandedKeys;
            clearAll();
            applyAll();
            applyActiveOnly();
            return;
        }

        // ★ 展开 trace：必须 sync re-applyAll（新 detail 内还没有 mark）。
        //   仅对"本 message 有 trace detail"的做，避免所有 message 都重排。
        if (expandedChanged) {
            lastExpandedKeys = expandedKeys;
            lastActiveIndex = activeIdx;
            const hasOwnTraceDetail =
                node.querySelectorAll("[data-search-trace-detail]").length > 0;
            if (hasOwnTraceDetail) {
                clearAll();
                applyAll();
                applyActiveOnly();
            } else {
                applyActiveOnly();
            }
            return;
        }

        // ★ activeIndex 变化：只切 class，绝不 re-mark（不闪）。
        if (activeChanged) {
            lastActiveIndex = activeIdx;
            applyActiveOnly();
            return;
        }

        // query/options 变化 → debounce re-applyAll
        schedule();
    });

    return {
        update(newSnapshot: SearchHighlightSnapshot) {
            const changed =
                newSnapshot.id !== snapshot.id ||
                newSnapshot.content !== snapshot.content ||
                newSnapshot.role !== snapshot.role;
            snapshot = newSnapshot;
            if (changed) {
                // 虚拟滚动复用节点 → 新 message 内容 → 重新高亮。
                clearAll();
                if (searchStore.isOpen && searchStore.query.trim()) {
                    applyAll();
                    applyActiveOnly();
                }
            }
        },
        destroy() {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            clearAll();
        },
    };
}