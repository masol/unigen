// packages/main/src/libs/blueprint/runner/cmd.ts

import { parseCommandWithBody } from "$libs/blueprint/cmd-parse.js";
import { runExternalCmd } from "$libs/cmd/executor.js";
import { globalCmd } from "$libs/cmd/pool.js";
import { PrjDB } from '$libs/project/controllers/drizzle/index.js';
import { ProjectDbKeys } from '$libs/utils/db/dbkeys.js';
import { throwNotfound, throwPrecondition, throwUnprocessable } from '$libs/utils/err.js';
import { delay } from '$libs/utils/promise.js';
import type { IRunnerContext } from '$types/blueprint/context.js';
import { SpanStatusCode } from '@opentelemetry/api';
import Logger from 'electron-log/main.js';
import { getErrorMessage } from 'radashi';
import { HistoryService } from "../services/history/service.js";
import { TargetCmdService } from "../services/target-cmd/index.js";
import { BaseRunner, withSpan } from './base.js';
import { runCmd as doAIGC } from './commands/aigc/index.js';
import { runCmd as doExport } from './commands/export/runCmd.js';
import { runCmd as doKV } from './commands/kv.js';
import { runCmd as doPlan } from './commands/plan/index.js';
import { runCmd as doPreprism } from './commands/preprism.js';
import { runCmd as doPrism } from './commands/prism.js';
import { runCmd as doRun } from './commands/run.js';

// 命令执行器。解析命令字符串并加以执行。
export class CmdRunner extends BaseRunner {
    // 运行时挂着的是"最近一次执行"的 Promise。用它做并发互斥；
    // isRunning / waitFinish 只关系"是否存在"和"等待完成"，不关心值。
    #running: Promise<string> | null = null;

    get isRunning(): boolean {
        return this.#running !== null;
    }

    async waitFinish(): Promise<void> {
        const running = this.#running;
        if (running) {
            await running.catch(() => undefined);
        }
    }

    /**
     * 默认对话入口。
     *
     * 原 execute 的 else 分支抽出到这里，供两个地方复用：
     * 1. 用户输入本来就不是命令；
     * 2. 用户输入疑似命令，但没有命中 entry_xxx。
     */
    private async runDefault(ctx: IRunnerContext): Promise<string> {
        const prjdb: PrjDB = PrjDB.ensure(ctx.prj);
        const capId = prjdb.get<string>(ProjectDbKeys.entry_common);
        if (ctx.mode === "cmd") {
            ctx.setMode(null);
            ctx.cmd.body = ctx.cmd.orig;
            ctx.prj.notify('runcommand-noty', { type: "not-command", seq: ctx.seq, msgId: ctx.msgId, sessId: ctx.sessId });
        }
        if (!capId) {
            if (ctx.prj.agent) {
                return await this.runCap(ctx.prj.agent, ctx);
            }
            throwNotfound("版本错误？未发现Project的默认Agent.");
        }
        return await this.runCap(capId, ctx);
    }

    /**
     * 尝试执行 entry_xxx；未命中时回退到默认对话。
     *
     * 这样即使首行类似 // 的源码被误送入命令分遣，也不会因为 entry_// 不存在
     * 而直接抛 precondition；未知命令也会回退到默认对话。
     */
    private async runEntryOrFallback(ctx: IRunnerContext): Promise<string> {
        const kvKey4cap = `entry_${ctx.cmd.command ?? ''}`;
        const prjdb: PrjDB = PrjDB.ensure(ctx.prj);
        const capId = prjdb.get<string>(kvKey4cap);
        if (!capId) {
            return await this.runDefault(ctx);
        }
        return await this.runCap(capId, ctx);
    }

    /**
     * default 分支的执行顺序（外部命令目录优先于 entry_xxx）：
     *
     *   1. 项目级命令池（.meta/cmds/<dir>）；
     *   2. 全局命令池（resource / userData 下的 cmds）；
     *   3. entry_xxx 指向的能力；
     *   4. 项目默认 Agent。
     *
     * 命中外部命令时由 libs/cmd/executor 懒编译并以其 PACFunctor 执行，
     * 返回该命令 Agent 的最终 message；未命中（null）才继续回落。
     *
     * 注意：命中即执行——即便执行结果为空串也不再回落，避免"明明调用了命令
     * 却走了闲聊兜底"的语义混淆。
     */
    private async runExternalCmdOrFallback(ctx: IRunnerContext): Promise<string> {
        const name = ctx.cmd.command?.trim() ?? "";
        if (name) {
            const result = await runExternalCmd(name, ctx);
            if (result !== null) {
                return result;
            }
        }
        return await this.runEntryOrFallback(ctx);
    }

    /**
     * 分遣内部子命令。
     * 返回值约定：
     *   - `run` / `default`（入口 cap）：返回被调能力的最终 message；
     *   - 其他内部子命令（export / plan / prism / preprism / kv / aigc / test）：
     *     它们通过 notify/report 与用户交流，本层不透出 message，返回 ""。
     *     这样既保持既有通知通路不变，又为上层 flow.cmd 等调用者提供稳定语义。
     */
    private async dispatchCmds(ctx: IRunnerContext): Promise<string> {
        switch (ctx.cmd.command) {
            case 'export':
                return await doExport(ctx);
            case 'plan':
                await doPlan(ctx);
                return "";
            case 'prism':
                await doPrism(ctx);
                return "";
            case 'preprism':
                await doPreprism(ctx);
                return "";
            case 'run':
                return await doRun(ctx);
            case 'kv':
                await doKV(ctx);
                return "";
            case 'aigc':
                await doAIGC(ctx);
                return "";
            case 'test':
                await delay(10000, ctx.signal);
                return "";
            default:
                return await this.runExternalCmdOrFallback(ctx);
        }
    }

    /**
     * 执行命令并返回其最终 message。
     * 无文本结果时返回 ""。
     */
    async run(userInput: string, ctx: IRunnerContext, args?: Record<string, unknown>): Promise<string> {
        if (this.#running) {
            throwPrecondition("CmdRunner 实例不支持并发执行多个命令，请为每个命令创建独立实例。");
        }

        const running = this.execute(userInput, ctx, args);
        this.#running = running;
        try {
            return await running;
        } finally {
            if (this.#running === running) {
                this.#running = null;
            }
        }
    }

    // 命令构建完毕后，这里开始创建对应的服务--如果命令参数有指定。
    private async createSessionSrvs(ctx: IRunnerContext) {
        const targetCmd: string | undefined = ctx.cmd.args?.["target-helper"];
        if (targetCmd) {
            // 读取命令值。
            const cmd = (await globalCmd.get().findById(targetCmd)) || (await globalCmd.get().find(targetCmd));
            if (cmd) {
                const srv = new TargetCmdService(cmd);
                ctx.services.register(srv);
            } else {
                const msg = `设置操作目标为外援${targetCmd}，但是此外援无效。`
                // Logger.error(msg);
                throwUnprocessable(msg);
            }
        }

        const nohist = !!ctx.cmd.args?.["nohist"];
        const nofullhist = !!ctx.cmd.args?.["nofullhist"];
        if (nohist || nofullhist) {
            const srv = new HistoryService({
                nohist,
                nofullhist
            })
            ctx.services.register(srv);
        }
    }

    private async execute(userInput: string, ctx: IRunnerContext, args?: Record<string, unknown>): Promise<string> {
        const cmdInfo = parseCommandWithBody(userInput);
        ctx.cmd = cmdInfo;
        ctx.cmd.args = { ...ctx.cmd.args, ...args };

        try {
            await this.createSessionSrvs(ctx);
        } catch (e) {
            const errMsg = `创建会话级服务出错:${getErrorMessage(e)}`;
            Logger.error(errMsg);
            throwUnprocessable(errMsg);
        }

        return withSpan(`CmdRunner.run`, async (span) => {
            span.setAttribute("command.userInput", userInput);
            span.addEvent("task_started", { message: `开始分遣命令: ${ctx.cmd.command}` });
            try {
                if (cmdInfo.isCommand) {
                    return await this.dispatchCmds(ctx);
                }

                // 非命令输入完全不经过 dispatch，直接进入默认对话。
                return await this.runDefault(ctx);
            } catch (e) {
                span.addEvent("command_run_failed");
                const errMsg = getErrorMessage(e);
                span.setAttribute("command.errMessage", errMsg);
                Logger.error(`执行命令出错:`, errMsg);
                // 保持既有语义：错误仅记日志与 span，不向调用方抛出。返回空串。
                return "";
            } finally {
                span.setStatus({ code: SpanStatusCode.OK });
            }
        });
    }
}