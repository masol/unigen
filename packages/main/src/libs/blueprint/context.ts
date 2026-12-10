import { PrjDB } from '$libs/project/controllers/drizzle/index.js';
import { IProjectContext } from '$libs/project/type.js';
import { ProjectDbKeys } from '$libs/utils/db/dbkeys.js';
import type { CmdMode, CommandInfo, IRunnerContext } from '$types/blueprint/context.js';
import { ResolvedSettings } from '$types/blueprint/settings.js';
import type { ChatStreamEvent, RunnerParam } from '$types/index.js';
import Logger from 'electron-log/main.js';
import { getErrorMessage, isEmpty, isNumber, isPlainObject } from 'radashi';
import { loadFunctor } from './capability/index.js';
import { ICapaFunctor } from './capability/type.js';
import { SessionServices } from './services/manager.js';

let runSeq: number = -1;

export class RunnerContext implements IRunnerContext {
    readonly signal: AbortSignal;
    readonly prj: IProjectContext;
    readonly prjdb: PrjDB;
    readonly seq: number;
    // readonly store: Record<string, unknown> = {};
    readonly files: string[];
    readonly msgId: string;
    readonly sessId: string;
    readonly timestamp: number;
    readonly settings: Partial<ResolvedSettings>;
    readonly skills: string[];
    readonly tools: string[];
    readonly services: SessionServices;

    #varMap: Map<string, unknown> = new Map();
    #mode: CmdMode;
    #closed = false;

    get mode() {
        return this.#mode;
    }

    getVar(name: string): unknown | null {
        return this.#varMap.get(name);
    }
    setVar(name: string, value: unknown): void {
        this.#varMap.set(name, value);
    }

    private clear() {
        // 防止循环递归引用，无法GC.
        this.#varMap.clear();
    }

    cmd: CommandInfo = { isCommand: false, body: "", orig: "" };
    fnReport: ((evt: ChatStreamEvent) => void) | null = null;
    // #stack: Capability[] = [];

    private readonly abortController: AbortController | null;

    constructor(command: RunnerParam, prj: IProjectContext, signal?: AbortSignal | null) {
        this.files = command.files ?? [];
        this.msgId = command.msgId;
        this.sessId = command.sessId;
        this.#mode = (command.mode ?? null);
        this.timestamp = command.timestamp;
        if (isPlainObject(command.settings) && !isEmpty(command.settings)) {
            this.settings = command.settings
        } else {
            const prjdb = PrjDB.ensure(prj);
            this.settings = prjdb.get(ProjectDbKeys.chat_settings) ?? {}
        }
        // Logger.debug("chat settings=", JSON.stringify(this.settings, null, 2))
        this.tools = command.tools ?? [];
        this.skills = command.skills ?? [];

        if (!isNumber(command.seq)) {
            Logger.error("[RunnerContext] 传入了无效的调用序列号，未遵守新规范？")
        }

        this.seq = isNumber(command.seq) ? command.seq : runSeq--;
        this.prj = prj;
        this.prjdb = PrjDB.ensure(prj);

        // 初始化原生的 AbortController
        if (signal) {
            this.abortController = null;
            this.signal = signal;
        } else {
            const controller = new AbortController();
            this.abortController = controller;
            this.signal = controller.signal;
        }

        // 配置 electron-log 的作用域 (Scope)
        // 这样该工作流实例的所有日志都会自动带上 [workflow-id] 前缀，方便排查问题
        Logger.scope(`workflow-${this.prj.path}`);

        this.services = new SessionServices();
    }

    setMode(mode: CmdMode): void {
        this.#mode = mode;
    }

    // ==========================================
    // 🚦 状态检查点
    // ==========================================

    /** 快照检查点：判断当前工作流是否已经被终止 */
    get isAborted(): boolean {
        return this.signal.aborted;
    }

    /**
     * 内部或外部触发取消的方法（配合宿主环境使用）
     */
    triggerAbort(): void {
        if (this.abortController) {
            this.abortController.abort();
            this.warn(`Workflow execution was aborted.`);
        } else {
            this.warn(`Workflow execution want abort. but this runner controlled by outer.`);
        }
    }

    set(key: string, value: unknown): void {
        this.prjdb.set(key, value);
    }

    get<T>(key: string): T | null {
        return this.prjdb.get<T>(key);
    }

    remove(key: string): void {
        this.prjdb.remove(key);
    }

    loadFunctor(capaId: string): ICapaFunctor | null {
        return loadFunctor(this, capaId);
    }

    /**
     * 日志接口 (适配 electron-log) 
    // @deprecated
     * @param title 
     * @param detail 
     */
    notify(title: string, detail: string): void {
        // this.prj.notify("task_progess_report", `${title} : ${detail}`);
        Logger.silly(`${title} : ${detail}`);
    }

    report(evt: ChatStreamEvent): void {
        this.fnReport?.(evt);
    }

    info(message: string, ...args: unknown[]): void {
        Logger.info(message, ...args);
    }

    warn(message: string, ...args: unknown[]): void {
        Logger.warn(message, ...args);
    }

    error(message: string, ...args: unknown[]): void {
        Logger.error(message, ...args);
    }

    debug(message: string, ...args: unknown[]): void {
        Logger.debug(message, ...args);
    }

    // ==========================================
    // 🧹 生命周期
    // ==========================================

    /**
     * 释放会话级资源，防止内存泄漏。
     *
     * 仅在拥有该实例的宿主侧调用（调用方持有具体的 RunnerContext 类型，
     * 因此该方法不放在 IRunnerContext 接口上）。
     *
     * 步骤：
     *   1. 主动中止本实例自持的 AbortController（若存在且尚未中止），
     *      让仍在跑的下游任务尽快退出；
     *   2. 并发关闭所有会话服务；
     *   3. 清空临时变量、store 与外部回调引用。
     *
     * 幂等：重复调用是安全的。
     */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;

        try {
            // 只 abort 自己持有的 controller；外部传入的 signal 由其所有者管理。
            // if (this.abortController && !this.abortController.signal.aborted) {
            //     this.abortController.abort();
            // }
            await this.services.close();
        } catch (err) {
            Logger.error(`关闭会话级服务报错:${getErrorMessage(err)}`)
        } finally {
            this.fnReport = null;
            // for (const key of Object.keys(this.store)) {
            //     delete this.store[key];
            // }
            this.clear();
        }
    }
}