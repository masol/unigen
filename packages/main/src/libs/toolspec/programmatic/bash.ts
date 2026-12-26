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
//
// 【PATH 注入 —— 让 bash 直接可用 npm / uv / ffmpeg 等】
//   bash 是本应用里的「调度器」：AI 可能用它 `npm install`、`uv pip`、
//   `ffmpeg -i` 等。这些二进制由 coderuntime 安装在**当前应用数据目录**
//   下，默认不在系统 PATH 里 → 直接 `command not found`。
//
//   解决：tool-factory 在每次 execute 时通过 `getReadyBinDirs` 把
//   已就绪工具主入口所在的目录**前置到 PATH**。因此 spec 侧无需做任何
//   额外动作 —— 仅在此注释里记录这一约定，避免后人误以为 bash 自带
//   特殊处理。
//
// 【提示（面向 LLM）】
//   - 文字精简：只保留模型真正需要的选择规则 + 脚本化建议 + 路径/超时
//     约束；不解释"通用命令执行器是什么"。
//   - 强调**优先用脚本文件**（write_file 落盘 → 传 script_path），与
//     blender / gimp / godot 对齐；内联 command 适合一次性短命令。
//   - 与其它内建工具的差异：bash 是直接可执行模式（`direct`），不能
//     接收 `script` / `script_path` 字段自动化改写 —— 因此「脚本化建议」
//     放在 description，引导 LLM 自己走 `write_file → bash <script>`。
//     这是保留 `direct` 模式的**有意**取舍：bash 的自由度就是直接跑
//     任意命令；增加 script 模式会与「run_bash 是兜底」定位冲突。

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
                "在本机 bash 中执行命令。**兜底工具**——有专门工具能做的（文件读写/搜索、HTTP、" +
                "数据转换、图像/音视频、格式校验、包管理、数据库等）一律用专门工具，不要用 bash 拼 " +
                "`cat`/`sed`/`awk`/`find` 或临时脚本替代；只有无专门工具、或任务本身就是 shell " +
                "命令（构建、测试、安装依赖、系统诊断）时才用本工具。\n\n" +
                "**优先用脚本**：先 write_file 把逻辑写到项目内脚本（如 `scripts/build.sh`），再 " +
                "`run_bash` `bash scripts/build.sh`；仅一次性短命令用 `command`。脚本文件保留在项目里，" +
                "便于审计 / 复跑。\n\n" +
                "**路径**：默认 cwd 为项目根；跨目录用 `cd <dir> && ...`。**超时**：默认 5 分钟，按需显式传 " +
                "`timeout_ms`。\n\n" +
                "**可用命令**：已启用的内置工具（node / npm / uv / python / ffmpeg / aria2 等）已自动加入 " +
                "PATH，可直接按裸名调用（如 `npm install`、`uv run`、`ffmpeg -i`）——无需绝对路径。",
            inputSchema: {
                type: "object",
                required: ["command"],
                properties: {
                    command: {
                        type: "string",
                        description:
                            "要执行的 bash 命令。复杂/多步逻辑先 write_file 写入脚本再运行本工具，不要用 bash 替代专门工具。",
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