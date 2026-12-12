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
                "在 bash shell 中执行命令。**这是 Agent 的通用本机命令执行工具**：" +
                "可以运行构建、测试、文件操作、系统命令等。" +
                "\n\n【路径约定】命令始终在项目根目录执行；相对路径基于项目解析。" +
                "需要切换目录时，请在命令中使用 `cd <dir> && ...`。" +
                "\n\n【超时建议】默认 5 分钟；强烈建议按任务规模显式传 timeout_ms。",
            inputSchema: {
                type: "object",
                required: ["command"],
                properties: {
                    command: {
                        type: "string",
                        description:
                            "要执行的 bash 命令。支持多行、管道、重定向等标准 bash 语法。",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        description: "执行超时（毫秒），默认 5 分钟。",
                    },
                    env: {
                        type: "object",
                        additionalProperties: { type: "string" },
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