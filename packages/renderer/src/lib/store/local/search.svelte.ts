// packages/renderer/src/lib/store/local/search.svelte.ts
//
// 搜索状态中心（无持久化 · 跨项目/会话共享本体 · 切换会话时由 hook 重置）。
//
// 设计要点：
//   - 「真源」是 messageStore.messages（含 content 与 traces），而非 DOM。
//     原因：ChatMessageList 基于 @humanspeak/svelte-virtual-chat 做虚拟滚动、
//     消息/思考也可被折叠 —— DOM 中未必存在全部命中。若只靠 advanced-mark.js
//     在 DOM 层扫描，会漏掉未渲染区域的匹配，导致"计数正确 / 高亮缺失"。
//     因此本模块负责「命中计算 / 导航」，实际 DOM 高亮由 searchHighlight action
//     在「已渲染容器」上应用；两者结合完成"数据层搜、DOM 层亮"。
//   - 「命中（SearchHit）」为"匹配点"粒度（不是"每条消息一次"），与
//     advanced-mark.js 的 mark / markRegExp 逐一对应；上一处 / 下一处自然循环。
//   - 排序：按 message 顺序，同一 message 内 content → traces（深度优先），
//     同一文本内按 offset 顺序。
//   - `navigateTick`：作为"用户主动请求导航"的额外信号。典型用例 `hitCount=1`
//     时按 next/prev 不会改变 activeHit（只把 validActiveIndex 取模到 0），
//     用 tick 可让 Workbench 也能触发一次滚动到该 hit。
//   - `expandedTraceNodes`：命中的 trace 节点及其祖先在导航时要"展开"（否则
//     detail 不会渲染 → 也无从 mark）。TraceNode 读取此 map 参与自己的 open 计算。
//
// 说明：该 store 不触碰 DOM / 组件，不引入 advanced-mark，保持「纯状态」边界。
//
// 角色过滤（includeUserMessages）：
//   - 用户消息的搜索行为与助手消息独立 —— 「搜索用户消息」是一个开关（默认关闭）。
//   - 数据层（本文件）与 DOM 层（search-highlight.svelte.ts）**必须同口径**：
//     · 本文件在 collectSearchHits 里对 role === "user" 且开关关闭时**整条跳过**；
//     · search-highlight 依据外层容器 data-search-role 做同样判断；
//     · 切开关时 hits / DOM 同步刷新，不会出现"计数命中高亮不亮"的不一致。

import { hooks } from "$lib/utils/hook";
import { hasTraceChildren } from "./chat.guards";
import type { ChatMessage, TraceNode } from "./chat.types";
import { messageStore } from "./msg.svelte";

export interface SearchOptions {
    caseSensitive: boolean;
    useRegex: boolean;
    wholeWord: boolean;
    includeTraces: boolean;
    /**
     * 是否将用户消息（role === "user"）纳入搜索。
     * 默认关闭 —— 用户消息通常是提问，噪声大；开启后与助手消息一起被搜索/高亮。
     */
    includeUserMessages: boolean;
}

export const DEFAULT_SEARCH_OPTIONS: SearchOptions = {
    caseSensitive: false,
    useRegex: false,
    wholeWord: false,
    includeTraces: false,
    includeUserMessages: false,
};

export type SearchHitKind = "content" | "trace";

export interface SearchHit {
    messageId: string;
    kind: SearchHitKind;
    /** 命中源文本中的起始偏移（整数）。用于稳定排序，也用于"是否同一命中"的 key。 */
    offset: number;
    /** 仅 kind === "trace" 时有效：非空字符串为节点 id。 */
    traceNodeId?: string;
    /**
     * 仅 kind === "trace" 时有效：从根到父节点的 id 路径。
     * 展开该 hit 时需要把整条 path 都展开（否则中间祖先折叠时，detail 节点不会渲染）。
     * 为空数组（或 undefined）时表示命中节点在根级。
     */
    traceAncestors?: readonly string[];
}

// ── 正则构造与偏移收集 ────────────────────────────────────────────────

/**
 * wholeWord 场景下使用的 lookaround 字符类。
 *
 * 为何不用 `\b`：`\b` 在 JS 引擎只把 `[A-Za-z0-9_]` 视为 word char，
 * 中文（以及大部分非 ASCII 字母）在其眼里是"非 word char"，于是：
 *   搜索 "世"（wholeWord=true）于 "世界" 时，`\b世\b` 的右侧 \b 会通过
 *   （因为"界"不是 \b 的 word char 范围），导致"世界"被整词匹配 —— 显然错误。
 * 改用 Unicode property 的 lookaround 后，任意 `\p{L}` / `\p{N}` / `_`
 * 相邻都算不构成全字边界。
 *
 * 注：\p{...} 需要正则 u flag；见 buildSearchRegex 里的兜底分支。
 */
const WORD_CHAR_CLASS = "\\p{L}\\p{N}_";

function escapeRegex(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 将 user query 编译成搜索用 RegExp。
 *
 * - useRegex=true：user query 直接作为正则源字符串 —— 期望用户写 `abc.*def`
 *   这种内容本身（不带 `/.../` 包裹），flags 由 caseSensitive + 必需 g 控制。
 *   构造失败（语法错误）返回 null，调用方应使用 `regexInvalid` 检测并显示提示。
 * - useRegex=false：first escape；wholeWord 时加 lookaround 边界。
 */
function buildSearchRegex(query: string, opts: SearchOptions): RegExp | null {
    if (!query) return null;

    if (opts.useRegex) {
        try {
            return new RegExp(query, opts.caseSensitive ? "g" : "gi");
        } catch {
            return null;
        }
    }

    const escaped = escapeRegex(query);
    const iFlag = opts.caseSensitive ? "" : "i";

    if (opts.wholeWord) {
        try {
            return new RegExp(
                `(?<![${WORD_CHAR_CLASS}])${escaped}(?![${WORD_CHAR_CLASS}])`,
                `g${iFlag}u`,
            );
        } catch {
            // u flag / lookaround 旧运行环境不支持时的兜底：退回 ASCII \b
            return new RegExp(`\\b${escaped}\\b`, `g${iFlag}`);
        }
    }
    return new RegExp(escaped, `g${iFlag}`);
}

/**
 * 在 text 中找出 re 的所有命中起始位置（不返回内容）。
 *
 * 防御零宽匹配死循环：some 正则（如 `a*`、lookaround 组合）会产生零宽匹配，
 * 此时 RegExp.lastIndex 不前进 → while 陷入死循环；手动 `lastIndex++` 打破。
 */
function collectOffsets(text: string, re: RegExp): number[] {
    const out: number[] = [];
    if (!text) return out;

    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(text)) !== null) {
        out.push(m.index);
        if (m.index === re.lastIndex) re.lastIndex++;
        if (++guard > 200_000) break;
    }
    return out;
}

/**
 * 纯计算：在 messages + traces 里收集完整命中表。
 *
 * 该函数被单测友好地暴露；store 的 hits 计算内部调它。
 *
 * 遍历口径（重要 —— 决定 hits 顺序以及 nav 语义）：
 *   1) message 顺序；
 *   2) 每条 message 内 content 优先；
 *   3) includeTraces=true 时按 trace DFS，enter 到 detail 时也按 detail 中
 *      顺序排列命中；
 *   4) 同一文本块内的 offset 升序。
 *
 * 注意：不做「跨 text node」匹配（如 content 里的内容跨多处 DOM 元素）。
 *   原因：数据层“拼成一大段”去搜与 DOM 层 advanced-mark（默认不 acrossElements）
 *   语义不一致；还原成单 text 匹配亦最贴近用户对"搜索词"的期望。
 *
 * 角色过滤：
 *   - role === "user" 且 !opts.includeUserMessages → **整条跳过**（content 与
 *     traces 一并不搜）。这与 search-highlight.svelte.ts 中按 data-search-role
 *     跳过整条 DOM 的子树的判断一一对应，保证"数据 hit"与"DOM 高亮"一致。
 */
export function collectSearchHits(
    messages: readonly ChatMessage[],
    query: string,
    opts: SearchOptions,
): SearchHit[] {
    const re = buildSearchRegex(query, opts);
    if (!re) return [];

    const hits: SearchHit[] = [];

    for (const m of messages) {
        if (!m) continue;

        // 用户消息过滤（开关关闭时整条跳过，含 traces —— 与 DOM 层口径一致）。
        if (m.role === "user" && !opts.includeUserMessages) continue;

        if (typeof m.content === "string" && m.content.length > 0) {
            for (const offset of collectOffsets(m.content, re)) {
                hits.push({ messageId: m.id, kind: "content", offset });
            }
        }

        if (!opts.includeTraces) continue;
        if (!Array.isArray(m.traces) || m.traces.length === 0) continue;

        const walk = (nodes: TraceNode[], ancestors: readonly string[]) => {
            for (const node of nodes) {
                if (!node) continue;

                if (typeof node.detail === "string" && node.detail.length > 0) {
                    const offsets = collectOffsets(node.detail, re);
                    if (offsets.length > 0) {
                        for (const offset of offsets) {
                            hits.push({
                                messageId: m.id,
                                kind: "trace",
                                traceNodeId: node.id,
                                traceAncestors:
                                    ancestors.length > 0
                                        ? [...ancestors]
                                        : undefined,
                                offset,
                            });
                        }
                    }
                }

                if (
                    hasTraceChildren(node) &&
                    Array.isArray(node.children)
                ) {
                    walk(node.children, [...ancestors, node.id]);
                }
            }
        };
        walk(m.traces, []);
    }

    return hits;
}

// ── SearchStore ────────────────────────────────────────────────────────

class SearchStore {
    // ── 公开 reactive state（事件驱动） ──
    isOpen = $state(false);
    query = $state("");
    caseSensitive = $state(DEFAULT_SEARCH_OPTIONS.caseSensitive);
    useRegex = $state(DEFAULT_SEARCH_OPTIONS.useRegex);
    wholeWord = $state(DEFAULT_SEARCH_OPTIONS.wholeWord);
    includeTraces = $state(DEFAULT_SEARCH_OPTIONS.includeTraces);
    includeUserMessages = $state(DEFAULT_SEARCH_OPTIONS.includeUserMessages);

    /**
     * "用户想停在哪条"的 raw index；有效值由 validActiveIndex 归一化。
     * 使用 raw + 归一化的好处：hits 变少时不必"写回"，读端自愈。
     */
    activeIndex = $state(0);

    /**
     * 用户主动请求导航（next / prev / goTo）的递增信号。
     * 给 Workbench 作为额外依赖，使 hit 不变时也能"回到当前命中"。
     */
    navigateTick = $state(0);

    /**
     * 被搜索导航展开的 trace node id 集合（boolean map，按 id 索引）。
     * TraceNode 读取自己是否在其中，从而参与 open 计算。
     * 切换 session / reset 时清空。
     */
    expandedTraceNodes = $state<Record<string, boolean>>({});

    // ── 派生视图 ──

    options = $derived<SearchOptions>({
        caseSensitive: this.caseSensitive,
        useRegex: this.useRegex,
        wholeWord: this.wholeWord,
        includeTraces: this.includeTraces,
        includeUserMessages: this.includeUserMessages,
    });

    /**
     * 命中列表（依赖 messageStore.messages + 查询条件）。
     * 注意不能在这里用 `this.query.trim()` 判定为空后仍继续调用 collectSearchHits：
     *   —— 空 query 的 invalid regex 没有意义，提前 return [] 即可。
     */
    hits = $derived.by<SearchHit[]>(() => {
        if (!this.query.trim()) return [];
        const messages = messageStore.messages;
        return collectSearchHits(messages, this.query, this.options);
    });

    hitCount = $derived(this.hits.length);

    /**
     * 有效 activeIndex：越界时归 0，负值时归 0。
     * 不改写 activeIndex 本身（避免 effect 循环 + 无谓响应），仅在读时归一化。
     */
    validActiveIndex = $derived.by(() => {
        if (this.hitCount === 0) return 0;
        if (this.activeIndex < 0) return 0;
        if (this.activeIndex >= this.hitCount) return 0;
        return this.activeIndex;
    });

    activeHit = $derived<SearchHit | undefined>(
        this.hitCount > 0 ? this.hits[this.validActiveIndex] : undefined,
    );

    /**
     * 正则语法无效信号：仅当 useRegex=true 且有非空 query 时才置 true。
     * SearchBar 用它显示"正则无效"而非"无结果"。
     */
    regexInvalid = $derived.by(() => {
        if (!this.useRegex) return false;
        if (!this.query.trim()) return false;
        try {
            new RegExp(this.query);
            return false;
        } catch {
            return true;
        }
    });

    constructor() {
        // 本 store 跨项目/跨会话共享本体 —— 为防止旧查询/旧 options 污染
        // 新会话，会话切换时主动重置并关闭。会话级 hook 由 hook 框架统一派发。
        hooks.hook("session:changed", () => {
            this.reset();
            this.close();
        });
    }

    // ── 开关 ──
    open(): void {
        this.isOpen = true;
    }

    close(): void {
        this.isOpen = false;
    }

    toggle(): void {
        if (this.isOpen) this.close();
        else this.open();
    }

    /**
     * 完全重置（query + options + activeIndex + expandedTraceNodes），
     * 通常由 SearchBar 的 × 按钮 / 全局 ESC 调用（关闭 + 清空）。
     *
     * 之所以 × 要完全 reset（而非只 close）：
     *   —— store 跨项目共享，用户可能在项目 A 里设置了 caseSensitive / regex；
     *      切到项目 B 后如果直接把该状态带过去，很微妙所以每次关闭都 reset。
     */
    reset(): void {
        this.query = "";
        this.caseSensitive = DEFAULT_SEARCH_OPTIONS.caseSensitive;
        this.useRegex = DEFAULT_SEARCH_OPTIONS.useRegex;
        this.wholeWord = DEFAULT_SEARCH_OPTIONS.wholeWord;
        this.includeTraces = DEFAULT_SEARCH_OPTIONS.includeTraces;
        this.includeUserMessages = DEFAULT_SEARCH_OPTIONS.includeUserMessages;
        this.activeIndex = 0;
        this.expandedTraceNodes = {};
    }

    /**
     * 只重置全部选项（不动 query）。
     *
     * 历史：曾由 SearchBar 的「恢复默认设置」按钮调用；按需求该按钮已被移除。
     * 方法保留为公共 API —— 若外部需要"仅还原选项保留查询词"的场景（例如将来
     * 快捷键或右键菜单），可直接调用；若无此需求可在后续清理时一并删除。
     */
    resetOptions(): void {
        this.caseSensitive = DEFAULT_SEARCH_OPTIONS.caseSensitive;
        this.useRegex = DEFAULT_SEARCH_OPTIONS.useRegex;
        this.wholeWord = DEFAULT_SEARCH_OPTIONS.wholeWord;
        this.includeTraces = DEFAULT_SEARCH_OPTIONS.includeTraces;
        this.includeUserMessages = DEFAULT_SEARCH_OPTIONS.includeUserMessages;
    }

    // ── 导航 ──
    next(): void {
        if (this.hitCount === 0) return;
        this.activeIndex = (this.validActiveIndex + 1) % this.hitCount;
        this.navigateTick++;
    }

    prev(): void {
        if (this.hitCount === 0) return;
        this.activeIndex =
            (this.validActiveIndex - 1 + this.hitCount) % this.hitCount;
        this.navigateTick++;
    }

    goTo(index: number): void {
        if (this.hitCount === 0) return;
        this.activeIndex = index;
        this.navigateTick++;
    }

    /**
     * 展开 trace 路径：从根到目标的所有祖先 + 目标自身
     * （以免中间任何折叠阻断 detail 渲染）。
     *
     * 参数顺序 (nodeId, ancestors?)：nodeId 必须存在；ancestors 来自 SearchHit。
     */
    expandTracePath(nodeId: string, ancestors?: readonly string[]): void {
        if (!nodeId) return;
        const next: Record<string, boolean> = { ...this.expandedTraceNodes };
        if (ancestors) {
            for (const id of ancestors) next[id] = true;
        }
        next[nodeId] = true;
        this.expandedTraceNodes = next;
    }
}

// 与 msg store 一致的惰性单例（HMR 期间保留实例）。
const KEY = Symbol.for("unigen.renderer.searchStore");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const searchStore: SearchStore = ((globalThis as any)[KEY] ??=
    new SearchStore());