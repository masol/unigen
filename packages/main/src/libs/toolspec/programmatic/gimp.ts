// packages/main/src/libs/toolspec/programmatic/gimp.ts
//
// GIMP 程序预置 spec。
//
// 平台差异：
//   - Windows：官方只提供 setup.exe，走安装器流程（显示界面 → 探测路径）；
//     由 `postExtract: "gimp-windows-installer"` 触发；
//   - Linux：AppImage，单文件可执行；Pipeline 的 AppImage 分支直接 chmod；
//   - macOS：dmg 暂不自动处理，系统已安装 GIMP 时由 detect 兜底。
//
// 工具执行：
//   - 默认 `-i`（无头） + `-b` Script-Fu 批处理；
//   - 实际脚本路径通过 `(load "...")` 注入；
//   - script 字符串会写入项目内 `.unigen/scripts/` 并保留。
//
// 【提示（面向 LLM）】
//   3 段：脚本优先（强约束）/ 输出&参数 / headless 开关。

import type { ToolSpec } from "../types.js";

const GIMP_VERSION = "3.2.8";
const GIMP_SERIES = "v3.2";

const GIMP_DIST_BASE = {
    official: [`https://download.gimp.org/gimp/${GIMP_SERIES}`],
    china: [
        `https://mirrors.aliyun.com/gimp/gimp/${GIMP_SERIES}`,
        `https://mirror.nju.edu.cn/gimp/gimp/${GIMP_SERIES}`,
        `https://mirrors.ustc.edu.cn/gimp/${GIMP_SERIES}`,
    ],
} as const;

const ASSETS: Record<string, string> = {
    // Windows 的 setup.exe 同时服务 x86 / arm64；用 `win32` 兜底所有
    // Windows 架构，避免按 arch 重复维护同一 URL。
    win32: `windows/gimp-${GIMP_VERSION}-setup.exe`,
    "linux-x64": `linux/GIMP-${GIMP_VERSION}-x86_64.AppImage`,
    "linux-arm64": `linux/GIMP-${GIMP_VERSION}-aarch64.AppImage`,
};

export const gimpSpec: ToolSpec = {
    id: "gimp",
    name: "GIMP",
    kind: "utility",
    tagline: "GNU 图像处理程序；Windows 首次启用会运行安装程序。",
    icon: "IconPhoto",
    badge: "图像",
    approximateDownloadMB: 300,
    testSnippet: "gimp --version",

    install: {
        strategy: "download",
        primaryExecutable: "gimp",
        executables: [
            {
                name: "gimp",
                relativePath: {
                    win32: "bin/gimp-3.2.exe",
                    "linux-x64": `GIMP-${GIMP_VERSION}-x86_64.AppImage`,
                    "linux-arm64": `GIMP-${GIMP_VERSION}-aarch64.AppImage`,
                    darwin: "gimp",
                    default: "gimp",
                },
                locate: "none",
            },
        ],
        baseUrls: {
            official: [...GIMP_DIST_BASE.official],
            china: [...GIMP_DIST_BASE.china],
        },
        archivePath: ASSETS,
        locate: "none",
        postExtract: "gimp-windows-installer",
    },

    detect: {
        binaryNames: {
            win32: [
                "gimp-console-3.2.exe",
                "gimp-console-3.0.exe",
                "gimp-3.2.exe",
                "gimp-3.0.exe",
                "gimp.exe",
            ],
            darwin: ["gimp"],
            default: ["gimp"],
        },
        extraDirs: [
            "C:\\Program Files\\GIMP 3\\bin",
            "C:\\Program Files\\GIMP 3.2\\bin",
            "C:\\Program Files (x86)\\GIMP 3\\bin",
            "/Applications/GIMP.app/Contents/MacOS",
        ],
    },

    verify: { argv: ["--version"], timeoutMs: 30000, parser: "firstLine" },

    tools: [
        {
            name: "run_gimp",
            description:
                "通过 Script-Fu 批量控制 GIMP。**默认无头（-i）**。\n\n" +
                "**脚本优先（强制）**：先 write_file 把 Script-Fu 写到项目内文件，再传 `script_path`；" +
                "仅一次性短脚本用 `script`（工具会写入项目 `.unigen/scripts/` 并保留）。\n\n" +
                "**输出 / 参数**：输出路径由脚本控制（如 `gimp-file-save` / `file-png-save`）；" +
                "`args` 放在 GIMP CLI 参数最前（极少用）。\n\n" +
                "**开关**：`headless: false` 关闭 `-i` 打开 GUI（通常仅调试）。",
            inputSchema: {
                type: "object",
                properties: {
                    script_path: {
                        type: "string",
                        description:
                            "项目根下的相对路径 Script-Fu 脚本；与 `script` 二选一，**优先**。",
                    },
                    script: {
                        type: "string",
                        description:
                            "内联 Script-Fu 脚本；与 `script_path` 二选一。若提供，会写入项目内 `.unigen/scripts/` 并保留。",
                    },
                    args: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                        description:
                            "附加 GIMP CLI 参数（放在批处理参数之前）；通常留空。",
                    },
                    headless: {
                        type: "boolean",
                        default: true,
                        description:
                            "是否无头运行（追加 `-i`）。默认 true；false 会打开 GUI。",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        default: 600000,
                        description: "执行超时（毫秒），默认 10 分钟。",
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
                mode: "script-file",
                tempSuffix: ".scm",
                argvTemplate: [
                    "${args}",
                    "${if:headless}",
                    "-i",
                    "${endif}",
                    "-b",
                    "${script:scheme-load}",
                    "-b",
                    "(gimp-quit 0)",
                ],
                cwd: "project",
                stdin: "ignore",
                timeoutMs: 600000,
                allowNoProject: false,
                envProvider: "none",
            },
            output: { report: "default" },
        },
    ],
};