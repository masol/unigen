// packages/main/src/libs/tooldb/tools/logic/z3check.ts
import { acquireProject } from "$libs/project/acquire.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { getZ3MainFileFromBasePath } from "$libs/z3/paths.js";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    file: z.string().optional().describe(
        "相对路径按项目根解析；绝对路径不限项目内。" +
        "缺省使用约定路径 <meta>/z3/main.smt2（目录名是 meta，" +
        "不是项目根 z3/，也不是隐藏目录 .meta）。",
    ),
    timeoutMs: z.number().int().positive().optional().describe(
        "本次执行超时（毫秒），默认 30000；" +
        "文件内 (set-option :timeout ...) 可覆盖此值。",
    ),
});

const outputSchema = z.object({
    status: z.enum(["sat", "unsat", "unknown", "error"]).describe(
        "sat=可满足；unsat=不可满足（存在逻辑冲突）；" +
        "unknown=超时或无法判定；error=语法或执行异常。" +
        "判定顺序：output 中任何独占行的 (error ...) → error（优先）；" +
        "否则取最后一个 (check-sat) 的结果行。" +
        "要同时验证多个场景时，请拆成多次调用（每次一个 check-sat），" +
        "或解读 output 里的完整结果序列。",
    ),
    output: z.string().describe(
        "z3 输出原文（check-sat 结果、model、unsat-core 等）；" +
        "脚本自身的 (error ...) 也在这里。",
    ),
    error: z.string().describe(
        "执行层错误（文件读取失败、调用异常等），正常为空串。" +
        "脚本内的 (error ...) 不写在这里，而在 output 里——" +
        "判断是否失败请看 status，别只看 error。",
    ),
    durationMs: z.number().describe("本次执行耗时（毫秒）。"),
    resolvedPath: z.string().describe(
        "本次实际读取的文件绝对路径。若与预期不一致（例如误把缺省路径写成" +
        "项目根 z3/main.smt2，实际为 <meta>/z3/main.smt2），可据此排查路径问题。",
    ),
});

export const z3CheckTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "z3_check",
    description:
        "用内置 z3 执行 .smt2 文件，返回判定结果。" +
        "\n- 文件即真相源：declare-const / declare-fun 符号声明、断言、" +
        "(check-sat)、(get-model) / (get-unsat-core) 都写进文件维护（可加注释）；" +
        "每次调用重新读取磁盘。" +
        "\n- 缺省文件为 <meta>/z3/main.smt2（目录名是 meta，不是项目根 z3/，" +
        "也不是隐藏目录 .meta）。" +
        "返回结果里的 resolvedPath 是实际读取的绝对路径，可与预期核对。" +
        "\n- 一个文件一次只放一个 (check-sat)：status 只报告最后一个结果 " +
        "（output 中任一独占行的 (error ...) 会优先被判为 error）；" +
        "完整输出序列在 output 里；多场景验证请拆成多个文件多次调用。" +
        "\n- unsat 是正常判定结果（约束冲突），不是失败；仅 status=error 才需要修脚本。",
    inputSchema,
    outputSchema,
    execute: async ({ file, timeoutMs }) => {
        const prj = acquireProject();
        const projectRoot = prj.path;
        const trimmed = file?.trim();

        const filePath = trimmed
            ? resolveFilePath(projectRoot, trimmed)
            : getZ3MainFileFromBasePath(projectRoot);

        const result = await appLife.z3.checkFile(filePath, {
            timeoutMs,
        });

        return {
            status: result.status,
            output: result.output,
            error: result.error,
            durationMs: result.durationMs,
            resolvedPath: filePath,
        };
    },
};

/**
 * 解析 z3 文件路径：绝对路径直接使用；相对路径按项目根解析。
 * 本工具只读不写，不限制文件必须位于项目内部。
 */
function resolveFilePath(projectRoot: string, file: string): string {
    return isAbsolute(file) ? resolve(file) : resolve(projectRoot, file);
}