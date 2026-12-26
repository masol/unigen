import type { IProjectContext } from "$libs/project/type.js";
import Logger from "electron-log/main.js";
import { randomUUID } from "node:crypto";
import pTimeout from "p-timeout";
import z from "zod";

// ─────────────────────────────────────────────────────────────
// Schema 定义
// ─────────────────────────────────────────────────────────────

export const clarifyInputSchema = z.object({
    question: z
        .string()
        .describe("追问内容（Markdown，长度不限）"),
    options: z
        .array(z.string())
        .optional()
        .describe("可选快速答案；用户可一键选择"),
    timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("等待用户回答的超时毫秒数；省略使用默认值"),
});

export const clarifyOutputSchema = z.object({
    user_response: z.string().describe("用户对追问的回答"),
});

export type ClarifyOutput = z.infer<typeof clarifyOutputSchema>;
export type ClarifyInput = z.infer<typeof clarifyInputSchema>;

// ─────────────────────────────────────────────────────────────
// UI_clarify：只依赖 prj 的跨进程追问封装（同文件内的全局单例对象）
// ─────────────────────────────────────────────────────────────

type PendingEntry = {
    resolve: (value: ClarifyOutput) => void;
    reject: (reason?: string) => void;
};

export type ClarifyParams = {
    question: string;
    options?: string[];
    /** 追问的超时时间（毫秒）。未提供时使用 CLARIFY_TIMEOUT_MS。 */
    timeoutMs?: number;
    /**
     * 外部取消信号：`abort` 后 `clarify` 立即以默认回答结束（与超时行为一致）。
     *
     * 语义与超时一致：**总是 resolve**（不 reject），返回 `defaultResponse`。
     *
     * 与 `prj.notify` 的交互：
     *   - 若 `signal.aborted` 在 `notify` **之前**已为 `true`：跳过 `notify`
     *     直接返回默认值（避免无谓跨进程通信，也避免 UI 收到「已被放弃」的请求）；
     *   - 若 `signal.aborted` 在 `notify` **之后**才为 `true`：已发出的 UI 通知
     *     不会被撤回（本模块无此能力），但 `pending` 条目立即清除；UI 后续再调
     *     `resolve/reject` 会因找不到条目而返回 `false`（幂等安全）。
     *
     * 依赖 `p-timeout` 的 `signal` 选项：abort 时由 `p-timeout` 走 fallback
     * （而非 reject），并在 promise settle 时移除其内部 signal listener，
     * 不会在长时间存活的 `AbortSignal` 上累积 listener。
     *
     * `signal` 可组合多个源（比如「用户主动取消」「整个工作流超时」等），
     * 调用方自行用 `AbortSignal.any` / 类似机制合并后再传入。
     */
    signal?: AbortSignal;
    /**
     * 内部 UI 协议字段，仅供 user_confirm 等系统级 UI 适配层使用。
     * 不作为 clarify_user 工具的输入暴露给 agent。
     */
    mode?: string;
    sid?: string; // 指示发送消息的Agent,所属SID.
};

type ClarifyPayload = {
    question: string;
    uuid: string;
    mode?: string;
    options?: string[];
    sid?: string;
};

const CLARIFY_TIMEOUT_MS = 2 * 24 * 60 * 60 * 1000;

const createDefaultResponse = (): ClarifyOutput => ({
    user_response: "你自己随意确定吧。",
});

class UIClarify {
    private pendingClarifications = new Map<string, PendingEntry>();

    /**
     * 向 UI 发起一次澄清追问，等待用户回答后 resolve。
     * 仅依赖 prj（用于 notify 跨进程通道）与模块内部 Logger，
     * 不感知 IRunnerContext，跨进程细节全部收敛在本对象内。
     *
     * 三种结束路径（**均 resolve**，不 reject，保持 clarify 总是 resolve 的契约）：
     *   1. 用户在 UI 侧回答（外部调 `resolve`）；
     *   2. 超时（`timeoutMs`，默认 `CLARIFY_TIMEOUT_MS`）；
     *   3. 外部 `signal` abort（与超时等价，走同一 fallback 路径返回默认值）。
     *
     * **清理契约**：无论走哪条路径退出，`finally` 都会 `delete(uuid)`，
     * 保证 `pendingClarifications` 中不留残留条目。`Map.delete` 对不存在
     * 的 key 是幂等 no-op，且 `uuid` 全局唯一，不会误删其他调用条目。
     */
    async clarify(
        prj: IProjectContext,
        params: ClarifyParams,
    ): Promise<ClarifyOutput> {
        const defaultResponse = createDefaultResponse();
        const timeoutMs = this.normalizeTimeoutMs(params.timeoutMs);

        // 提前退出：signal 已 abort 则不通知 UI，直接返回默认值。
        // 此时调用方已放弃，`prj.notify` 发出也无人消费，纯属浪费跨进程资源。
        // 注意：此路径在 try 之外，不进入 finally —— 但也没有 set，无需清理。
        if (params.signal?.aborted) {
            Logger.info(`[Clarify] 信号已 abort，跳过通知直接返回默认值`);
            return defaultResponse;
        }

        const uuid = randomUUID();

        try {
            // executor 同步执行，set 放在内部可避免 let + 非空断言
            const promise = new Promise<ClarifyOutput>((resolve, reject) => {
                this.pendingClarifications.set(uuid, { resolve, reject });
            });

            try {
                const payload: ClarifyPayload = {
                    question: params.question,
                    uuid,
                };
                if (params.mode) {
                    payload.mode = params.mode;
                }
                if (params.sid) {
                    payload.sid = params.sid;
                }
                if (params.options) {
                    payload.options = params.options;
                }
                prj.notify("clarify", payload);
                Logger.info(`[Clarify] 已通知外部，等待 UUID ${uuid} 的回复`);
            } catch (error) {
                Logger.error(`[Clarify] 通知失败: ${error}`);
                return defaultResponse;
            }

            try {
                return await pTimeout(promise, {
                    milliseconds: timeoutMs,
                    // 条件展开而非直接传 `signal: undefined`：
                    // 兼容 `exactOptionalPropertyTypes` 严格模式。
                    ...(params.signal ? { signal: params.signal } : {}),
                    fallback: () => {
                        // 快速清理：与 finally 兜底互为冗余。这里先删可以让
                        // 窗口期内（fallback 返回后、finally 执行前）的
                        // 外部 resolve() 立即找不到条目并返回 false，语义更清晰。
                        if (this.pendingClarifications.delete(uuid)) {
                            const reason = params.signal?.aborted
                                ? "外部信号取消"
                                : "超时";
                            Logger.error(
                                `[Clarify] UUID ${uuid} ${reason}，返回默认值`,
                            );
                        }
                        return defaultResponse;
                    },
                });
            } catch (error) {
                // 防御：若 `p-timeout` 在 signal abort 时走 reject（行为可能随版本
                // 或配置变化），仍将结果归一为 `defaultResponse`，保持 `clarify`
                // 总是 resolve 的契约不变。
                if (this.pendingClarifications.delete(uuid)) {
                    Logger.error(`[Clarify] UUID ${uuid} 提前结束: ${error}`);
                }
                return defaultResponse;
            }
        } finally {
            // 兜底清理：无论上述哪条路径退出（notify 失败 / p-timeout 正常
            // resolve / 超时 fallback / abort fallback / 意外 reject），
            // `clarify` 一旦退出，该 uuid 对应的条目就确定不再需要。
            // `Map.delete` 对不存在的 key 是幂等 no-op，且 uuid 全局唯一，
            // 保证「绝不堆积」且「绝不误删」。
            this.pendingClarifications.delete(uuid);
        }
    }

    /** 外部系统回答后调用，resolve 对应的 pending Promise */
    resolve(uuid: string, answer: string): boolean {
        const entry = this.pendingClarifications.get(uuid);
        if (!entry) {
            Logger.debug(`[Clarify] UUID ${uuid} 未找到或已处理，无法解析`);
            return false;
        }
        this.pendingClarifications.delete(uuid);
        entry.resolve({ user_response: answer });
        Logger.debug(`[Clarify] UUID ${uuid} 已解析，回答: ${answer}`);
        return true;
    }

    /** 外部系统取消/拒绝时调用 */
    reject(uuid: string, reason?: string): boolean {
        const entry = this.pendingClarifications.get(uuid);
        if (!entry) {
            Logger.debug(`[Clarify] UUID ${uuid} 未找到或已处理，无法拒绝`);
            return false;
        }
        const finalReason = reason || "用户取消";
        this.pendingClarifications.delete(uuid);
        entry.reject(finalReason);
        Logger.debug(`[Clarify] UUID ${uuid} 已拒绝，原因: ${finalReason}`);
        return true;
    }

    /**
     * 解析并校验 timeoutMs：未提供或无效时回退到默认值。
     */
    private normalizeTimeoutMs(timeoutMs?: number): number {
        if (timeoutMs === undefined) {
            return CLARIFY_TIMEOUT_MS;
        }
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            Logger.warn(
                `[Clarify] 无效的 timeoutMs: ${timeoutMs}，回退到默认值 ${CLARIFY_TIMEOUT_MS}`,
            );
            return CLARIFY_TIMEOUT_MS;
        }
        return timeoutMs;
    }
}

// 全局单例：供 clarify_user 工具与 confirm 适配层共享，不独立成模块
const UI_CLARIFY_KEY = Symbol.for("unigen.singleton.UI_clarify");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const UI_clarify: UIClarify = ((globalThis as any)[UI_CLARIFY_KEY] ??=
    new UIClarify());