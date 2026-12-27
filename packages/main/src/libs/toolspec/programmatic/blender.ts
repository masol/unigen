// packages/main/src/libs/toolspec/programmatic/blender.ts
//
// Blender 程序预置 spec。
//
// 脚本执行模式：
//   - 默认 --background（无头） + --factory-startup；
//   - 脚本内容若以字符串提供，会写入项目内 .unigen/scripts/ 并保留；
//   - 推荐 LLM 先 write_file 再传 script_path。
//
// 平台说明：
//   - Windows / Linux 走下载归档（zip / tar.xz）；
//   - macOS dmg 暂不自动处理（需要 hdiutil 挂载 + 复制 .app）；
//     本 spec 不为 darwin 声明 archivePath，系统已安装 Blender 时由
//     detectSystemExecutable 兜底。
//
// 【allowSymlinks】
//   Blender Linux 归档的 `lib/` 下大量 `.so` 是符号链接（真实文件带
//   版本号）。`extractArchive` 默认跳过 tar 符号链接；这里按平台显式
//   开启，避免 `libMaterialXRender.so.1` 等全部丢失导致启动失败。
//   Windows 是 zip 且无符号链接（DLL 为真实文件），保持 false。
//
// 【运行期库路径】
//   通过 spec 的 `envPrependByPlatform` 声明，由 tool-factory 统一实现
//   （自动保留原值、使用平台分隔符、去重）：
//     - Linux  ：LD_LIBRARY_PATH 前置 ${runtime.rootDir}/lib；
//     - macOS  ：DYLD_LIBRARY_PATH 前置 Contents/Resources/lib 与
//                MacOS 目录（系统安装时 rootDir 即 Contents/MacOS）；
//     - Windows：PATH 前置 ${runtime.rootDir} / ${runtime.exeDir}
//                （Blender.exe 与 DLL 同目录，默认也会搜索 exe 目录，
//                这里显式加上以覆盖子进程 / 插件场景）。
//
// 【PATH 注入优先级】
//   tool-factory 现在在 spec 级 envPrependByPlatform 之后再追加已就绪
//   的内部工具 bin 目录（npm / uv / ffmpeg 等），让子进程可以直接调用
//   这些二进制。Blender 的 PATH 前置（Windows DLL）优先级仍然保留
//   （先于 manager 注入），语义上无冲突。
//
// 【提示（面向 LLM）】
//   保留 4 段决策点：脚本优先 / 输出控制 / 参数传递 / headless&factory_startup。
//   删去重复说明（"可审计/可复跑"之类叙述性重复）。

import type { ToolSpec } from "../types.js";

const BLENDER_VERSION = "5.3.1";
const BLENDER_SERIES = "Blender5.3";

const BLENDER_DIST_BASE = {
    official: [`https://download.blender.org/release/${BLENDER_SERIES}`],
    china: [
        `https://mirror.nju.edu.cn/blender/release/${BLENDER_SERIES}`,
        `https://mirrors.tuna.tsinghua.edu.cn/blender/release/${BLENDER_SERIES}`,
        `https://mirror.nju.edu.cn/blender/blender-release/${BLENDER_SERIES}`,
    ],
} as const;

const ASSETS: Record<string, string> = {
    "win32-x64": `blender-${BLENDER_VERSION}-windows-x64.zip`,
    "win32-arm64": `blender-${BLENDER_VERSION}-windows-arm64.zip`,
    "linux-x64": `blender-${BLENDER_VERSION}-linux-x64.tar.xz`,
};

const STRIP_PREFIX: Record<string, string> = {
    "win32-x64": `blender-${BLENDER_VERSION}-windows-x64/`,
    "win32-arm64": `blender-${BLENDER_VERSION}-windows-arm64/`,
    "linux-x64": `blender-${BLENDER_VERSION}-linux-x64/`,
};

export const blenderSpec: ToolSpec = {
    id: "blender",
    name: "Blender",
    kind: "utility",
    tagline: "让 AI 通过 Python 脚本批量控制 Blender 建模 / 渲染。",
    icon: "IconBrandBlender",
    badge: "3D",
    approximateDownloadMB: 350,
    testSnippet: "blender --version",

    install: {
        strategy: "download",
        primaryExecutable: "blender",
        executables: [
            {
                name: "blender",
                relativePath: {
                    win32: "blender.exe",
                    default: "blender",
                },
                locate: "none",
            },
        ],
        baseUrls: {
            official: [...BLENDER_DIST_BASE.official],
            china: [...BLENDER_DIST_BASE.china],
        },
        archivePath: ASSETS,
        archiveExt: {
            win32: "zip",
            default: "tar.xz",
        },
        stripPrefix: STRIP_PREFIX,
        // Blender Linux/macOS 的 lib/ 下有符号链接；Windows zip 无。
        allowSymlinks: { linux: true, darwin: true, default: false },
        locate: "none",
        postExtract: "none",
    },

    detect: {
        binaryNames: {
            win32: ["blender.exe"],
            darwin: ["Blender"],
            default: ["blender"],
        },
        extraDirs: [
            "C:\\Program Files\\Blender Foundation\\Blender 5.3",
            "/Applications/Blender.app/Contents/MacOS",
        ],
    },

    verify: { argv: ["--version"], timeoutMs: 30000, parser: "firstLine" },

    tools: [
        {
            name: "run_blender",
            description:
                "通过 Python 脚本批量控制 Blender。**默认无头（--background）且 --factory-startup**。\n\n" +
                "**脚本优先**：先 write_file 写 `.py` 到项目内（如 `scripts/render.py`），再传 " +
                "`script_path`；仅一次性短脚本用 `script`（工具也会写入项目 `.unigen/scripts/` 并保留）。\n\n" +
                "**输出 / 参数**：由脚本控制（如 `bpy.ops.export_scene.gltf(filepath=...)`）；`args` 传到 " +
                "`--` 之后供脚本解析。\n\n" +
                "**开关**：`factory_startup: false` 用用户配置/插件；`background: false` 打开 GUI（仅调试）。",
            inputSchema: {
                type: "object",
                properties: {
                    script_path: {
                        type: "string",
                        description:
                            "项目根下的相对路径 Python 脚本；与 `script` 二选一，**优先**。",
                    },
                    script: {
                        type: "string",
                        description:
                            "内联 Python 脚本内容；与 `script_path` 二选一。若提供，会写入项目内 `.unigen/scripts/` 并保留。",
                    },
                    args: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                        description:
                            "传给 Blender 脚本的参数（放在 `--` 之后）；由脚本自行解析。",
                    },
                    background: {
                        type: "boolean",
                        default: true,
                        description:
                            "是否无头运行（`--background`）。默认 true；false 会打开 GUI。",
                    },
                    factory_startup: {
                        type: "boolean",
                        default: true,
                        description:
                            "是否追加 `--factory-startup`。默认 true；false 使用用户配置 / 插件。",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        default: 1800000,
                        description: "执行超时（毫秒），默认 30 分钟。",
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
                tempSuffix: ".py",
                argvTemplate: [
                    "${if:background}",
                    "--background",
                    "${endif}",
                    "${if:factory_startup}",
                    "--factory-startup",
                    "${endif}",
                    "--python-exit-code",
                    "1",
                    "--python",
                    "${script}",
                    "${if:args}",
                    "--",
                    "${endif}",
                    "${args}",
                ],
                cwd: "project",
                stdin: "ignore",
                timeoutMs: 1800000,
                allowNoProject: false,
                envProvider: "none",
                envPrependByPlatform: {
                    linux: {
                        LD_LIBRARY_PATH: ["${runtime.rootDir}/lib"],
                    },
                    darwin: {
                        DYLD_LIBRARY_PATH: [
                            "${runtime.rootDir}/../Resources/lib",
                            "${runtime.rootDir}",
                        ],
                    },
                    win32: {
                        PATH: [
                            "${runtime.rootDir}",
                            "${runtime.exeDir}",
                        ],
                    },
                },
            },
            output: { report: "default" },
        },
    ],
};