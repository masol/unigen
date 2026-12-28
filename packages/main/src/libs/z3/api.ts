import type { Z3CheckOptions, Z3CheckResult } from './types.js';

/**
 * Z3 SMT 验证服务契约（wasm 版，基于 z3-solver）。
 *
 * LLM 维护带注释的 .smt2 文件（含符号声明、断言、check-sat）；
 * 本服务读取文件并用内置 z3 wasm 执行，返回 sat/unsat/unknown/error。
 */
export interface Z3Service {
    /**
     * 读取 filePath 并执行。
     * - 文件不存在 / 语法错误 / z3 异常均不抛异常，以 status='error' 返回。
     * - 多次调用可并行执行（内部模块池，上限见 Z3ManagerOptions.maxModules）；
     *   同一 z3 模块上的调用严格串行（z3-solver 约束）。
     */
    checkFile(filePath: string, options?: Z3CheckOptions): Promise<Z3CheckResult>;

    /**
     * 直接对 smt2 文本执行。
     */
    checkSmt2(content: string, options?: Z3CheckOptions): Promise<Z3CheckResult>;

    /**
     * 释放模块池内所有 z3-solver 内部 worker 线程；应在进程退出前调用一次。
     */
    shutdown(): Promise<void>;
}