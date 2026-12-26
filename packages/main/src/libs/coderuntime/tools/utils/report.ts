// packages/main/src/libs/coderuntime/tools/utils/report.ts
//
// `toModelOutput` 的通用实现。
//
// 三种策略：
//   - default：success / exit_code / duration / timed_out / cwd / command +
//     stdout / stderr 分段（供 bash / nodejs / python 使用）；
//   - utility：在 default 基础上附加 output_path / output_size / warnings
//     （供 ffmpeg 等有副产物的工具使用）；
//   - simple：仅 stdout（供 aria2 之类输出简单的工具使用）。
//
// 【为什么保留三种】
//   模型对「stdout / stderr 分段」和「单段 stdout」的吸收差异明显；
//   强行统一会造成 ffmpeg 的错误信息被淹没。策略由 spec 选择。
//
// 【为什么不用统一的 schema 校验】
//   toModelOutput 的输出是给模型看的文本，不是数据；用 zod 校验反而增加
//   tool 层负担。这里只做「按字段拼接」。

import type { RunCommandResult } from "./exec.js";

export interface ReportContext {
    cwd: string;
    /** 脚本文件路径（script-file 模式 / 持久化脚本）。 */
    scriptPath?: string;
    /** 输出文件路径（utility 模式）。 */
    outputPath?: string;
    outputSize?: number;
    /** 附带提示（不影响执行）。 */
    warnings?: string[];
    /** 错误时的额外提示（低层错误码映射）。 */
    errorHint?: string;
    /** 超时提示。 */
    timeoutHint?: string;
}

export type ReportMode = "default" | "utility" | "simple";

function header(result: RunCommandResult, ctx: ReportContext): string[] {
    const lines = [
        `success=${result.exit_code === 0}  exit_code=${result.exit_code}  duration_ms=${result.duration_ms}  timed_out=${result.timed_out}`,
        `cwd: ${ctx.cwd}`,
    ];
    if (ctx.scriptPath) {
        lines.push(`script: ${ctx.scriptPath}`);
    }
    if (ctx.outputPath) {
        lines.push(
            ctx.outputSize !== undefined
                ? `output: ${ctx.outputPath}（${ctx.outputSize} 字节）`
                : `output: ${ctx.outputPath}（未找到文件）`,
        );
    }
    if (ctx.warnings) {
        for (const w of ctx.warnings) lines.push(`提示：${w}`);
    }
    if (result.timed_out && ctx.timeoutHint) {
        lines.push(`⚠️ ${ctx.timeoutHint}`);
    }
    if (result.exit_code !== 0 && ctx.errorHint) {
        lines.push(`⚠️ ${ctx.errorHint}`);
    }
    lines.push(`command: ${result.command}`);
    return lines;
}

export function buildReport(
    mode: ReportMode,
    result: RunCommandResult,
    ctx: ReportContext,
): { type: "content"; value: Array<{ type: "text"; text: string }> } {
    let text: string;

    switch (mode) {
        case "simple": {
            const parts = [result.stdout.trim()];
            if (result.exit_code !== 0) parts.push(result.stderr.trim());
            if (ctx.scriptPath) parts.push(`script: ${ctx.scriptPath}`);
            text = parts.filter(Boolean).join("\n") || "（无输出）";
            break;
        }
        case "default":
        case "utility":
        default: {
            const lines = header(result, ctx);
            lines.push("--- stdout ---");
            lines.push(result.stdout || "（空）");
            lines.push("--- stderr ---");
            lines.push(result.stderr || "（空）");
            text = lines.join("\n");
            break;
        }
    }

    return {
        type: "content",
        value: [{ type: "text", text }],
    };
}