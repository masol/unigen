import { PrjRunner } from '$libs/project/controllers/runner.js';
import { UI_clarify } from '$libs/utils/ui/clarify.js';
import type { ChatStreamEvent } from '$types/index.js';
import { interjectPayloadSchema, interjectResultSchema } from '$types/shared/api/interject.js';
import { RunnerParamSchema } from '$types/shared/api/runner.js';
import { os } from "@orpc/server";
import Logger from 'electron-log/main.js';
import { z } from 'zod';
import { RpcContext } from '../type.js';

const waitFinish = os
    .input(z.void())
    .output(z.void())
    .handler(async ({ context }) => {
        const ctx = context as RpcContext;
        const runner = PrjRunner.ensure(ctx.project);
        await runner.waitFinish();
    });

const hasRunning = os
    .input(z.void())
    .output(z.boolean())
    .handler(async ({ context }) => {
        const ctx = context as RpcContext;
        const runner = PrjRunner.ensure(ctx.project);
        return runner.hasRunning();
    });

const forceQuit = os
    .input(z.object({ timeoutMs: z.number().optional() }).optional())
    .output(z.boolean())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const runner = PrjRunner.ensure(ctx.project);
        return await runner.forceQuit(input?.timeoutMs);
    });

const clarify = os
    .input(z.object({
        uuid: z.string(),
        answer: z.string()
    }))
    .output(z.boolean())
    .handler(({ input }) => {
        if (input.answer) {
            return UI_clarify.resolve(input.uuid, input.answer);
        }
        return UI_clarify.reject(input.uuid, input.answer);
    });

/**
 * 插话（interject）。
 *
 * 语义：用户在一次 run 进行中，向**指定正在运行的 agent（traceId 标识）**
 * 追加一段"弱化的 user turn"，可以携带固定指令 / 自由正文 / 临时工具技能附件。
 *
 * 关键约定：
 *  - 定位走 `seqId` 反查 `#cmdRunners`，而不是信任 payload 里的 messageId；
 *  - 写入通过 ctx.setVar，key 由 `PrjRunner` 内心持有（INT_INTERJECT_VAR_KEY），
 *    避免与 PacRunState 内的队列双轨——context 是唯一入口，PacRunState 是唯一出口；
 *  - 若指定 seq 不在运行中，返回 `accepted: false`（不抛错）。
 *    为什么不抛错：客户端的 toast 文案里"该 run 已结束"是友好业务提示，不是 bug；
 *    抛 error 会让 orpc 框架打一条堆栈，反而噪音。
 */
const interject = os
    .input(interjectPayloadSchema)
    .output(interjectResultSchema)
    .handler(({ input, context }): { accepted: boolean } => {
        const ctx = context as RpcContext;
        const runner = PrjRunner.ensure(ctx.project);
        const accepted = runner.interject(input);
        Logger.debug(
            `[interject] seq=${input.seqId} trace=${input.traceId} -> accepted=${accepted}, ` +
            `content=${input.userContent.length}ch, ` +
            `tools=${input.tools.length}, skills=${input.skills.length}, ` +
            `files=${input.files.length}, fixed=${input.fixedCommands.join(",")}`,
        );
        return { accepted };
    });

const runCommand = os
    .input(RunnerParamSchema)
    .handler(async function* ({ input, context, signal }) {
        // @ts-expect-error 不写类型定义了。
        const externalSignal: AbortSignal | undefined = signal ?? (context as RpcContext)?.signal;
        const ctx = context as RpcContext;

        const controller = new AbortController();
        const innerSignal = controller.signal;

        const forwardAbort = () => {
            if (!controller.signal.aborted) controller.abort();
        };
        if (externalSignal) {
            if (externalSignal.aborted) forwardAbort();
            else externalSignal.addEventListener('abort', forwardAbort);
        }

        let externalListenerRemoved = false;
        const removeExternalListener = () => {
            if (externalListenerRemoved) return;
            externalListenerRemoved = true;
            externalSignal?.removeEventListener('abort', forwardAbort);
        };

        const project = PrjRunner.ensure(ctx.project);

        const queue: ChatStreamEvent[] = [];
        let resolveNext: (() => void) | null = null;

        const wakeup = () => {
            if (resolveNext) {
                const r = resolveNext;
                resolveNext = null;
                r();
            }
        };

        const onReport = (evt: ChatStreamEvent) => {
            queue.push(evt);
            wakeup();
        };

        let endNotified = false;
        const notifyEnd = (suc: boolean) => {
            if (endNotified) return;
            endNotified = true;
            try {
                ctx.project.notify('runcommand-end', { suc, seq: input.seq });
            } catch (e) {
                Logger.debug('notify runcommand-end failed:', e);
            }
        };

        if (innerSignal.aborted) {
            removeExternalListener();
            notifyEnd(false);
            return;
        }

        const state = {
            done: false,
            settled: 'pending' as 'pending' | 'fulfilled' | 'rejected',
            error: undefined as unknown,
        };

        const runPromise = Promise.resolve(project.runCommand(input, onReport, innerSignal))
            .then(() => {
                state.settled = 'fulfilled';
            })
            .catch((err) => {
                state.settled = 'rejected';
                state.error = err;
            })
            .finally(() => {
                state.done = true;
                wakeup();
            });

        const onAbort = () => wakeup();
        innerSignal.addEventListener('abort', onAbort);

        try {
            while (true) {
                if (queue.length > 0) {
                    yield queue.shift()!;
                    continue;
                }
                if (innerSignal.aborted) break;
                if (state.done) break;

                await new Promise<void>((resolve) => {
                    resolveNext = resolve;
                });
            }

            if (state.settled === 'rejected' && !innerSignal.aborted) {
                throw state.error;
            }
        } finally {
            const suc = !innerSignal.aborted && state.settled === 'fulfilled';
            if (state.settled === "pending" && !innerSignal.aborted) {
                controller.abort();
            }
            innerSignal.removeEventListener('abort', onAbort);
            removeExternalListener();
            resolveNext = null;
            await runPromise.catch(() => { });
            notifyEnd(suc);
            Logger.debug('quit runCommand successfully.', suc);
        }
    });

export default {
    waitFinish,
    runCommand,
    clarify,
    hasRunning,
    forceQuit,
    interject,
}