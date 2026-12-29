// packages/main/src/libs/z3/manager.ts
import { SerializedQueue } from '$libs/utils/async-queue.js';
import { readFile, stat } from 'node:fs/promises';
import { init, killThreads } from 'z3-solver';
import type { Z3Service } from './api.js';
import type {
    Z3CheckOptions,
    Z3CheckResult,
    Z3Status,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_MODULES = 3;
/**
 * 文件大小上限（字节），默认 32MB。
 *
 * 宽松取值：SMT-LIB2 典型文件为几百 KB~几 MB，32MB 已远超合理规模；
 * 同时远低于 Node.js 默认字符串/堆上限，能在 OOM 之前尽早拒绝。
 */
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

type Z3SolverApi = Awaited<ReturnType<typeof init>>;

// ----------------------------------------------------------------------------
// 进程级 z3 注册表（跨模块 / 跨 chunk 的进程级单例）
// ----------------------------------------------------------------------------

const Z3_GLOBAL_STATE_KEY = Symbol.for('unigen.singleton.z3GlobalState');

interface Z3GlobalState {
    /**
     * 本进程内所有池 entry 各自 `init()` 出来的**独立** z3 wasm 实例。
     * 供 `disposeGlobalZ3()` 在进程退出前统一 kill 内部 worker。
     */
    apis: Set<Z3SolverApi>;
    /**
     * `init()` 的串行链：同一时刻只允许一个 init 在执行。
     *
     * 并发 init 没有收益，且可能在同一批全局对象上竞争。串行化保证
     * 「每个 entry 各自独立 init」依序发生；初始化完成之后，各独立 wasm
     * 实例上的调用完全并行（见 acquireFreshApi 的并发前提说明）。
     */
    initChain: Promise<unknown>;
}

function getGlobalState(): Z3GlobalState {
    const holder = globalThis as unknown as Record<symbol, Z3GlobalState | undefined>;
    const existing = holder[Z3_GLOBAL_STATE_KEY];
    if (
        existing &&
        existing.apis instanceof Set &&
        typeof existing.initChain?.then === 'function'
    ) {
        return existing;
    }
    // 结构不符（旧版本残留在 globalThis 上的状态 / 被其它 chunk 写入）：
    // 重建，避免访问缺失字段。
    const fresh: Z3GlobalState = {
        apis: new Set(),
        initChain: Promise.resolve(),
    };
    holder[Z3_GLOBAL_STATE_KEY] = fresh;
    return fresh;
}

async function killApi(api: Z3SolverApi): Promise<void> {
    try {
        await killThreads(api.em);
    } catch {
        /* best-effort */
    }
}

/**
 * 创建一个**独立**的 z3 wasm 实例（每次 `init()` 一份独立 wasm 堆）。
 *
 * ⚠️ 并发安全的前提：每个池 entry 都必须持有自己的 api 实例。
 *
 * z3-solver 的低层 async API 通过 Asyncify 在 wasm 上执行，而 Asyncify
 * 状态（与 wasm 内存一样）是**按 wasm 实例**维护的。同一实例上若既有
 * async 调用正在挂起、又并发执行同步 API（mk_config / mk_context_rc）
 * 或另一个 async 调用，会破坏 Asyncify 状态机：
 *   - Emscripten 直接抛 "you can't execute multiple async functions at the
 *     same time; let the previous one finish first"；
 *   - 更危险的是，并发的同步 API 会在同一块 wasm 内存上写坏挂起调用的
 *     中间状态，导致 eval 读到乱码——实测表现为莫名其妙的
 *     "(error ... unexpected character)"，且可能解出被污染脚本的结果。
 *
 * 因此「每 entry 一个独立 api」是并行的必要条件；`init()` 串行化只是
 * 避免并发初始化期的竞争，完全不影响初始化完成后的并行度。
 *
 * 关于多次 init 的监听器：本模块的 entry 数量受 maxModules 限制、每个
 * entry 只 init 一次并长期复用，init 次数有界；早先「每次 check 都 init
 * 且不释放」才是 MaxListeners 累积的来源，此处不存在。
 */
async function acquireFreshApi(): Promise<Z3SolverApi> {
    const state = getGlobalState();

    const run = async (): Promise<Z3SolverApi> => {
        const api = await init();
        state.apis.add(api);
        return api;
    };

    // 链式串行：无论前一个 init 成败都继续下一个。
    const next = state.initChain.then(run, run);
    state.initChain = next.then(
        () => undefined,
        () => undefined,
    );
    return next;
}

/**
 * 释放本进程内所有已 `init()` 出来的 z3 wasm 实例的内部 worker 线程。
 *
 * **必须在进程退出前由启动编排调用一次**（在 `appLife.beforeQuit` 的 tap 里）。
 * 不 kill，Node 的 worker 线程会阻止进程退出。
 *
 * 与 `Z3Manager.shutdown()` 的分工：
 *  - `Z3Manager.shutdown()` 关闭该 manager 的池、拒绝后续请求，**不 kill**
 *    各个 wasm 实例——因为同一进程里可能有多个 `Z3Manager` 实例，各自持有
 *    独立 api 实例；
 *  - `disposeGlobalZ3()` 是进程级退出清理：统一 kill 注册表中所有实例。
 *
 * 幂等：重复调用安全（已清空集合再次调用为空操作）。
 */
export async function disposeGlobalZ3(): Promise<void> {
    const state = getGlobalState();
    const apis = [...state.apis];
    state.apis.clear();
    await Promise.allSettled(apis.map((api) => killApi(api)));
}

export interface Z3ManagerOptions {
    /**
     * 池内 z3 实例（独立 wasm 实例 + 独立 context）数量上限，默认 3。
     *
     * 并行度 = 池大小；每个 entry 持有自己的 wasm 实例与串行队列，不同
     * entry 的调用可真正并行。LLM 工具场景并发通常为 1~3，默认 3 够用。
     */
    maxModules?: number;
}

interface PoolEntry {
    api: Z3SolverApi;
    /** 每 entry 一个串行队列：同一 wasm 实例上的调用绝不并发
     *  （同一实例上，async 与同步 API 之间也互斥——Asyncify 状态共享）。 */
    queue: SerializedQueue;
    /** 已入队（含执行中）的任务数；0 表示空闲。用于选取最空闲 entry。 */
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
    // z3 的真实 error 输出是「独占行首的 `(error "...")`」。锚定行首后，
    // echo / 字符串常量里偶尔出现的 "(error " 字样不会再被误判成求解错误
    // （此前用 /\(\s*error\s+"/ 任意位置匹配，会误报这类正常输出）。
    if (/^\s*\(\s*error\b/im.test(output)) return 'error';

    let status: Z3Status = 'unknown';
    for (const line of output.split(/\r?\n/)) {
        const t = line.trim();
        if (t === 'sat' || t === 'unsat' || t === 'unknown') status = t;
    }
    return status;
}

/**
 * 归一超时值：非法（非有限数 / <=0）一律回落到默认值。
 *
 * ⚠️ 绝不能把非法值静默处理成「不注入 :timeout」：z3 对 `:timeout 0` 的
 * 解释是「不限时」，而脚本一旦挂住会永久占住一个池 entry（同一队列里
 * 排在其后的任务全部饿死），工具侧表现为永远 pending。
 */
function resolveTimeoutMs(timeoutMs: number | undefined): number {
    return timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_TIMEOUT_MS;
}

/**
 * 归一文件大小上限：非法（非有限数 / <=0）一律回落到默认值。
 * 与 resolveTimeoutMs 同构——把「未指定/非法」统一成明确的上限，
 * 避免因 undefined / NaN 导致检查失效（NaN 会让所有比较变 false，
 * 校验形同虚设）。
 */
function resolveMaxBytes(maxBytes: number | undefined): number {
    return maxBytes && Number.isFinite(maxBytes) && maxBytes > 0
        ? Math.floor(maxBytes)
        : DEFAULT_MAX_BYTES;
}

/**
 * 在脚本开头注入默认超时。
 *
 * z3 的 :timeout 单位是毫秒；文件内后续的 (set-option :timeout ...)
 * 会覆盖这里的默认值，因此无需解析文件内容。timeoutMs 已由
 * resolveTimeoutMs 归一为正数，这里不再做防御分支。
 */
function injectTimeout(script: string, timeoutMs: number): string {
    return `(set-option :timeout ${Math.ceil(timeoutMs)})\n${script}`;
}

/**
 * Z3 SMT 服务实现（wasm 版，基于 z3-solver，实例池 + 每 entry 串行队列）。
 *
 * 并发模型（对应 z3-solver / Emscripten Asyncify 约束）：
 *   - Asyncify 状态与 wasm 内存是**按 wasm 实例**的，同一实例同一时刻
 *     只能有一个操作（包括「async 挂起期间不得并发同步 API」）。
 *     → 每个 PoolEntry 持有**独立**的 Z3SolverApi（各自 init() 的 wasm
 *       实例），并配一个 SerializedQueue；context 的创建/销毁
 *       （mk_config / mk_context_rc / del_context 等同步 API）与
 *       eval_smtlib2_string 全部在该队列任务内执行，约束自动满足。
 *   - 不同 PoolEntry 有各自的 wasm 实例与队列，可以真正并行 → 池带来
 *     真实并行度，上限 maxModules；达到上限后新请求排到最空闲 entry 的
 *     队尾。
 *
 * 懒加载：池初始为空，首次 check 才 init 出第一个 entry；后续请求在全部
 * entry 繁忙且未达上限时动态 init 新 entry。
 *
 * 生命周期：
 *   - `shutdown()`：本 manager 关闭，置 closed，拒绝后续请求；**不 kill**
 *     各个 wasm 实例（同一进程可能有多个 manager 各自持有实例）。
 *   - `disposeGlobalZ3()`：进程退出前由启动编排调用一次，统一 kill 注册表
 *     中所有 wasm 实例的内部 worker。
 */
export class Z3Manager implements Z3Service {
    private readonly maxModules: number;
    private pool: PoolEntry[] = [];
    private creating: Promise<PoolEntry> | null = null;
    private closed = false;

    constructor(options: Z3ManagerOptions = {}) {
        // maxModules 归一：非有限数（NaN / ±Infinity）一律回落默认值。
        // 若不校验，Math.max(1, NaN) = NaN，`pool.length >= NaN` 恒为 false，
        // 并发请求会无限 init 新 wasm 实例（池上限失效、内存泄漏）。
        const raw = options.maxModules;
        const normalized = typeof raw === 'number' && Number.isFinite(raw)
            ? Math.floor(raw)
            : DEFAULT_MAX_MODULES;
        this.maxModules = Math.max(1, normalized);
    }

    async checkFile(
        filePath: string,
        options: Z3CheckOptions = {},
    ): Promise<Z3CheckResult> {
        const started = Date.now();
        const maxBytes = resolveMaxBytes(options.maxBytes);
        let content: string;
        try {
            // 先 stat 再决定是否 readFile：超限时直接拒绝，不把大文件
            // 读入内存（readFile 本身就可能把进程打爆）。
            const st = await stat(filePath);
            if (st.size > maxBytes) {
                return {
                    status: 'error',
                    output: '',
                    error: `文件 ${filePath} 大小 ${st.size} 字节，` +
                        `超过上限 ${maxBytes} 字节；请拆分或精简 .smt2 脚本。`,
                    durationMs: Date.now() - started,
                };
            }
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
        const started = Date.now();
        const maxBytes = resolveMaxBytes(options.maxBytes);
        // 文本已由调用方持有，只做长度校验（与 checkFile 对称）。
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > maxBytes) {
            return {
                status: 'error',
                output: '',
                error: `smt2 文本大小 ${bytes} 字节，超过上限 ${maxBytes} 字节；` +
                    `请拆分或精简 .smt2 脚本。`,
                durationMs: Date.now() - started,
            };
        }
        return this.runScript(content, options, started);
    }

    private runScript(
        content: string,
        options: Z3CheckOptions,
        started: number,
    ): Promise<Z3CheckResult> {
        if (this.closed) {
            return Promise.resolve(this.closedResult(started));
        }

        const timeoutMs = resolveTimeoutMs(options.timeoutMs);
        const normalized = content.replace(/^\uFEFF/, '');
        const script = injectTimeout(normalized, timeoutMs);

        return this.withModule(async (entry) => {
            // 双重检查：排队等待期间可能已 shutdown。
            if (this.closed) return this.closedResult(started);

            const { Z3 } = entry.api;
            // cfg 一经 mk_config 创建就必须 del_config——即使 mk_context_rc
            // 抛出（极端内存分配失败等），也要清理，避免 cfg 泄漏。
            // 用 IIFE + try/finally 把 cfg 的生命周期关进一个作用域；同时
            // 让 ctx 成为 const（避免 let + 未赋值分析的风险）。
            const ctx = (() => {
                const cfg = Z3.mk_config();
                try {
                    return Z3.mk_context_rc(cfg);
                } finally {
                    try { Z3.del_config(cfg); } catch { /* ignore */ }
                }
            })();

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
     * 从池中取得一个 entry 并执行任务。
     *
     * 占位（`tasks++`）在 `acquire()` 内部、**返回之前**完成：若像原先那样
     * 在 `await acquire()` 之后自增，会在 await 的微任务间隙里让并发的下一个
     * 请求也看到 `tasks === 0` → 两个请求落进同一条串行队列（结果仍正确，
     * 但池的并行度丢失）。
     */
    private async withModule<T>(
        task: (entry: PoolEntry) => Promise<T>,
    ): Promise<T> {
        const entry = await this.acquire(); // 已占位（tasks 已 +1）
        try {
            return await entry.queue.add(() => task(entry));
        } finally {
            entry.tasks--;
        }
    }

    /**
     * 选取并**占位**（tasks++）一个 entry。
     *
     * 选取顺序：空闲 entry → 未达上限则动态建（同一时刻只允许一个创建
     * 过程，避免并发创建突破上限）→ 达上限则排队到最空闲 entry。
     * 失败路径（closed / 创建失败）不占位，直接抛错。
     */
    private async acquire(): Promise<PoolEntry> {
        for (; ;) {
            if (this.closed) {
                throw new Error('[Z3Manager] 已 shutdown，无法继续使用。');
            }

            const idle = this.pool.find((e) => e.tasks === 0);
            if (idle) {
                idle.tasks++;
                return idle;
            }

            if (this.pool.length >= this.maxModules) {
                const leastBusy = this.pool.reduce((a, b) =>
                    (b.tasks < a.tasks ? b : a),
                );
                leastBusy.tasks++;
                return leastBusy;
            }

            if (!this.creating) {
                this.creating = this.createEntry().finally(() => {
                    this.creating = null;
                });
            }
            await this.creating;
            // 循环重估：新建 entry 可能已被其他请求占用，或池已达上限。
        }
    }

    private async createEntry(): Promise<PoolEntry> {
        const api = await acquireFreshApi();
        if (this.closed) {
            // shutdown 发生在 init 期间：该 wasm 实例尚未被任何 entry 使用，
            // 立刻 kill 并移出全局注册表，避免无主实例泄漏。
            // （其它 entry 的实例不受影响，各自独立。）
            getGlobalState().apis.delete(api);
            await killApi(api);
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
     * 关闭本 manager：置 closed、拒绝后续请求。
     *
     * **不调用 killThreads** —— 各个 wasm 实例的 worker 线程由进程退出前的
     * `disposeGlobalZ3()` 统一释放。本方法保留 `shutdown()` 的既有接口名
     * 以兼容启动编排（`appLife.beforeQuit` 已 tap 它）。
     *
     * 不调用 `queue.clear()`：clear 会把尚未开始任务的 promise 永久挂起
     * （其契约与 p-queue.clear() 一致），调用方会永远等待。改为先置
     * closed——排队任务启动时立即返回错误结果。
     */
    async shutdown(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.creating = null;
        // 不清空 pool：正在执行的 eval_smtlib2_string 需要 entry 存活；
        // closed 标志足以让新请求立即失败。
    }
}

/**
 * 工厂函数（非接口方法）：创建 Z3 服务实例，供启动编排注入 appLife。
 *
 * 用法（与既有编排一致，无需改动调用方）：
 *
 * ```ts
 * const z3 = createZ3Manager();          // 或 createZ3Manager({ maxModules: 3 })
 * appLife.setZ3(z3);
 * appLife.beforeQuit.tapPromise('z3', async () => {
 *     await z3.shutdown();       // 1. manager 级关闭（置 closed）
 *     await disposeGlobalZ3();   // 2. 进程级释放所有 wasm 实例的 worker
 * });
 * ```
 *
 * 注意：这里不调用 init()，各 wasm 实例在首次 check 时按需懒加载。
 */
export function createZ3Manager(options: Z3ManagerOptions = {}): Z3Manager {
    return new Z3Manager(options);
}