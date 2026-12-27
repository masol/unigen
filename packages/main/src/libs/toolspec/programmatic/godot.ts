// packages/main/src/libs/toolspec/programmatic/godot.ts
//
// Godot 程序预置 spec。
//
// 安装采用 manual 标准策略：
//   - 国内：godothub.com/zh/download
//   - 非国内：godotengine.org/download
//   - 浏览器打开下载页 → confirm 确认 → 自动探测 / clarify 询问路径 →
//     verifyExecutable 验证 → Pipeline 写入 ready 状态。
//
// 工具执行：
//   - 默认 `--headless`；
//   - 通过 `--path .` 在项目根运行 GDScript；
//   - 优先推荐先 write_file 再传 `script_path`；内联 `script` 会写入
//     项目内 `.unigen/scripts/` 并保留。
//
// 【提示（面向 LLM）】
//   与 blender/gimp 对齐：脚本优先 / 执行方式 / headless 开关。

import type { ToolSpec } from "../types.js";

const GODOT_OFFICIAL_DOWNLOAD = "https://godotengine.org/download";
const GODOT_CHINA_DOWNLOAD = "https://godothub.com/zh/download";

export const godotSpec: ToolSpec = {
    id: "godot",
    name: "Godot",
    kind: "utility",
    tagline: "AI 写 GDScript，快速生成 Godot 游戏项目。",
    icon: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="Godot">
  <circle cx="22" cy="12" r="4" fill="#478CBF"/>
  <circle cx="42" cy="12" r="4" fill="#478CBF"/>
  <rect x="20" y="14" width="4" height="8" rx="2" fill="#478CBF"/>
  <rect x="40" y="14" width="4" height="8" rx="2" fill="#478CBF"/>

  <rect x="10" y="18" width="44" height="36" rx="12" fill="#478CBF"/>

  <circle cx="23" cy="33" r="6" fill="#FFFFFF"/>
  <circle cx="41" cy="33" r="6" fill="#FFFFFF"/>

  <rect x="24" y="42" width="16" height="5" rx="2.5" fill="#FFFFFF"/>

  <rect x="6" y="30" width="6" height="12" rx="3" fill="#478CBF"/>
  <rect x="52" y="30" width="6" height="12" rx="3" fill="#478CBF"/>
</svg>`,
    badge: "游戏引擎",
    approximateDownloadMB: 120,
    testSnippet: "godot --version",

    install: {
        strategy: "manual",
        primaryExecutable: "godot",
        executables: [
            {
                name: "godot",
                relativePath: {
                    win32: "Godot.exe",
                    darwin: "Godot",
                    default: "godot",
                },
                locate: "fuzzy",
            },
        ],
        manualDownloadUrls: {
            official: [GODOT_OFFICIAL_DOWNLOAD],
            china: [GODOT_CHINA_DOWNLOAD],
        },
    },

    detect: {
        binaryNames: {
            win32: ["Godot.exe", "godot.exe"],
            darwin: ["Godot"],
            default: ["godot", "Godot"],
        },
        extraDirs: [
            "C:\\Program Files\\Godot",
            "C:\\Program Files (x86)\\Godot",
            "/Applications/Godot.app/Contents/MacOS",
            "/usr/local/bin",
            "/usr/bin",
            "/opt/godot",
        ],
    },

    verify: { argv: ["--version"], timeoutMs: 15000, parser: "firstLine" },

    tools: [
        {
            name: "run_godot",
            description:
                "通过 GDScript 批量控制 Godot 项目。**默认无头（--headless）**。\n\n" +
                "**脚本优先**：先 write_file 把 GDScript 写到项目内 `.gd`（如 `scripts/task.gd`），再传 " +
                "`script_path`；仅一次性短脚本用 `script`（工具会写入项目 `.unigen/scripts/` 并保留）。\n\n" +
                "**执行 / 参数**：在项目根运行 `godot --headless --path . --script <script>`；`args` 置于 " +
                "`--` 之后由脚本解析。\n\n" +
                "**开关**：`headless: false` 关闭 `--headless`（仅调试）。",
            inputSchema: {
                type: "object",
                properties: {
                    script_path: {
                        type: "string",
                        description:
                            "项目根下的相对路径 GDScript 脚本；与 `script` 二选一；**优先**使用。",
                    },
                    script: {
                        type: "string",
                        description:
                            "内联 GDScript 脚本内容；与 `script_path` 二选一；仅一次性短脚本。提供时会写入项目 `.unigen/scripts/` 并保留。",
                    },
                    args: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                        description:
                            "传给 Godot 脚本的参数，置于 -- 后；由脚本自行解析。",
                    },
                    headless: {
                        type: "boolean",
                        default: true,
                        description:
                            "是否追加 --headless。默认 true；false 打开窗口，仅调试。",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        default: 300000,
                        description: "执行超时（毫秒），默认 300000（5 分钟）。",
                    },
                    env: {
                        type: "object",
                        additionalProperties: { type: "string" },
                        description: "额外环境变量；不要传密钥等敏感信息。",
                    },
                },
                additionalProperties: true,
            },
            exec: {
                mode: "script-file",
                tempSuffix: ".gd",
                argvTemplate: [
                    "${if:headless}",
                    "--headless",
                    "${endif}",
                    "--path",
                    ".",
                    "--script",
                    "${script}",
                    "${if:args}",
                    "--",
                    "${endif}",
                    "${args}",
                ],
                cwd: "project",
                stdin: "ignore",
                timeoutMs: 300000,
                allowNoProject: false,
                envProvider: "none",
            },
            output: { report: "default" },
        },
    ],
};