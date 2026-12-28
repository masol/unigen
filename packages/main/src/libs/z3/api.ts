import type { Z3CheckOptions, Z3CheckResult } from './types.js';

/**
 * Z3 SMT 验证服务契约。
 *
 * 新模型：LLM 维护带注释的 .smt2 文件（含符号声明、断言、check-sat）；
 * 本服务只负责读取文件并运行 z3，返回 satisfiable / 错误反馈。
 */
export interface Z3Service {
    /**
     * 读取 filePath 并用 z3 运行。
     * - 文件不存在 / 语法错误 / z3 不可用均不抛异常，以 status='error' 返回。
     */
    checkFile(filePath: string, options?: Z3CheckOptions): Promise<Z3CheckResult>;

    /**
     * 直接对 smt2 文本执行（内部写临时文件后运行 z3）。
     */
    checkSmt2(content: string, options?: Z3CheckOptions): Promise<Z3CheckResult>;

    shutdown(): Promise<void>;
}