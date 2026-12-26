// packages/main/src/libs/toolspec/builtin-hooks.ts
//
// 内建工具的 hook 实现：集中在此处，不进 tool-factory。
//
// 当前两个典型 hook：
//   - aria2 的 `--header` 循环：把 input.headers（对象）展开为多个
//     `--header "k: v"` 参数（**不处理 checksum**：那由 argvTemplate 的
//     `${if:checksum}` 条件块负责，避免重复追加）；
//   - bash 的 Windows 分支：把 `bash -lc "<cmd>"` 改写成
//     `msys2_shell.cmd -defterm -no-start -here -msys2 -c "<cmd>"`，
//     **并给 `<cmd>` 前面拼 `export PATH=...;`** —— 绕开 MSYS2 的
//     `/etc/profile` 对外部 PATH 的清洗（详见 `bash.runtime.ts` 文件头）。
//
// 【MSYS2 的 PATH export 前缀 —— 本次新增】
//
//   Windows 上 `run_bash` 走 MSYS2 shell，`/etc/profile` 会把 execa
//   `env.PATH` 里的「非白名单目录」（含 `<userData>/runtime/code/...`）
//   洗掉 —— 用户实测 `which npm` 报 no npm in (/mingw64/bin:...且无我们
//   的目录)。
//
//   修法：在 `bashMsys2Rewrite` 钩子里**额外**做一次调用
//   `buildMsys2PathExportForRunBash()`（读 `appLife.coderuntime.
//   getReadyBinDirs()`，带 TTL），拿到「msys 风格 PATH 前缀 export
//   语句」 → 拼到 `command` 前 → 一起餵给 `msys2BuildCommandArgs` →
//   MSYS2 里的 `-c <cmd>` 就是 `export PATH='…':"$PATH"; <原 cmd>`。
//
//   不做前缀的判断（**保守**）：
//     - `getReadyBinDirs()` 无目录 → **不**拼（历史行为保持）；
//     - `getReadyBinDirs()` 拿不到 / <coderuntime> 未注入 → **不**拼；
//     - 无工具就绪时 → **不**拼。
//
//   可测：注释的 `buildMsysPathExportPrefix` 是纯函数（可单测）——
//   见 `bash.runtime.ts` 的 `__testing` 导出。

import {
    buildMsys2PathExportForRunBash,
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
 * bash：Windows 上把 `bash -lc "<cmd>"` 改写成 MSYS2 命令构造，**并追加
 * MSYS2 侧的 PATH export 前缀**（绕开 `/etc/profile` 的 PATH 清洗）。
 *
 * `command` 会成为 `msys2_shell.cmd … -c "<prefix><command>"` —— 前缀是
 * `export PATH='<msys dirs>':"$PATH"; ` 而 `<command>` **原样**保留（hook
 * 不做更多改写）。若 `buildMsys2PathExportForRunBash` 返回 undefined（若
 * 无就绪工具 / runtime 未注入）→ **不**拼前缀、**不**改写命令行（回退
 * 「原 command」，与历史行为一致）。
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

    // ── MSYS2 的 PATH export 前缀（**仅** MSYS2 路径） ──
    //
    // `/etc/profile` 会把外部 `env.PATH` 洗掉 → 光靠 execa 的 `env` 不行；
    // 必须在 bash 内一层（/etc/profile 之后）自己 `export PATH`。
    const exportPrefix = await buildMsys2PathExportForRunBash();
    const finalCommand = exportPrefix
        ? `${exportPrefix}${command}`
        : command;

    const rewritten = await msys2BuildCommandArgs(
        ctx.executable,
        finalCommand,
    );
    return rewritten ?? undefined;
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
    };
}