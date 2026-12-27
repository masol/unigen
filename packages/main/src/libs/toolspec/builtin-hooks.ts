// packages/main/src/libs/toolspec/builtin-hooks.ts
//
// 内建工具的 hook 实现：集中在此处，不进 tool-factory。
//
// 当前 hook：
//   - aria2 的 `--header` 循环：把 input.headers（对象）展开为多个
//     `--header "k: v"` 参数（**不处理 checksum**：那由 argvTemplate 的
//     `${if:checksum}` 条件块负责，避免重复追加）；
//   - bash 的 Windows 分支：把 `bash -lc "<cmd>"` 改写成
//     `msys2_shell.cmd -defterm -no-start -here -msys2 -c "<cmd>"` ——
//     **不动 argv 结构**；
//   - python / nodejs / ffmpeg 的错误提示：ModuleNotFoundError / EACCES /
//     ffmpeg args 顺序等；
//   - bash 的**描述展开**（本轮新增）：把 `run_bash.description` 中的
//     `${sys.brief}` 替换为 `bash.runtime.ts#buildBashSystemBrief()`
//     的输出 —— OS / 架构 / 包管理器 / MSYS2 说明。
//
// 【为什么 `resolveDescription` 走 hooks 而不硬编码在 tool-factory 里】
//   - `tool-factory` 只做「spec → ToolDefinition」的通用转换，不感知具体
//     工具；
//   - 环境简介的文案与 `bash.ts` 的 `${sys.brief}` 强绑定，应与 bash 的
//    其它 hook 内聚在 `builtin-hooks` / `bash.runtime` 里；
//   - 其它 spec 未写 `${sys.brief}` → 该 hook 是**完全无副作用**的透传。
//
// 【关于 MSYS2 的 PATH —— 已在 spec 里通过 env 解决】
//
//   上一轮曾在此处把 `export PATH='…':"$PATH"; <cmd>` 拼到 `command` 前
//   （绕开 `/etc/profile` 的 PATH 清洗）。那方案有**两处**失败：
//
//   1. `"$PATH"` 里内层那对 `"` 会让 cmd.exe 认为外层 `-c "…"` 的引号提前
//      结束 → 参数被割裂，命令被破坏 → 用户实测 "windows 依然不工作"；
//   2. 而正确的解法是**msys2_shell.cmd 自己给的 `-use-full-path` 开关**：
//      它对应的**只是** `set MSYS2_PATH_TYPE=inherit` 这一个 env →
//      bash 的 `/etc/profile` 读它 → 从 `ORIGINAL_PATH`（含 execa env 里
//      prepend 的 manager dirs）合并回 PATH。
//
//   最终方案见 `bash.ts` 的 `exec.env: { MSYS2_PATH_TYPE: "inherit" }`。
//   **本文件**回到只有「参数重写」这一件纯转换 —— 不掺任何 env hack。

import {
    buildBashSystemBrief,
    msys2BuildCommandArgs,
} from "./programmatic/bash.runtime.js";
import type {
    ToolExecContext,
    ToolFactoryHooks,
} from "./tool-factory.js";

/** aria2：`input.headers` → `--header "k: v"` 参数列表。 */
function aria2HeaderHook(
    toolName: string,
    input: Record<string, unknown>,
): string[] | undefined {
    if (toolName !== "aria2_download") return undefined;
    const headers = input.headers;
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
        return undefined;
    }
    const extra: string[] = [];
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
        if (typeof v !== "string") continue;
        extra.push("--header", `${k}: ${v}`);
    }
    return extra.length > 0 ? extra : undefined;
}

/**
 * bash：Windows 上把 `bash -lc "<cmd>"` 改写成 MSYS2 命令构造。
 *
 * **不再**在 command 前拼任何 export/PATH hack ——
 * PATH 继承现已由 `bash.ts` 的 `exec.env.MSYS2_PATH_TYPE = "inherit"`
 * 解决（见 `bash.ts` 文件头 + `bash.runtime.ts` 文件头）。
 */
async function bashMsys2Rewrite(
    toolName: string,
    input: Record<string, unknown>,
    _argv: readonly string[],
    ctx: ToolExecContext,
): Promise<string[] | undefined> {
    if (toolName !== "run_bash") return undefined;
    if (!ctx.isMsys2) return undefined;
    const command = typeof input.command === "string" ? input.command : "";
    if (!command) return undefined;
    const rewritten = await msys2BuildCommandArgs(ctx.executable, command);
    return rewritten ?? undefined;
}

/**
 * bash 的 `run_bash` description 展开：`${sys.brief}` → 本机环境简介。
 *
 * - 仅对 `toolName === "run_bash"` 生效；
 * - 描述中没有占位符 → **完全透传**（对所有其它 tool / spec 无副作用）；
 * - `buildBashSystemBrief()` 内部有 module 级缓存 + 包管理器 sync 缓存，
 *   多次 tool 创建（register / unregister）不会重复扫 PATH。
 */
function bashDescription(
    toolName: string,
    description: string,
): string {
    if (toolName !== "run_bash") return description;
    if (!description.includes("${sys.brief}")) return description;
    return description.replace(
        "${sys.brief}",
        buildBashSystemBrief(),
    );
}

/** nodejs：`Cannot find module` / `MODULE_NOT_FOUND` → 提示加 dependencies。 */
function nodejsErrorHint(
    toolName: string,
    _input: Record<string, unknown>,
    result: { exit_code: number; stdout: string; stderr: string },
): string[] | undefined {
    if (toolName !== "run_node") return undefined;
    if (result.exit_code === 0) return undefined;
    const hints: string[] = [];
    if (/Cannot find module|MODULE_NOT_FOUND/i.test(result.stderr)) {
        hints.push("疑似缺少模块：请把包名加入 dependencies 后重试。");
    }
    if (/\bEACCES\b|\bEPERM\b/.test(result.stderr)) {
        hints.push("疑似权限问题：请检查 cwd 与依赖安装目录的权限。");
    }
    return hints.length > 0 ? hints : undefined;
}

/** python：`ModuleNotFoundError` / `SyntaxError` 等提示。 */
function pythonErrorHint(
    toolName: string,
    _input: Record<string, unknown>,
    result: { exit_code: number; stdout: string; stderr: string },
): string[] | undefined {
    if (toolName !== "run_python") return undefined;
    if (result.exit_code === 0) return undefined;
    const hints: string[] = [];
    if (/ModuleNotFoundError|ImportError/.test(result.stderr)) {
        hints.push("疑似缺少模块：请把包名加入 dependencies 后重试。");
    }
    if (/SyntaxError|IndentationError/.test(result.stderr)) {
        hints.push("疑似语法错误：请先修改代码后再重试。");
    }
    if (/\bEACCES\b|\bEPERM\b|Permission denied/.test(result.stderr)) {
        hints.push("疑似权限问题：请检查 cwd 与 venv 目录的权限。");
    }
    return hints.length > 0 ? hints : undefined;
}

/** ffmpeg：output 已存在 / 参数顺序错误等提示。 */
function ffmpegErrorHint(
    toolName: string,
    _input: Record<string, unknown>,
    result: { exit_code: number; stdout: string; stderr: string },
): string[] | undefined {
    if (toolName !== "run_ffmpeg") return undefined;
    if (result.exit_code === 0) return undefined;
    const hints: string[] = [
        "ffmpeg 把进度与错误都写在 stderr，真正的失败原因通常在最后几行。",
        "请依次排查：参数顺序（-i 前作用于输入、后作用于输出）、" +
        "输入文件是否存在、输出文件是否已存在（需要覆盖时加 -y）、编码器名称是否正确。",
    ];
    if (/File .* already exists/i.test(result.stderr)) {
        hints.push("输出文件已存在：请显式加 -y（或传 on_conflict: \"overwrite\"）。");
    }
    return hints;
}

/**
 * 组装内建 hooks：单文件内聚各内建工具的行为差异。
 */
export function assembleBuiltinHooks(): ToolFactoryHooks {
    return {
        beforeExec: (toolName, input, _argv) => aria2HeaderHook(toolName, input),
        rewriteArgv: bashMsys2Rewrite,
        postExecHints: (toolName, input, result) => {
            const hints: string[] = [];
            hints.push(...(nodejsErrorHint(toolName, input, result) ?? []));
            hints.push(...(pythonErrorHint(toolName, input, result) ?? []));
            hints.push(...(ffmpegErrorHint(toolName, input, result) ?? []));
            return hints.length > 0 ? hints : undefined;
        },
        resolveDescription: bashDescription,
    };
}