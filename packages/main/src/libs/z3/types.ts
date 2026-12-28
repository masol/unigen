export type Z3Status = 'sat' | 'unsat' | 'unknown' | 'error';

export interface Z3CheckOptions {
    /** 本次执行超时（毫秒）。缺省由实现决定（默认 30000）。 */
    timeoutMs?: number;
    /** 追加给 z3 CLI 的额外参数。 */
    extraArgs?: readonly string[];
}

export interface Z3CheckResult {
    status: Z3Status;
    stdout: string;
    stderr: string;
    exitCode: number | null;
    /** 实际执行的命令（便于排障 / 记录）。 */
    command: readonly string[];
    durationMs: number;
}