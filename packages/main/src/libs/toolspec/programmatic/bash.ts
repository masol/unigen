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
// 【PATH 注入 —— 让 bash 直接可用 npm / uv / ffmpeg 等】
//   bash 是本应用里的「调度器」：AI 可能用它 `npm install`、`uv pip`、
//   `ffmpeg -i` 等。这些二进制由 coderuntime 安装在**当前应用数据目录**
//   下，默认不在系统 PATH 里 → 直接 `command not found`。
//
//   解决：
//     - execa `env` 里 `Path` 被 `runCommand` 层前置了 manager dirs
//       （`nodejs/bin`、`python/uv` 所在目录、`uv tool` 的 bin、…）；
//     - Windows 上看 `msys2_shell.cmd` 的源码：`-use-full-path` 这个开关
//       对应的就是 **`MSYS2_PATH_TYPE=inherit`** —— 它让 bash 内 `/etc/profile`
//       把**完整 Windows PATH** 从 `ORIGINAL_PATH` 合并回 bash PATH。
//       否则 `/etc/profile` 会按 `minimal` 把 PATH 洗成
//       `/mingw64/bin:/usr/local/bin:/usr/bin:/bin:/c/Windows/...`
//       （外部 env 里的 manager dirs 全丢 —— 正是此前 Windows 失败的
//       真正原因）。
//
//   因此本 spec 在 `exec.env` 里**内置**了 `MSYS2_PATH_TYPE: "inherit"`：
//     - **不影响 argv**（无需改 `msys2_shell.cmd` 的命令行结构，避开
//       cmd.exe 引号层）；
//     - Linux/macOS 无 MSYS2、`/etc/profile` 不认这个 env，**当不存在** →
//       完全无副作用；
//     - 用户若在 `input.env` 里显式传 `MSYS2_PATH_TYPE: minimal`（比如故意
//       要 minimal PATH），**会覆盖**我们的默认值 —— 那是用户主动意图。
//
//   ⚠️ 为什么**不**写成 `-use-full-path` argv：
//     - 那会往 `msys2_shell.cmd` 的 argv 里插一项 → 万一插错位置（比如
//       在 `-c "<cmd>"` 之后）会被 `SHELL_ARGS` 里的 `for /f` 吞掉；
//     - env 方式由 `msys2_shell.cmd` 的 `setlocal` **原样**透传 → bash →
//       `/etc/profile`，路径清晰、不碰 argv、几乎零风险。
//
// 【提示（面向 LLM）】
//   - 文字精简：只保留模型真正需要的选择规则 + 脚本化建议 + 路径/超时
//     约束 + 本机环境（占位符 `${sys.brief}`，由 `builtin-hooks.ts`
//     的 `resolveDescription` 调 `bash.runtime.ts#buildBashSystemBrief`
//     展开：OS / 架构 / 包管理器 / MSYS2 说明）；
//   - 强调**优先用脚本文件**（write_file 落盘 → 传脚本给 bash），与
//     blender / gimp / godot 对齐；内联 command 适合一次性短命令。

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
                "在当前机器上执行 shell 命令。**兜底工具** —— 专属工具能做的（文件/搜索、HTTP、数据转换、" +
                "图像/音视频、格式校验等）一律用专属工具，不要用 bash 拼 `cat`/`sed`/`awk`/`find` 或临时" +
                "脚本替代；只有任务本身就是 shell 命令（构建、测试、安装依赖、系统诊断）时才用本工具。\n\n" +
                "**本机环境**：${sys.brief}\n\n" +
                "**优先用脚本**：先把逻辑 write_file 到项目内脚本（如 `scripts/build.sh`），再 `run_bash` " +
                "运行它；仅一次性短命令用 `command`。\n\n" +
                "**路径 / 超时**：cwd 默认项目根；`timeout_ms` 默认 5 分钟。\n\n" +
                "**可用命令**：已启用的内置工具（node / npm / uv / python / ffmpeg / aria2 等）已加入 PATH，" +
                "可直接按裸名调用（如 `npm install`、`uv run`、`ffmpeg -i`）——无需绝对路径。",
            inputSchema: {
                type: "object",
                required: ["command"],
                properties: {
                    command: {
                        type: "string",
                        description:
                            "要执行的 bash 命令。复杂逻辑先 write_file 到脚本后再运行；不要用 bash 替代专属工具。",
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
                // ── MSYS2 的 PATH 继承（关键开关） ──
                //
                // 详见文件头注释「PATH 注入」。对应 `msys2_shell.cmd` 的
                // `-use-full-path` 参数（它们最终都是设 `MSYS2_PATH_TYPE=inherit`）：
                //   - `msys2_shell.cmd` 的 `setlocal` 会原样透传 env → bash →
                //     `/etc/profile` 读到 `MSYS2_PATH_TYPE=inherit` → 把
                //     `ORIGINAL_PATH`（含 `runCommand` 层 prepend 的 manager
                //     dirs）合并回 bash PATH；
                //   - 若**不**设（默认 minimal）：`/etc/profile` 把 PATH 洗成
                //     `/mingw64/bin:/usr/local/bin:/usr/bin:/bin:/c/Windows/...`
                //     → 外部 env 里的 manager dirs 全丢 → 此前 Windows 失败的
                //     真正原因。
                //
                // **不影响 argv**；走 env 途径避免 cmd.exe 引号层问题。
                // Linux/macOS 无 MSYS2，bash 忽略这个 env —— 无害。
                env: { MSYS2_PATH_TYPE: "inherit" },
                stdin: "ignore",
                timeoutMs: 300000,
                allowNoProject: true,
                envProvider: "none",
            },
            output: { report: "default" },
        },
    ],
};