// packages/main/src/libs/toolspec/programmatic/ffmpeg.ts
//
// FFmpeg 程序预置 spec。
//
// 【多 executable 的典型用例】
//   ffmpeg 与 ffprobe 是两个独立可执行文件，但共享**同一份**归档与
//   布局（Jellyfin 构建把二者放同目录）。因此一个 spec 声明两个
//   executables；`probe_media` 用 `binaryRef: "ffprobe"` 指向 ffprobe；
//   `run_ffmpeg` 缺省用 `primaryExecutable`（= ffmpeg）。
//
// 【关于 npm mirror】
//   原 reg.ts 里把 npm mirror 作为中国区 fallback；但其 base 路径与
//   Jellyfin 归档路径拼接会得到错误的 URL，实际不会命中。这里只声明
//   Jellyfin 官方与镜像；如需 npm mirror 请新增"per-source path"结构。
//
// 【脚本化（面向 LLM）】
//   ffmpeg 的 CLI **不**接受文件作为「命令行本身」——它的输入是参数
//   数组，唯一"脚本化"的等价物是 shell 脚本。但本工具已经能直接收
//   `args` 数组并用 execa 执行，无需 shell → 保持直接传 `args`：
//     - 参数溯源可见（tool call 输入即完整参数）；
//     - 避免 shell 转义 / 引号地狱（AI 写 `bash -c` 易跑偏）；
//     - 不会引入额外脚本文件。
//   因此 spec 里**不**为 ffmpeg 增加 script-file 模式（与 blender/gimp
//   的脚本化诉求不同：后两者本来就需要写 Python / Scheme 决策逻辑）。
//
// 【提示（面向 LLM）精简】
//   - run_ffmpeg：去掉"接口就是 ffmpeg 语法"这类自明句；保留路径约定
//     + 覆盖策略 + 优先 probe_media 两条；
//   - probe_media：精简为"用 ffprobe 取结构化元数据，优先它"。
//
// 【PATH 注入约定】
//   run_ffmpeg / probe_media 自身不需要走 PATH；但 spec 声明了 `ffprobe`
//   的 binaryRef 会直接通过 `executables` 拿绝对路径（tool-factory
//   内部的 binaryRef 解析）。不依赖额外注入。

import type { ToolSpec } from "../types.js";

// ── 常量 ────────────────────────────────────────────────────────

const FFMPEG_JELLYFIN_BUILD = "8.1.3-2";
const FFMPEG_JELLYFIN_SERIES = "8.x";

const FFMPEG_DIST_BASE = {
    jellyfinOfficial: "https://repo.jellyfin.org/files/ffmpeg",
    jellyfinChina: "https://mirror4.nyist.edu.cn/jellyfin/files/ffmpeg",
} as const;

// ── 平台-架构 → 归档路径 ────────────────────────────────────────

const assets: Record<string, string> = {
    "win32-x64":
        `windows/${FFMPEG_JELLYFIN_SERIES}/${FFMPEG_JELLYFIN_BUILD}/win64/` +
        `jellyfin-ffmpeg_${FFMPEG_JELLYFIN_BUILD}_portable_win64-clang-gpl.zip`,
    "win32-arm64":
        `windows/${FFMPEG_JELLYFIN_SERIES}/${FFMPEG_JELLYFIN_BUILD}/winarm64/` +
        `jellyfin-ffmpeg_${FFMPEG_JELLYFIN_BUILD}_portable_winarm64-clang-gpl.zip`,
    "darwin-x64":
        `macos/${FFMPEG_JELLYFIN_SERIES}/${FFMPEG_JELLYFIN_BUILD}/x86_64/` +
        `jellyfin-ffmpeg_${FFMPEG_JELLYFIN_BUILD}_portable_mac64-gpl.tar.xz`,
    "darwin-arm64":
        `macos/${FFMPEG_JELLYFIN_SERIES}/${FFMPEG_JELLYFIN_BUILD}/arm64/` +
        `jellyfin-ffmpeg_${FFMPEG_JELLYFIN_BUILD}_portable_macarm64-gpl.tar.xz`,
    "linux-x64":
        `linux/${FFMPEG_JELLYFIN_SERIES}/${FFMPEG_JELLYFIN_BUILD}/amd64/` +
        `jellyfin-ffmpeg_${FFMPEG_JELLYFIN_BUILD}_portable_linux64-gpl.tar.xz`,
    "linux-arm64":
        `linux/${FFMPEG_JELLYFIN_SERIES}/${FFMPEG_JELLYFIN_BUILD}/arm64/` +
        `jellyfin-ffmpeg_${FFMPEG_JELLYFIN_BUILD}_portable_linuxarm64-gpl.tar.xz`,
};

export const ffmpegSpec: ToolSpec = {
    id: "ffmpeg",
    name: "FFmpeg",
    kind: "utility",
    tagline: "让 AI 处理音视频：转码、裁剪、抽帧、封装。",
    icon: "IconPhotoVideo",
    badge: "音视频",
    approximateDownloadMB: 70,
    testSnippet: "ffmpeg -version",

    install: {
        strategy: "download",
        primaryExecutable: "ffmpeg",
        executables: [
            {
                name: "ffmpeg",
                relativePath: {
                    win32: "ffmpeg.exe",
                    default: "ffmpeg",
                },
                locate: "fuzzy",
            },
            {
                name: "ffprobe",
                relativePath: {
                    win32: "ffprobe.exe",
                    default: "ffprobe",
                },
                locate: "fuzzy",
            },
        ],
        baseUrls: {
            official: [FFMPEG_DIST_BASE.jellyfinOfficial],
            china: [FFMPEG_DIST_BASE.jellyfinChina],
        },
        archivePath: assets,
        archiveExt: {
            win32: "zip",
            default: "tar.xz",
        },
        locate: "fuzzy",
        postExtract: "none",
    },

    detect: {
        binaryNames: {
            win32: ["ffmpeg.exe"],
            default: ["ffmpeg"],
        },
    },

    verify: { argv: ["-version"], timeoutMs: 15000, parser: "firstLine" },

    tools: [
        {
            name: "run_ffmpeg",
            description:
                "使用 ffmpeg 处理音视频：转码、裁剪、拼接、抽帧、提取/替换音轨、改分辨率/码率、封装转换、" +
                "滤镜等。**音视频执行工具**——音频/视频处理用本工具，不要用 bash 拼 ffmpeg。\n\n" +
                "**参数**：`args` 直接写 ffmpeg 参数（不含可执行文件本身）；先用 `probe_media` 看输入，再决定 " +
                "`args`（避免反复 `-i` 探查）。\n\n" +
                "**路径**：cwd 为项目根（有项目时）；相对路径基于项目解析。**覆盖**：默认 `fail`（输出已存在" +
                "时直接失败）；要覆盖显式传 `on_conflict: \"overwrite\"`（或在 args 里加 `-y`）。",
            inputSchema: {
                type: "object",
                required: ["args"],
                properties: {
                    args: {
                        type: "array",
                        items: { type: "string" },
                        description:
                            "ffmpeg 参数数组（不含可执行文件本身），按 ffmpeg 语法书写。",
                    },
                    on_conflict: {
                        type: "string",
                        enum: ["fail", "overwrite", "skip"],
                        default: "fail",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        description: "执行超时（毫秒），默认 10 分钟。",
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
                argvTemplate: ["${args}"],
                cwd: "project",
                stdin: "ignore",
                timeoutMs: 600000,
                allowNoProject: true,
                envProvider: "none",
            },
            output: { report: "utility" },
        },
        {
            name: "probe_media",
            description:
                "读取媒体文件元信息（时长、分辨率、编码、帧率、音轨/字幕轨）。**优先使用本工具**，而不是 " +
                "`run_ffmpeg -i <file>`——结构化 JSON 结果，便于决定 `run_ffmpeg` 参数。\n\n" +
                "基于 ffprobe；接受本地路径（相对项目根）与 http(s) / rtsp 等网络 URL。",
            inputSchema: {
                type: "object",
                required: ["path"],
                properties: {
                    path: {
                        type: "string",
                        description:
                            "媒体文件路径；相对项目根。也接受 http(s) / rtsp 等网络 URL。",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        description: "探查超时（毫秒），默认 30 秒。",
                    },
                },
                additionalProperties: true,
            },
            exec: {
                // 关键：必须用 ffprobe，而不是 ffmpeg。
                binaryRef: "ffprobe",
                mode: "direct",
                argvTemplate: [
                    "-hide_banner",
                    "-v",
                    "error",
                    "-show_format",
                    "-show_streams",
                    "-of",
                    "json",
                    "${input.path}",
                ],
                cwd: "project",
                stdin: "ignore",
                timeoutMs: 30000,
                allowNoProject: true,
                envProvider: "none",
            },
            output: { report: "simple" },
        },
    ],
};