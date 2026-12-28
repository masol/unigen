// packages/main/src/libs/z3/manager.ts
import { SerializedQueue } from '$libs/utils/async-queue.js';
import { readFile } from 'node:fs/promises';
import { init, killThreads } from 'z3-solver';
import type { Z3Service } from './api.js';
import type {
    Z3CheckOptions,
    Z3CheckResult,
    Z3Status,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_MODULES = 3;

type Z3SolverApi = Awaited<ReturnType<typeof init>>;

export interface Z3ManagerOptions {
    /**
     * 池内 z3 模块（init() 实例）数量上限，默认 3。
     *
     * 不建议按 CPU 核数取值：每个模块加载一份完整 wasm 堆与内部 worker，
     * 内存成倍增长；且低层 async API 每个模块同一时刻只能执行一个调用，
     * 并行度 = 模块数。LLM 工具场景的并发通常为 1~3，默认 3 已够用；
     * 确有高并发需求时显式传入，如 Math.min(os.cpus().length, 4)。
     */
    maxModules?: number;
}

interface PoolEntry {
    api: Z3SolverApi;
    /** 每模块一个串行队列：保证同一 module 上绝不并发调用 Z3 API。 */
    queue: SerializedQueue;
    /** 已入队（含执行中）的任务数；0 表示空闲。用于选取最空闲模块。 */
    tasks: number;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * 解析 eval_smtlib2_string 的输出为 Z3Status。
 *
 * status 取最后一个 sat/unsat/unknown 结果行（即最终求解状态；
 * 单 (check-sat) 脚本下与取第一条等价）。任何 (error "...") 都视为 error
 * （即使出现在已有结果之后），避免脚本后半段的错误被主结果掩盖。
 */
function parseStatus(output: string, error: string): Z3Status {
    if (error.trim().length > 0) return 'error';
    if (/\(\s*error\s+"/i.test(output)) return 'error';

    let status: Z3Status = 'unknown';
    for (const line of output.split(/\r?\n/)) {
        const t = line.trim();
        if (t === 'sat' || t === 'unsat' || t === 'unknown') status = t;
    }
    return status;
}

/**
 * 在脚本开头注入默认超时。
 *
 * z3 的 :timeout 单位是毫秒；文件内后续的 (set-option :timeout ...)
 * 会覆盖这里的默认值，因此无需解析文件内容。
 */
function injectTimeout(script: string, timeoutMs: number): string {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return script;
    return `(set-option :timeout ${Math.ceil(timeoutMs)})\n${script}`;
}

/**
 * Z3 SMT 服务实现（wasm 版，基于 z3-solver，模块池 + 每模块串行队列）。
 *
 * 并发模型（对应 z3-solver 文档约束）：
 *   - 低层 async API 不允许同一 module 并发调用（第二个会直接抛错），
 *     且长调用进行中不能对同一 module 调用同步 Z3 API。
 *     → 每个 PoolEntry 持有一个 SerializedQueue，context 的创建/销毁
 *       （mk_config / mk_context_rc / del_config 等同步 API）与
 *       eval_smtlib2_string 全部在该队列任务内执行，约束自动满足。
 *   - 不同 module 的队列互相独立，可以并行 → 池带来真实并行度，
 *     上限 maxModules；达到上限后新请求排到最空闲模块的队尾。
 *   - worker 由 z3-solver 自行管理，本类只管理 module 实例的生命周期，
 *     不维护 worker pool。
 *
 * 懒加载：池初始为空，首次 check 才 init() 第一个模块；后续请求在
 * 全部模块繁忙且未达上限时动态 init 新模块。
 *
 * 生命周期：shutdown() 置 closed，并对所有已建模块 killThreads
 * （Node 下 worker 会阻止进程退出，必须通过 appLife.beforeQuit 注册）；
 * shutdown 后到达的请求立即以 status='error' 返回，不会挂起。
 */
export class Z3Manager implements Z3Service {
    private readonly maxModules: number;
    private pool: PoolEntry[] = [];
    private creating: Promise<PoolEntry> | null = null;
    private closed = false;

    constructor(options: Z3ManagerOptions = {}) {
        this.maxModules = Math.max(
            1,
            Math.floor(options.maxModules ?? DEFAULT_MAX_MODULES),
        );
    }

    async checkFile(
        filePath: string,
        options: Z3CheckOptions = {},
    ): Promise<Z3CheckResult> {
        const started = Date.now();
        let content: string;
        try {
            content = await readFile(filePath, 'utf8');
        } catch (err) {
            return {
                status: 'error',
                output: '',
                error: `无法读取文件 ${filePath}: ${errorMessage(err)}`,
                durationMs: Date.now() - started,
            };
        }
        return this.runScript(content, options, started);
    }

    async checkSmt2(
        content: string,
        options: Z3CheckOptions = {},
    ): Promise<Z3CheckResult> {
        return this.runScript(content, options, Date.now());
    }

    private runScript(
        content: string,
        options: Z3CheckOptions,
        started: number,
    ): Promise<Z3CheckResult> {
        if (this.closed) {
            return Promise.resolve(this.closedResult(started));
        }

        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const normalized = content.replace(/^\uFEFF/, '');
        const script = injectTimeout(normalized, timeoutMs);

        return this.withModule(async (entry) => {
            // 双重检查：排队等待期间可能已 shutdown。
            if (this.closed) return this.closedResult(started);

            const { Z3 } = entry.api;
            const cfg = Z3.mk_config();
            const ctx = Z3.mk_context_rc(cfg);
            Z3.del_config(cfg);

            let output = '';
            let error = '';
            try {
                output = (await Z3.eval_smtlib2_string(ctx, script)) ?? '';
            } catch (err) {
                error = errorMessage(err);
            } finally {
                try { Z3.del_context(ctx); } catch { /* ignore */ }
            }

            return {
                status: parseStatus(output, error),
                output,
                error,
                durationMs: Date.now() - started,
            };
        }).catch((err) => ({
            status: 'error' as const,
            output: '',
            error: errorMessage(err),
            durationMs: Date.now() - started,
        }));
    }

    /**
     * 从池中取得一个模块并执行任务。
     *
     * 选取顺序：空闲模块 → 未达上限则动态 init（同一时刻只允许一个
     * 创建过程，避免并发 init 突破上限）→ 达上限则排队到最空闲模块。
     */
    private async withModule<T>(
        task: (entry: PoolEntry) => Promise<T>,
    ): Promise<T> {
        const entry = await this.acquire();
        entry.tasks++;
        try {
            return await entry.queue.add(() => task(entry));
        } finally {
            entry.tasks--;
        }
    }

    private async acquire(): Promise<PoolEntry> {
        for (; ;) {
            if (this.closed) {
                throw new Error('[Z3Manager] 已 shutdown，无法继续使用。');
            }

            const idle = this.pool.find((e) => e.tasks === 0);
            if (idle) return idle;

            if (this.pool.length >= this.maxModules) {
                return this.pool.reduce((a, b) => (b.tasks < a.tasks ? b : a));
            }

            if (!this.creating) {
                this.creating = this.createEntry().finally(() => {
                    this.creating = null;
                });
            }
            await this.creating;
            // 循环重估：新建模块可能已被其他请求占用，或池已达上限。
        }
    }

    private async createEntry(): Promise<PoolEntry> {
        const api = await init();
        if (this.closed) {
            // shutdown 发生在 init 期间：立即释放，不入池。
            killThreads(api.em).catch(() => undefined);
            throw new Error('[Z3Manager] 已 shutdown，无法继续使用。');
        }
        const entry: PoolEntry = { api, queue: new SerializedQueue(), tasks: 0 };
        this.pool.push(entry);
        return entry;
    }

    private closedResult(started: number): Z3CheckResult {
        return {
            status: 'error',
            output: '',
            error: '[Z3Manager] 已 shutdown，无法继续使用。',
            durationMs: Date.now() - started,
        };
    }

    /**
     * 释放所有池内模块的内部 worker 线程；进程退出前调用一次。
     *
     * 不调用 queue.clear()：clear 会把尚未开始任务的 promise 永久挂起
     * （其契约与 p-queue.clear() 一致），调用方会永远等待。改为先置
     * closed——排队任务启动时立即返回错误结果，绝不触碰已销毁的模块；
     * 正在执行的长调用由 killThreads 按 z3-solver 文档语义放弃
     * （pending promise 被 reject → 该请求收到 error 结果）。
     */
    async shutdown(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.creating = null;

        const entries = this.pool;
        this.pool = [];

        await Promise.allSettled(entries.map((e) => killThreads(e.api.em)));
    }
}

/**
 * 工厂函数（非接口方法）：创建 Z3 服务实例，供启动编排注入 appLife。
 *
 * 用法：
 *   const z3 = createZ3Manager();          // 或 createZ3Manager({ maxModules: 3 })
 *   appLife.setZ3(z3);
 *   appLife.beforeQuit.tapPromise('z3', () => z3.shutdown());
 *
 * 注意：这里不调用 init()，池为空，wasm 在首次 check 时懒加载。
 */
export function createZ3Manager(options: Z3ManagerOptions = {}): Z3Manager {
    return new Z3Manager(options);
}