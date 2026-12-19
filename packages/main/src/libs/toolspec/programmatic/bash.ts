// packages/main/src/libs/toolspec/programmatic/bash.ts
//
// Bash（Linux / macOS 系统 bash；Windows 用 MSYS2）程序预置 spec。
//
// 【关于 `allowNoProject`】
//   `run_bash` 是通用命令执行器，命令内容不依赖项目根；相对的“默认
//   cwd”才是项目根（`tool-factory.ts#cwdFromMode` 在无项目时退化为
//   `process.cwd()`）。因此 `allowNoProject: true`：无项目时仍可执行
//   `bash -lc "..."`（在 Windows 上即 MSYS2 `-c "..."`），有项目时
//   以项目根为默认 cwd。
//
//   之前此字段误写成 `false`（历史笔误，与 `python` / `nodejs` /
//   `ffmpeg` 不一致），会导致 `assertSandboxForProjectOnlyFields`
//   在无项目时直接拒绝 `run_bash`，用户看到 "当前未打开项目，无法
//   执行本工具"。本次修正。

import type { ToolSpec } from "../types.js";

// ── MSYS2 下载与镜像配置常量 ──────────────────────────────────────
//
// 这些常量与 `bash.runtime.ts` 的 HOOK 共享；放在此处而非 reg.ts。

const MSYS2_DIST_BASE = {
    official: [
        "https://repo.msys2.org/distrib/",
        "https://mirror.msys2.org/distrib/",
    ],
    china: [
        "https://mirrors.ustc.edu.cn/msys2/distrib/",
        "https://mirrors.tuna.tsinghua.edu.cn/msys2/distrib/",
        "https://mirrors.aliyun.com/msys2/distrib/",
        "https://mirrors.cloud.tencent.com/msys2/distrib/",
        "https://mirrors.huaweicloud.com/msys2/distrib/",
    ],
} as const;

/**
 * MSYS2 的 pacman 镜像列表（国内）。
 *
 * `$arch` / `$repo` 是 pacman 变量，写入文件后由 pacman 解析，不要在此
 * 做任何替换。
 */
export const MSYS2_MIRRORLIST_MSYS = `# /etc/pacman.d/mirrorlist.msys
# 国内镜像优先（pacman 按顺序尝试，第一个成功即使用）

## 中国大陆镜像（推荐优先使用）
Server = https://mirrors.ustc.edu.cn/msys2/msys/$arch/
Server = https://mirrors.tuna.tsinghua.edu.cn/msys2/msys/$arch/
Server = https://mirrors.aliyun.com/msys2/msys/$arch/
Server = https://mirrors.cloud.tencent.com/msys2/msys/$arch/
Server = https://mirror.nju.edu.cn/msys2/msys/$arch/
Server = https://mirrors.bfsu.edu.cn/msys2/msys/$arch/
Server = https://mirrors.qlu.edu.cn/msys2/msys/$arch/
Server = https://mirror.iscas.ac.cn/msys2/msys/$arch/

## 官方源（备用，连接失败时兜底）
# Server = https://mirror.msys2.org/msys/$arch/
# Server = https://repo.msys2.org/msys/$arch/
`;

export const MSYS2_MIRRORLIST_MINGW = `# /etc/pacman.d/mirrorlist.mingw
# 国内镜像优先（pacman 按顺序尝试，第一个成功即使用）

## 中国大陆镜像（推荐优先使用）
Server = https://mirrors.ustc.edu.cn/msys2/mingw/$repo/
Server = https://mirrors.tuna.tsinghua.edu.cn/msys2/mingw/$repo/
Server = https://mirrors.aliyun.com/msys2/mingw/$repo/
Server = https://mirrors.cloud.tencent.com/msys2/mingw/$repo/
Server = https://mirror.nju.edu.cn/msys2/mingw/$repo/
Server = https://mirrors.bfsu.edu.cn/msys2/mingw/$repo/
Server = https://mirrors.qlu.edu.cn/msys2/mingw/$repo/
Server = https://mirror.iscas.ac.cn/msys2/mingw/$repo/

## 官方源（备用，连接失败时兜底）
# Server = https://mirror.msys2.org/mingw/$repo/
# Server = https://repo.msys2.org/mingw/$repo/
`;

// ── Spec ────────────────────────────────────────────────────────

export const bashSpec: ToolSpec = {
    id: "bash",
    name: "Bash",
    kind: "language",
    tagline:
        process.platform === "win32"
            ? "通过 MSYS2 提供的 bash 接口操作本计算机。"
            : "暴露本机 bash 环境，允许 Agent 通过 bash 接口操作本计算机。",
    icon: "IconTerminal2",
    badge: "Shell",
    approximateDownloadMB: process.platform === "win32" ? 42 : 0,
    testSnippet: "bash --version",

    install: {
        strategy: "download",
        primaryExecutable: "bash",
        executables: [
            {
                name: "bash",
                relativePath: {
                    win32: "msys2_shell.cmd",
                    default: "bash",
                },
                locate: "fuzzy",
            },
        ],
        baseUrls: {
            official: [
                ...MSYS2_DIST_BASE.official,
            ],
            china: [
                ...MSYS2_DIST_BASE.china,
            ],
        },
        archivePath: {
            "win32-x64": "msys2-x86_64-latest.tar.xz",
            "win32-ia32": "msys2-i686-latest.tar.xz",
        },
        archiveExt: { default: "tar.xz" },
        locate: "fuzzy",
        postExtract: "msys2-mirror",
    },

    detect: {
        binaryNames: {
            win32: ["msys2_shell.cmd"],
            default: ["bash"],
        },
    },

    verify: { argv: ["--version"], timeoutMs: 30000, parser: "firstLine" },

    tools: [
        {
            name: "run_bash",
            description:
                "在本机 bash 中执行命令。通用命令执行器，但**工具选择上作为兜底，不是首选**。\n\n" +
                "**选择规则**：有专门工具能完成的任务（文件读写、搜索、HTTP、数据转换、图像/音视频、格式校验、包管理、数据库等）一律优先专门工具，不要用 bash 拼 `cat`/`sed`/`awk`/`find` 或临时脚本替代。只有无专门工具、或任务本身就是 shell 命令（构建、测试、安装依赖、系统诊断）时才用本工具。\n\n" +
                "**脚本化**：复杂或多步逻辑应先写入脚本文件，再用本工具运行脚本，不要在 `command` 里拼长逻辑或内联脚本。\n\n" +
                "**路径**：命令在项目根执行；需切换目录用 `cd <dir> && ...`。**超时**：默认 5 分钟，按任务显式传 `timeout_ms`。",
            inputSchema: {
                type: "object",
                required: ["command"],
                properties: {
                    command: {
                        type: "string",
                        description:
                            "要执行的 bash 命令。仅在本工具确为合适选择时使用；复杂逻辑先写脚本再运行，不要用 bash 替代专门工具。",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        description: "执行超时（毫秒），默认 5 分钟。",
                    },
                    env: {
                        type: "object",
                        additionalProperties: { type: "string" },
                        description: "额外环境变量。不要传入密钥等敏感信息。",
                    },
                },
                additionalProperties: true,
            },
            exec: {
                mode: "direct",
                argvTemplate: ["-lc", "${input.command}"],
                cwd: "project",
                stdin: "ignore",
                timeoutMs: 300000,
                allowNoProject: true,
                envProvider: "none",
            },
            output: { report: "default" },
        },
    ],
};