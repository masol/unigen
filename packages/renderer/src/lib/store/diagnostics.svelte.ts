import evtbus, { type Events } from "$lib/utils/evtbus";
import type { TaskSnapshot } from "@app/main/types";

export type DiagnosticLevel = "error" | "warn" | "info";

export type DiagnosticSource = "task" | "toast";

export interface Diagnostic {
    /** 稳定 id：去重键（同 id 合并为一条，count 累加） */
    id: string;
    level: DiagnosticLevel;
    /** 最近一次消息文本 */
    message: string;
    /** 补充细节（如失败摘要） */
    detail?: string;
    /** 来源分类 */
    source: DiagnosticSource;
    /** 来源标识：task id 或 toast from（用于展示，已去前缀） */
    origin: string;
    /** 累计出现次数 */
    count: number;
    /** 首次出现时间 */
    firstAt: number;
    /** 最近出现时间 */
    lastAt: number;
}

const LEVEL_RANK: Record<DiagnosticLevel, number> = {
    info: 1,
    warn: 2,
    error: 3,
};

/**
 * 全局诊断 store。
 *
 * 为什么独立于 TaskProgressStore：
 * - 任务进度是「有生命周期」的（完成 / 取消后会被清理）；
 * - 诊断是「历史事实」：一次降级可能发生在很久之前，用户复看时仍然需要知道，
 *   会话内不应因为任务被清理而无声消失。
 * 因此这里只做「增量累积 + 手动清空」，不与 task 生命周期耦合。
 *
 * 数据来源（单一入口：evtbus）：
 * - `task:update` 事件中的 snapshot.warnings（仅 warn / error）；
 * - `toast` 事件中的 error / warning 类型消息（toast 面板行为不变）。
 *
 * 计数语义（重要）：
 * - 同 id 合并为一条，`count` 累加；
 * - 对外的 `total` / `errorCount` / `warnCount` 均为「未合并的出现次数」，
 *   与用户在列表中看到的 ×N 徽章之和保持一致；
 * - 需要「去重后条目数」时使用 `uniqueCount`。
 *
 * 组件使用方式（Svelte 5 Runes）：
 *   const total = $derived(diagnosticsStore.total);
 *   const items = $derived(diagnosticsStore.all);
 */
class DiagnosticsStore {
    #items = $state<Record<string, Diagnostic>>({});
    #inited = false;

    #onTaskUpdate = (snapshot: TaskSnapshot): void => {
        for (const w of snapshot.warnings) {
            if (w.level !== "warn" && w.level !== "error") continue;
            this.#ingest({
                id: w.id,
                level: w.level,
                message: w.message,
                detail: w.detail,
                source: "task",
                origin: snapshot.id,
                timestamp: w.timestamp || snapshot.updatedAt || Date.now(),
            });
        }
    };

    #onToast = (payload: Events["toast"]): void => {
        if (payload.type !== "error" && payload.type !== "warning") return;
        const level: DiagnosticLevel =
            payload.type === "error" ? "error" : "warn";
        const from = payload.from?.trim() || "system";
        this.#ingest({
            id: `toast:${from}`,
            level,
            message: payload.msg,
            source: "toast",
            origin: from,
            timestamp: Date.now(),
        });
    };

    init(): void {
        if (this.#inited) return;
        this.#inited = true;
        evtbus.on("task:update", this.#onTaskUpdate);
        evtbus.on("toast", this.#onToast);
    }

    addProblem(payload: Events["toast"]) {
        this.#onToast(payload);
    }

    /** 全部诊断，按最近出现时间倒序 */
    get all(): Diagnostic[] {
        return Object.values(this.#items).sort((a, b) => b.lastAt - a.lastAt);
    }

    /** 去重后的条目数（「问题种类」数） */
    get uniqueCount(): number {
        return Object.keys(this.#items).length;
    }

    /** 未合并总数：所有出现次数之和（同 id 重复出现均计入） */
    get total(): number {
        return Object.values(this.#items).reduce((n, d) => n + d.count, 0);
    }

    /** 错误出现次数总计（未合并） */
    get errorCount(): number {
        return Object.values(this.#items).reduce(
            (n, d) => (d.level === "error" ? n + d.count : n),
            0,
        );
    }

    /** 警告出现次数总计（未合并） */
    get warnCount(): number {
        return Object.values(this.#items).reduce(
            (n, d) => (d.level === "warn" ? n + d.count : n),
            0,
        );
    }

    #ingest(input: {
        id: string;
        level: DiagnosticLevel;
        message: string;
        detail?: string;
        source: DiagnosticSource;
        origin: string;
        timestamp: number;
    }): void {
        const stableId =
            input.id ||
            `${input.source}:${input.origin}:${input.message.slice(0, 64)}`;
        const prev = this.#items[stableId];
        if (prev) {
            const level =
                LEVEL_RANK[input.level] > LEVEL_RANK[prev.level]
                    ? input.level
                    : prev.level;
            this.#items[stableId] = {
                ...prev,
                level,
                message: input.message,
                detail: input.detail ?? prev.detail,
                count: prev.count + 1,
                lastAt: input.timestamp,
            };
            return;
        }
        this.#items[stableId] = {
            id: stableId,
            level: input.level,
            message: input.message,
            detail: input.detail,
            source: input.source,
            origin: input.origin,
            count: 1,
            firstAt: input.timestamp,
            lastAt: input.timestamp,
        };
    }

    dismiss(id: string): void {
        if (!(id in this.#items)) return;
        const next = { ...this.#items };
        delete next[id];
        this.#items = next;
    }

    clear(): void {
        if (Object.keys(this.#items).length === 0) return;
        this.#items = {};
    }
}

const KEY = Symbol.for("unigen.renderer.diagnostics");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const diagnosticsStore: DiagnosticsStore = ((globalThis as any)[KEY] ??=
    new DiagnosticsStore());