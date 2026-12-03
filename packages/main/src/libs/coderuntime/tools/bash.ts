// packages/main/src/libs/coderuntime/tools/bash.ts
//
// Bash 工具。
//
// 统一提供一个 bash 执行入口：
//   - Linux / macOS：系统 bash；
//   - Windows：MSYS2 提供的 POSIX 兼容 bash。
//
// 工具层只关心 `ReadyRuntime.executablePath`：若 basename 是
// `msys2_shell.cmd`，按 MSYS2 启动参数执行；否则按 `bash -lc` 执行。
// 这样引擎层与工具层职责清晰，且未来新增其它 bash 来源（例如 Git Bash）
// 时只需扩展此处的判断。
//
// 工具描述由 `catalog/bash.ts` 在注册时按平台与包管理器探测结果动态生成，
// 见 `buildBashDescription()`。`bashRunTool.description` 仅保留一份简短
// 基础文案，避免任何场景下出现跨平台混杂的误导信息。

import { stableConfig } from "$libs/store/stable.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { execa } from "execa";
import { z } from "zod";
import {
    buildMsys2ShellArgs,
    type PackageManagerInfo,
} from "../engines/bash.js";
import { codeRuntimeManager } from "../manager.js";
import {
    formatCommand,
    limitOutput,
    prepareRunContext,
} from "./shared.js";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 生成面向 Agent 的 bash 工具描述。
 *
 * 平台差异必须在这里收敛，而不是在运行时让 Agent 自行探测：
 *   - Windows：明确 Shell 是 MSYS2 bash，包管理器是 pacman，路径风格；
 *   - Linux / macOS：明确系统 bash，并给出实际探测到的包管理器命令。
 *
 * 统一强调“语法仍是标准 bash”，降低 Agent 的心智负担。
 */
export function buildBashDescription(options: {
    platform: NodeJS.Platform;
    packageManager: PackageManagerInfo | null;
}): string {
    const { platform, packageManager } = options;
    const shellLine = platform === "win32"
        ? "MSYS2 提供的 POSIX 兼容 bash（兼容标准 bash 语法）"
        : "系统 bash";
    const pathLine = platform === "win32"
        ? "可使用 POSIX 风格（如 `/c/Users/...`），也可使用相对于项目根目录的路径。"
        : "使用标准 POSIX 路径；相对路径基于项目根解析。";

    const packageManagerLines: string[] = [];
    if (packageManager) {
        packageManagerLines.push(`- 包管理器：${packageManager.name}`);
        packageManagerLines.push(
            `- 安装包：\`${packageManager.installCommand}\``,
        );
        if (packageManager.updateIndexCommand) {
            packageManagerLines.push(
                `- 更新包索引：\`${packageManager.updateIndexCommand}\``,
            );
        }
        if (packageManager.searchCommand) {
            packageManagerLines.push(
                `- 搜索包：\`${packageManager.searchCommand}\``,
            );
        }
    } else {
        packageManagerLines.push(
            "- 未检测到常见包管理器；请根据系统环境使用合适的安装方式。",
        );
    }

    return (
        "在 bash shell 中执行命令。**这是 Agent 的通用本机命令执行工具**：" +
        "可以运行构建、测试、文件操作、系统命令等。" +
        "\n\n【Shell 与平台】" +
        `\n- Shell：${shellLine}。` +
        `\n- 路径：${pathLine}` +
        "\n- 工作目录：命令始终在项目根目录执行；相对路径基于项目根解析。" +
        "\n  需要切换目录时，请在命令中使用 `cd <dir> && ...`。" +
        "\n\n【包管理器】" +
        "\n" + packageManagerLines.join("\n") +
        "\n\n【超时】" +
        "\n- 默认 5 分钟；强烈建议根据任务规模显式传 timeout_ms。" +
        "\n\n【返回结构】" +
        "\nsuccess / exit_code / stdout / stderr / timed_out / duration_ms / command / cwd / shell。" +
        "\n\n【安全】" +
        "本工具可直接操作本计算机。请仅执行可理解、可审查的命令；" +
        "高风险操作应拆分为小步并逐步确认结果。"
    );
}

const inputSchema = z.object({
    command: z
        .string()
        .min(1)
        .describe(
            "要执行的 bash 命令。支持多行、管道、重定向等标准 bash 语法。" +
            "命令在项目根目录执行；相对路径基于项目根解析。" +
            "需要切换目录时，请在命令中使用 `cd <dir> && ...`。",
        ),
    timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
            `执行超时（毫秒），默认 ${DEFAULT_TIMEOUT_MS}（5 分钟），无上限。` +
            "强烈建议根据任务规模显式传入，防止命令挂起。",
        ),
    env: z
        .record(z.string(), z.string())
        .optional()
        .describe("额外环境变量，会与主进程环境合并。"),
});

const outputSchema = z.object({
    success: z
        .boolean()
        .describe(
            "工具基础设施是否成功（shell 正常启动并结束）。" +
            "注意：命令本身以非零退出码结束仍视为 success=true；" +
            "exit_code 才是命令的语义结果。",
        ),
    exit_code: z
        .number()
        .int()
        .describe("命令退出码；-1 表示未正常启动。"),
    stdout: z.string(),
    stderr: z.string(),
    duration_ms: z.number().nonnegative(),
    command: z
        .string()
        .describe("实际执行的命令（仅展示 / 复现用，未做 shell 转义）。"),
    timed_out: z.boolean().describe("是否因超时被终止。"),
    cwd: z.string().describe("实际执行目录。"),
    shell: z
        .string()
        .describe("使用的 shell 描述，例如 `bash` 或 `msys2-bash`。"),
});

export type BashRunInput = z.infer<typeof inputSchema>;
export type BashRunOutput = z.infer<typeof outputSchema>;

export const bashRunTool: ToolDefinition<BashRunInput, BashRunOutput> = {
    name: "run_bash",
    description:
        "在 bash shell 中执行命令。**这是 Agent 的通用本机命令执行工具**：" +
        "可以运行构建、测试、文件操作、系统命令等。",
    inputSchema,
    outputSchema,
    execute: async (input) => {
        const cfg = stableConfig().get("codeRuntime");
        if (!cfg.engines?.bash?.enabled) {
            throw new Error(
                "Bash 运行时未启用，请先在设置中开启后再试。",
            );
        }

        const project = prepareRunContext("运行 bash 命令");
        const cwd = project.isProject ? project.cwd : process.cwd();

        const runtime = await codeRuntimeManager.assertReady("bash");
        const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;

        const msysArgs = await buildMsys2ShellArgs(
            runtime.executablePath,
            input.command,
        );
        const isMsys2 = msysArgs !== null;

        // `-l` 登录 shell：在 macOS GUI 启动的 Electron 中，登录 shell
        // 通常会加载 `/etc/profile` 与用户 profile，补齐 PATH；否则
        // 用户通过 brew / nvm 安装的工具可能不可见。
        const execArgs = msysArgs ?? ["-lc", input.command];

        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(input.env ?? {}),
        };

        const start = Date.now();
        const result = await execa(runtime.executablePath, execArgs, {
            cwd,
            env,
            timeout: timeoutMs,
            reject: false,
            windowsHide: true,
            // 与 ffmpeg 工具一致：忽略 stdin，避免交互式命令挂起。
            stdin: "ignore",
        });

        return {
            success: true,
            exit_code:
                typeof result.exitCode === "number" ? result.exitCode : -1,
            stdout: limitOutput(result.stdout ?? ""),
            stderr: limitOutput(result.stderr ?? ""),
            duration_ms: Date.now() - start,
            command: formatCommand(runtime.executablePath, execArgs),
            timed_out: result.timedOut === true,
            cwd,
            shell: isMsys2 ? "msys2-bash" : "bash",
        };
    },
    toModelOutput: ({ output }) => {
        const lines: string[] = [
            `success=${output.success}  exit_code=${output.exit_code}  duration_ms=${output.duration_ms}  timed_out=${output.timed_out}`,
            `cwd: ${output.cwd}`,
            `shell: ${output.shell}`,
        ];

        if (output.timed_out) {
            lines.push(
                "⚠️ 执行超时：可增大 timeout_ms、拆分任务，或检查命令是否阻塞。",
            );
        }

        if (output.shell === "msys2-bash") {
            lines.push("提示：当前为 MSYS2 提供的 POSIX 兼容 bash。");
        } else {
            lines.push("提示：当前为系统 bash。");
        }

        lines.push(`command: ${output.command}`);
        lines.push("--- stdout ---");
        lines.push(output.stdout || "（空）");
        lines.push("--- stderr ---");
        lines.push(output.stderr || "（空）");

        return {
            type: "content",
            value: [{ type: "text", text: lines.join("\n") }],
        };
    },
};