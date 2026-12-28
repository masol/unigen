import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Z3Service } from './api.js';
import type {
    Z3CheckOptions,
    Z3CheckResult,
    Z3Status,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;

interface ProcessResult {
    stdout: string;
    stderr: string;
    exitCode: number | null;
    timedOut: boolean;
}

/**
 * 解析 z3 可执行文件路径。
 *
 * 优先级：
 *   1. 环境变量 `UNIGEN_Z3_BIN`（完整路径或命令名）；
 *   2. 默认命令名 `z3`（由系统 PATH 解析）。
 *
 * 若将来需要随应用打包 z3 二进制，可在这里改为资源目录路径。
 */
function resolveZ3Binary(): string {
    return process.env.UNIGEN_Z3_BIN?.trim() || 'z3';
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function buildArgs(
    filePath: string,
    options: Z3CheckOptions,
): string[] {
    const args: string[] = [];

    if (options.timeoutMs && options.timeoutMs > 0) {
        // z3 的 -T 参数单位是秒；向上取整，最小 1 秒。
        args.push(`-T:${Math.max(1, Math.ceil(options.timeoutMs / 1000))}`);
    }

    if (options.extraArgs?.length) {
        args.push(...options.extraArgs);
    }

    args.push('-smt2', filePath);
    return args;
}

function runProcess(
    bin: string,
    args: readonly string[],
    timeoutMs: number,
): Promise<ProcessResult> {
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(bin, [...args], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
        } catch (error) {
            reject(error);
            return;
        }

        let stdout = '';
        let stderr = '';
        let timedOut = false;

        const timer =
            timeoutMs > 0
                ? setTimeout(() => {
                    timedOut = true;
                    try {
                        child.kill('SIGKILL');
                    } catch {
                        /* ignore */
                    }
                }, timeoutMs)
                : null;

        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            stdout += chunk;
        });
        child.stderr?.on('data', (chunk: string) => {
            stderr += chunk;
        });

        child.on('error', (err) => {
            if (timer) clearTimeout(timer);
            reject(err);
        });

        child.on('close', (code) => {
            if (timer) clearTimeout(timer);
            resolve({
                stdout,
                stderr,
                exitCode: code,
                timedOut,
            });
        });
    });
}

function parseStatus(proc: ProcessResult): Z3Status {
    if (proc.timedOut) return 'unknown';

    const combined = `${proc.stdout}\n${proc.stderr}`;
    if (/\(error\b/i.test(combined)) return 'error';

    if (proc.exitCode !== 0 && proc.exitCode !== null) {
        return 'error';
    }

    const lines = proc.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    for (const line of lines) {
        if (line === 'unsat') return 'unsat';
        if (line === 'sat') return 'sat';
        if (line === 'unknown') return 'unknown';
    }

    return 'unknown';
}

/**
 * Z3 SMT 服务实现。
 *
 * 实现方式：通过 child_process 调用 z3 CLI（`z3 [-T:n] -smt2 <file>`）。
 * 选择 CLI 而非 WASM 编程 API 的原因：z3 原生完整支持 SMT-LIB2 文本
 * 与 check-sat / get-model / get-unsat-core 指令，且无需把 SMT-LIB2 文本
 * 翻译成 AST。
 *
 * 若后续改为 WASM（如 z3-solver）或需要从 resources 取二进制，只需改
 * 本文件，接口不变。
 */
export class Z3Manager implements Z3Service {
    async checkFile(
        filePath: string,
        options: Z3CheckOptions = {},
    ): Promise<Z3CheckResult> {
        const started = Date.now();
        const bin = resolveZ3Binary();
        const args = buildArgs(filePath, options);
        const command = [bin, ...args];
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

        try {
            const proc = await runProcess(bin, args, timeoutMs);

            return {
                status: parseStatus(proc),
                stdout: proc.stdout,
                stderr: proc.stderr,
                exitCode: proc.exitCode,
                command,
                durationMs: Date.now() - started,
            };
        } catch (error) {
            return {
                status: 'error',
                stdout: '',
                stderr: errorMessage(error),
                exitCode: null,
                command,
                durationMs: Date.now() - started,
            };
        }
    }

    async checkSmt2(
        content: string,
        options: Z3CheckOptions = {},
    ): Promise<Z3CheckResult> {
        const dir = await mkdtemp(join(tmpdir(), 'unigen-z3-'));
        const file = join(dir, 'input.smt2');

        try {
            await writeFile(file, content, 'utf8');
            return await this.checkFile(file, options);
        } finally {
            await rm(dir, { recursive: true, force: true }).catch(
                () => undefined,
            );
        }
    }

    async shutdown(): Promise<void> {
        // 每次 check 都是独立短进程，无长驻资源需要释放。
    }
}