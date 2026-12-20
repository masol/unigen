// packages/main/src/libs/project/controllers/runner.ts

import { RunnerContext } from "$libs/blueprint/context.js";
import { CmdRunner } from "$libs/blueprint/runner/index.js";
import { dropProjectCmd, projectCmd } from "$libs/cmd/pool.js";
import { throwPrecondition } from "$libs/utils/err.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { ChatStreamEvent, RunnerParam } from "$types/index.js";
import type { ChatCommand } from "$types/shared/api/cmds.js";
import type { InterjectPayload } from "$types/shared/api/interject.js";
import Logger from "electron-log/main.js";
import pTimeout from "p-timeout";
import { getErrorMessage } from "radashi";
import type { IProjectContext } from "../type.js";
import { BaseProjectController } from "./base.js";
import { runnerContextTLS } from "./tls.js";

type ActiveCmd = {
    runner: CmdRunner;
    ctx: IRunnerContext;
};

/**
 * `ctx.setVar` 的键：
 *
 * 之所以要字符串常量：IRunnerContext.setVar/getVar 只接受 string，
 * 不能直接传 Symbol。前缀 `__interject_` 表示内部专用，避免与未来任何
 * 用户侧 setVar 撞名；同时集中定义在本文件，agent/execution.ts 反向
 * import 同一常量——单一真相，不会拼错。
 *
 * 该 key 下挂的值：`InterjectPayload[]`（长度不限的队列）。
 * 之所以用队列而不是单值：
 *  - 用户在 prepareStep 之间可能连发几次插话，用单值会互相覆盖；
 *  - 消费端每次都弹空，队列天然支持"积压后再一起喂给 LLM"。
 */
export const INTERJECT_CTX_VAR_KEY = "__interject_queue__" as const;

/** forceQuit 默认超时（毫秒）。 */
const FORCE_QUIT_DEFAULT_TIMEOUT_MS = 8_000 as const;

export class PrjRunner extends BaseProjectController {
    static readonly serviceKey = Symbol.for('project.controller.PrjRunner');
    #cmdRunners = new Map<number, ActiveCmd>();
    #unregisterBeforeQuit: (() => void) | null = null;

    constructor(ctx: IProjectContext) {
        super(ctx)
        this.#unregisterBeforeQuit = appLife.beforeQuit.tapPromise('PrjRunner', async () => {
            Logger.debug('[PrjRunner] 正在停止运行中的命令...');
            const active = Array.from(this.#cmdRunners.values());
            for (const { ctx } of active) {
                ctx.triggerAbort();
            }
            await Promise.all(active.map(({ runner }) => runner.waitFinish()));
            Logger.debug('[PrjRunner] 命令已停止。');
        });
    }

    isRunning(seq: number): boolean {
        return this.#cmdRunners.has(seq);
    }

    hasRunning(): boolean {
        return this.#cmdRunners.size > 0;
    }

    dispose(): void {
        this.#unregisterBeforeQuit?.();
        this.#unregisterBeforeQuit = null;
    }

    static ensure(ctx: IProjectContext): PrjRunner { return this.coreEnsure(this, ctx); }

    /**
     * 向指定 run 的指定 agent 投递一次插话。
     *
     * 定位：
     *  1. 用 `seqId` 反查 `#cmdRunners`，拿到该 run 的 `IRunnerContext`；
     *     - 找不到 → 该 run 已结束/不存在，返回 false；
     *  2. `messageId` 只做"是否属于当前 run"的粗校验（不必强一致），
     *     因为真正的归属边界是 traceId 命中的 agent 桶；
     *  3. `traceId` 直接用作 PacRunState.interjectQueues 的桶 key，
     *     由 execution.ts 的 prepareStep 侧消费。
     *
     * **本方法只做入队**，不做任何 UI 侧的通知 / 持久化：
     *  - 应用点（prepareStep）时机不确定，由 agent 侧日志体现；
     *  - 持久化不适用于插话内容（插话本身就是"临时"语义）。
     *
     * @returns true  已入队（哪怕当前 run 已接近结束，只要 ctx 还存在就接受；
     *                      后续 prepareStep 若未跑到，插话自然随 run 结束丢弃，
     *                      视为与"未提交"等价）；
     *          false 目标 seq 不在运行中。
     */
    interject(payload: InterjectPayload): boolean {
        const active = this.#cmdRunners.get(payload.seqId);
        if (!active) return false;
        const { ctx } = active;
        const raw = ctx.getVar(INTERJECT_CTX_VAR_KEY);
        const queue: InterjectPayload[] = Array.isArray(raw) ? raw : [];
        queue.push(payload);
        ctx.setVar(INTERJECT_CTX_VAR_KEY, queue);
        return true;
    }

    async waitFinish(timeoutMs: number = FORCE_QUIT_DEFAULT_TIMEOUT_MS): Promise<boolean> {
        const active = Array.from(this.#cmdRunners.values());
        if (active.length === 0) {
            return true;
        }
        try {
            await pTimeout(
                Promise.all(active.map(({ runner }) => runner.waitFinish())),
                {
                    milliseconds: timeoutMs,
                    message: `[PrjRunner] forceQuit: ${timeoutMs}ms 内未能结束全部命令`,
                },
            );
            Logger.info(`[PrjRunner] forceQuit: ${active.length} 个命令已结束`);
            return true;
        } catch (e) {
            Logger.error('[PrjRunner] forceQuit 超时或失败', e);
            return false;
        }
    }

    async forceQuit(timeoutMs: number = FORCE_QUIT_DEFAULT_TIMEOUT_MS): Promise<boolean> {
        const active = Array.from(this.#cmdRunners.values());
        if (active.length === 0) {
            return true;
        }

        for (const { ctx } of active) {
            try {
                ctx.triggerAbort();
            } catch (e) {
                Logger.error('[PrjRunner] forceQuit: triggerAbort failed', e);
            }
        }

        return await this.waitFinish(timeoutMs);
    }

    getCmd() {
        return projectCmd(this.ctx);
    }

    async getCommands(force = false): Promise<ChatCommand[]> {
        const cmd = this.getCmd();
        if (!cmd) return [];
        return cmd.getCommands(force);
    }

    async close(): Promise<void> {
        const ok = await this.forceQuit();
        if (!ok) {
            Logger.warn('[PrjRunner] close: forceQuit 超时，部分命令仍在后台收尾。');
        }
        dropProjectCmd(this.ctx.path);
    }

    async runCommand(command: RunnerParam, fnReport: ((evt: ChatStreamEvent) => void) | null, signal?: AbortSignal | null): Promise<void> {
        const ctx = new RunnerContext(command, this.ctx, signal);
        if (this.#cmdRunners.has(ctx.seq)) {
            throwPrecondition(`命令 seq=${ctx.seq} 已在执行中，不能重复启动同一 seq 的命令。`);
        }
        ctx.fnReport = fnReport;

        await runnerContextTLS.run(ctx, async () => {
            const runner = new CmdRunner();
            this.#cmdRunners.set(ctx.seq, { runner, ctx });
            try {
                await runner.run(command.msg, ctx)
            } catch (e) {
                const msg = getErrorMessage(e);
                if (fnReport) {
                    fnReport({
                        type: "message.error",
                        messageId: "",
                        error: msg
                    });
                }
            } finally {
                this.#cmdRunners.delete(ctx.seq);
                ctx.fnReport = null;
                // interject 队列随 run 结束一并丢弃：
                // 即使有残留，priject 侧也不会再拿到该 ctx（已出 Map），
                // 主动清一次只是顺手释放内存，不改变语义。
                try { ctx.setVar(INTERJECT_CTX_VAR_KEY, []); } catch { /* noop */ }
            }
        });
        await ctx.close();
    }
}