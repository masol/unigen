// packages/main/src/libs/tooldb/tools/z3/check.ts
import { acquireProject } from "$libs/project/acquire.js";
import { throwPrecondition } from "$libs/utils/err.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { getZ3MainFileFromBasePath } from "$libs/z3/paths.js";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    file: z.string().optional().describe(
        "相对项目根的 .smt2 文件路径；缺省使用约定路径 <meta>/z3/main.smt2。" +
        "文件内容由 LLM 自己维护（含符号声明 declare-const/declare-fun、断言 assert、check-sat 等）。",
    ),
    timeoutMs: z.number().int().positive().max(120000).optional().describe(
        "本次 z3 执行超时（毫秒），默认 30000。",
    ),
});

const outputSchema = z.object({
    status: z.enum(["sat", "unsat", "unknown", "error"]).describe(
        "z3 判定结果：sat=可满足，unsat=不可满足（存在逻辑冲突），" +
        "unknown=超时或无法判定，error=文件/语法/z3 可执行文件异常。",
    ),
    stdout: z.string().describe("z3 标准输出原文（含 model / unsat-core 等）。"),
    stderr: z.string().describe("z3 标准错误原文（为空则为空串）。"),
    exitCode: z.number().nullable().describe("z3 进程退出码；异常/超时为 null。"),
    durationMs: z.number().describe("本次执行耗时（毫秒）。"),
});

export const z3CheckTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "z3_check",
    description:
        "读取 LLM 维护的 .smt2 文件并运行 z3，返回 SMT 判定结果。" +
        "\n- 工作方式：文件即真相源。LLM 直接编辑 .smt2 文件（可带注释）维护符号声明、" +
        "事实/规则断言与 check-sat；每次调用本工具都会重新读取磁盘最新内容执行。" +
        "\n- 所有符号必须先用 declare-const / declare-fun 声明（z3 要求提前声明）；" +
        "未声明符号会被 z3 报错，按 stderr 修正文件即可。" +
        "\n- status='unsat' 表示当前断言集合不可满足（存在逻辑冲突）；" +
        "'sat' 表示可满足；'unknown' 表示超时/无法判定；'error' 表示语法或运行异常。" +
        "\n- 需要查看 model / unsat-core 时，在文件中写 (get-model) / (get-unsat-core)，" +
        "结果会出现在 stdout 中。",
    inputSchema,
    outputSchema,
    execute: async ({ file, timeoutMs }) => {
        const prj = acquireProject();
        const projectRoot = prj.path;
        const trimmed = file?.trim();

        const filePath = trimmed
            ? resolveInsideProject(projectRoot, trimmed)
            : getZ3MainFileFromBasePath(projectRoot);

        const result = await appLife.z3.checkFile(filePath, {
            timeoutMs,
        });

        return {
            status: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            durationMs: result.durationMs,
        };
    },
};

/**
 * 校验并解析项目内部的 z3 文件路径：
 * - 相对路径按项目根解析；
 * - 绝对路径也要求最终位于项目目录内（避免读取项目外任意文件）。
 */
function resolveInsideProject(
    projectRoot: string,
    file: string,
): string {
    const candidate = isAbsolute(file)
        ? resolve(file)
        : resolve(projectRoot, file);

    const rel = relative(projectRoot, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        throwPrecondition(`z3 文件路径必须位于项目内部: ${file}`);
    }

    return candidate;
}