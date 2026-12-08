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
        .describe('具体的追问内容，markdown格式，长度不限。例如："请问报告的主题和用途是什么？"'),
    options: z
        .array(z.string())
        .optional()
        .describe("可选的快速答案列表，供用户一键选择"),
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

type ClarifyParams = {
    question: string;
    options?: string[];
    /**
     * 内部 UI 协议字段，仅供 user_confirm 等系统级 UI 适配层使用。
     * 不作为 clarify_user 工具的输入暴露给 agent。
     */
    mode?: string;
    sid?: string; // 指示发送消息的Agent,所属SID.
};

const CLARIFY_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const createDefaultResponse = (): ClarifyOutput => ({
    user_response: "你自己随意确定吧。",
});

class UIClarify {
    private pendingClarifications = new Map<string, PendingEntry>();

    /**
     * 向 UI 发起一次澄清追问，等待用户回答后 resolve。
     * 仅依赖 prj（用于 notify 跨进程通道）与模块内部 Logger，
     * 不感知 IRunnerContext，跨进程细节全部收敛在本对象内。
     */
    async clarify(
        prj: IProjectContext,
        params: ClarifyParams,
    ): Promise<ClarifyOutput> {
        const uuid = randomUUID();
        const defaultResponse = createDefaultResponse();

        // Logger.info(
        //     `[Clarify] 创建追问，UUID: ${uuid}, 问题: ${params.question}`,
        // );
        // if (params.options) {
        //     Logger.info(`[Clarify] 提供选项: ${params.options.join(" | ")}`);
        // }

        // executor 同步执行，set 放在内部可避免 let + 非空断言
        const promise = new Promise<ClarifyOutput>((resolve, reject) => {
            this.pendingClarifications.set(uuid, { resolve, reject });
        });

        // 通知外部系统，携带问题、UUID 以及可选的选项
        try {
            const payload: {
                question: string;
                uuid: string;
                mode?: string;
                options?: string[];
                sid?: string;
            } = {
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
            this.pendingClarifications.delete(uuid);
            Logger.error(`[Clarify] 通知失败: ${error}`);
            return defaultResponse;
        }

        return pTimeout(promise, {
            milliseconds: CLARIFY_TIMEOUT_MS,
            fallback: () => {
                if (this.pendingClarifications.has(uuid)) {
                    this.pendingClarifications.delete(uuid);
                    Logger.error(`[Clarify] UUID ${uuid} 超时，返回默认值`);
                }
                return defaultResponse;
            },
        });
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
}

// 全局单例：供 clarify_user 工具与 confirm 适配层共享，不独立成模块
const UI_CLARIFY_KEY = Symbol.for("unigen.singleton.UI_clarify");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const UI_clarify: UIClarify = ((globalThis as any)[UI_CLARIFY_KEY] ??=
    new UIClarify());