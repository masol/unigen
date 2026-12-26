// packages/main/src/libs/toolspec/programmatic/aria2.ts
//
// aria2 程序预置 spec。
//
// 【关于 Linux / macOS 无内置源】
//   官方 Release 只提供 Windows 独立二进制；Linux / macOS 依赖系统
//   已安装的 aria2c。`archivePath` 里不写这两个平台，
//   `hasDefaultArchive()` 会自动返回 false，`detectSystemExecutable()`
//   兜底探测 PATH。
//
// 【关于 `allowNoProject`】
//   `save_path` 支持相对项目根路径与绝对路径：有项目时相对项目根解析，
//   无项目时必须传绝对路径（`shared.ts#resolveRuntimePath` 会退化到
//   `process.cwd()` 并打 warn）。因此 `allowNoProject: true`：无项目时
//   仍允许调用（用户用绝对路径即可），有项目时默认 cwd 为项目根。
//   之前此字段误写成 `false`，会导致无项目时调用被直接拒绝，与文档
//   注释“未打开项目时必须传绝对路径”的语义冲突。本次修正。
//
// 【提示（面向 LLM）精简】
//   - 去掉「**这是 Agent 的文件下载工具**」冗余句（`aria2_download` 名
//     已自明）；
//   - 保留「大文件优先用本工具（不要用 bash 拼 curl/wget）」一句引导；
//   - 保留路径 / headers 敏感头两大实用约束；
//   - 增加「批量下载请写脚本」一句，与 scripts 保留审计策略对齐；
//   - 去掉 `timeout_ms` 面描述里的「默认 30 分钟」重复（已在 inputSchema
//     中通过 default 表意）。
//
// 【关于「脚本化」不做成 spec 侧形态】
//   下载工具的输入语义是「URL + save_path」，已经很窄，写成 shell
//   脚本反而要 LLM 自己转义 / 拼 URL lint —— 增加出错面。仅在说明
//   里引导「多 URL 循环下载 → 写脚本」，具体落地由 LLM 走 bash 完成。

import type { ToolSpec } from "../types.js";

const ARIA2_VERSION = "1.37.0";
const ARIA2_RELEASE_TAG = `release-${ARIA2_VERSION}`;
const ARIA2_RELEASE_BASE =
    `https://github.com/aria2/aria2/releases/download/${ARIA2_RELEASE_TAG}`;

export const aria2Spec: ToolSpec = {
    id: "aria2",
    name: "aria2",
    kind: "utility",
    tagline: "多线程下载工具，为模型与依赖提供更稳定、快速的下载。",
    icon: "IconDownload",
    badge: "下载加速",
    approximateDownloadMB: 5,
    testSnippet: "aria2c --version",

    install: {
        strategy: "download",
        primaryExecutable: "aria2c",
        executables: [
            {
                name: "aria2c",
                relativePath: {
                    win32: "aria2c.exe",
                    default: "aria2c",
                },
                locate: "none",
            },
        ],
        baseUrls: {
            official: [ARIA2_RELEASE_BASE],
        },
        archivePath: {
            "win32-x64": `aria2-${ARIA2_VERSION}-win-64bit-build1.zip`,
            "win32-ia32": `aria2-${ARIA2_VERSION}-win-32bit-build1.zip`,
        },
        archiveExt: { default: "zip" },
        stripPrefix: {
            "win32-x64": `aria2-${ARIA2_VERSION}-win-64bit-build1/`,
            "win32-ia32": `aria2-${ARIA2_VERSION}-win-32bit-build1/`,
        },
        isGithubArchive: true,
        locate: "none",
        postExtract: "none",
    },

    detect: {
        binaryNames: {
            win32: ["aria2c.exe"],
            default: ["aria2c"],
        },
    },

    verify: { argv: ["--version"], timeoutMs: 15000, parser: "firstLine" },

    tools: [
        {
            name: "aria2_download",
            description:
                "使用 aria2 多线程下载文件。**下载用本工具**——大文件（模型、数据集、压缩包、二进制依赖等）" +
                "优先本工具，不要用 bash 拼 curl/wget。\n\n" +
                "**路径**：`save_path` 相对项目根解析（未打开项目时必须传绝对路径）；父目录不存在时自动创建。\n\n" +
                "**批量**：多个 URL 依次下载时，先 write_file 写入项目内脚本（记录 URL + 路径），再用 " +
                "`run_bash` 跑到 `aria2c`（或循环调用本工具）——脚本保留便于审计。\n\n" +
                "**敏感头**：`headers` 中的 Authorization / Cookie / `*token*` 在返回的 `command` 字段里会脱敏为 " +
                "`***`。",
            inputSchema: {
                type: "object",
                required: ["url", "save_path"],
                properties: {
                    url: {
                        type: "string",
                        description: "要下载的 URL；支持 http/https/ftp 等协议。",
                    },
                    save_path: {
                        type: "string",
                        description:
                            "保存路径；相对项目根解析。父目录不存在时自动创建。",
                    },
                    connections: {
                        type: "integer",
                        minimum: 1,
                        maximum: 16,
                        default: 3,
                        description:
                            "每文件连接数（aria2 -x/-s）；默认 3，过高可能被服务器限流。",
                    },
                    headers: {
                        type: "object",
                        additionalProperties: { type: "string" },
                        description: "额外 HTTP 请求头。",
                    },
                    checksum: {
                        type: "string",
                        description:
                            "下载后校验和（形如 'sha-256=<hex>'）；失败时 aria2c 非零退出。",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        description: "下载超时（毫秒），默认 30 分钟。",
                    },
                },
                additionalProperties: true,
            },
            exec: {
                mode: "direct",
                argvTemplate: [
                    "${input.url}",
                    "--dir", "${input.save_path:dir}",
                    "--out", "${input.save_path:name}",
                    "-x", "${input.connections}",
                    "-s", "${input.connections}",
                    "-c",
                    "--allow-overwrite=false",
                    "--auto-file-renaming=false",
                    "--no-conf",
                    "--summary-interval=0",
                    "--console-log-level=notice",
                    "--show-console-readout=false",
                    "--enable-color=false",
                    "${if:checksum}",
                    "--checksum", "${input.checksum}",
                    "${endif}",
                    "${args}",
                ],
                cwd: "project",
                stdin: "ignore",
                timeoutMs: 1800000,
                allowNoProject: true,
                envProvider: "none",
            },
            output: { report: "utility" },
        },
    ],
};