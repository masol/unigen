// packages/main/src/libs/toolspec/programmatic/nodejs.ts
//
// Node.js 程序预置 spec。
//
// 官方 MAC/Linux tar.gz 中的 bin/npm / bin/npx / bin/corepack 是符号链接，
// 解压器不一定恢复 → 由 `postExtract: "nodejs-symlink-repair"` 兜底。
//
// 【PATH 注入约定】
//   已启用的内置工具（node / npm / uv / ffmpeg 等）所在 bin 目录由
//   tool-factory 统一前置到 PATH，因此 run_node 的子进程同样可以直接
//   按裸名执行 `ffmpeg` / `uv` 等。spec 侧无需特殊处理。
//
// 【提示（面向 LLM）精简】
//   与 `run_python` 完全对齐：只保留选择规则 + 脚本化建议 + 依赖 + 超时
//   四段，去掉多余的同义重复。

import type { ToolSpec } from "../types.js";

// ── 常量 ────────────────────────────────────────────────────────

const NODE_VERSION = "26.13.1";

const NODE_DIST_BASE = {
    official: "https://nodejs.org/dist",
    china: [
        "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release",
        "https://mirrors.ustc.edu.cn/node",
    ],
};

/** 平台-架构 → 归档文件名 key（`node-v<ver>-<key>.zip/tar.gz`）。 */
const NODE_PLATFORM_KEYS: Record<string, string> = {
    "win32-x64": "win-x64",
    "win32-arm64": "win-arm64",
    "darwin-x64": "darwin-x64",
    "darwin-arm64": "darwin-arm64",
    "linux-x64": "linux-x64",
    "linux-arm64": "linux-arm64",
};

/**
 * 归档 SHA256（对应 NODE_VERSION）。
 *
 * 来源：官方 SHASUMS256.txt；镜像与官方内容一致，因此中国区也可用。
 * 升级版本时必须同步更新此表，否则校验必然失败。
 */
const NODE_ARCHIVE_SHA256: Record<string, string> = {
    "win32-x64":
        "e2edda75bfb089654705cf65a13b58933bfd5f57148e8ebda916f58a2474f1f7",
    "win32-arm64":
        "181ebe431b90787113a9e4fc80d38ce86d37888a353a0386de44d2872e48cb97",
    "darwin-x64":
        "82bb96078a24ca50b9c9a38f2379e6be6d87171fcd400fc14c8934b3bce96e2f",
    "darwin-arm64":
        "aec2514ea1ceb2ba52455e9ec65986f6749a06dd759e5db2a72e6889668c9735",
    "linux-x64":
        "518674de2b621728a5e4486f5fb3b7d2900bb3cc4aa97969edaa463db99f9778",
    "linux-arm64":
        "80a330b35415382878df18d41afbd106ea89bfb3be0087d6608e289a14c5cc7d",
};

function nodeArchiveExt(platform: NodeJS.Platform): "zip" | "tar.gz" {
    return platform === "win32" ? "zip" : "tar.gz";
}

function nodeArchiveRootDir(platformKey: string): string {
    return `node-v${NODE_VERSION}-${platformKey}`;
}

// ── 平台-架构 派生 ─────────────────────────────────────────────

const platforms: NodeJS.Platform[] = ["win32", "darwin", "linux"];
const archs: NodeJS.Architecture[] = ["x64", "arm64", "ia32"];

function buildArchivePath(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const platform of platforms) {
        for (const arch of archs) {
            const key = NODE_PLATFORM_KEYS[`${platform}-${arch}`];
            if (!key) continue;
            const ext = nodeArchiveExt(platform);
            out[`${platform}-${arch}`] =
                `v${NODE_VERSION}/node-v${NODE_VERSION}-${key}.${ext}`;
        }
    }
    return out;
}

function buildArchiveExt(): Record<string, "zip" | "tar.gz"> {
    const out: Record<string, "zip" | "tar.gz"> = {};
    for (const platform of platforms) {
        out[platform] = nodeArchiveExt(platform);
    }
    out.default = "tar.gz";
    return out;
}

function buildStripPrefix(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const platform of platforms) {
        for (const arch of archs) {
            const key = NODE_PLATFORM_KEYS[`${platform}-${arch}`];
            if (!key) continue;
            out[`${platform}-${arch}`] = `${nodeArchiveRootDir(key)}/`;
        }
    }
    return out;
}

function buildSha(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const platform of platforms) {
        for (const arch of archs) {
            const sha = NODE_ARCHIVE_SHA256[`${platform}-${arch}`];
            if (sha) out[`${platform}-${arch}`] = sha;
        }
    }
    return out;
}

// ── Spec ────────────────────────────────────────────────────────

export const nodejsSpec: ToolSpec = {
    id: "nodejs",
    name: "Node.js",
    kind: "language",
    tagline: "让 AI 使用 Node.js 工作，并利用 npm 生态。",
    icon: "IconBrandNodejs",
    badge: "开发",
    approximateDownloadMB: 60,
    testSnippet: "console.log(1 + 1)",

    install: {
        strategy: "download",
        primaryExecutable: "node",
        executables: [
            {
                name: "node",
                relativePath: {
                    win32: "node.exe",
                    default: "bin/node",
                },
                locate: "none",
            },
        ],
        baseUrls: {
            official: [NODE_DIST_BASE.official],
            china: NODE_DIST_BASE.china,
        },
        archivePath: buildArchivePath(),
        archiveExt: buildArchiveExt(),
        expectedSha256: buildSha(),
        stripPrefix: buildStripPrefix(),
        allowSymlinks: { win32: false, default: true },
        locate: "none",
        postExtract: "nodejs-symlink-repair",
    },

    detect: {
        binaryNames: {
            win32: ["node.exe"],
            default: ["node"],
        },
    },

    verify: {
        argv: ["--version"],
        timeoutMs: 15000,
        parser: "firstLine",
    },

    tools: [
        {
            name: "run_node",
            description:
                "在隔离的 Node.js 运行时中执行 JavaScript 代码。**兜底工具**——有专门工具能做的（文件读写/" +
                "搜索、HTTP、数据转换、图像/音视频、格式校验、包管理、数据库等）用专门工具；能用现有工具组合" +
                "完成的，不要写代码。只有找不到现成工具时，才用本工具自行编写代码。\n\n" +
                "**优先用脚本**：先 write_file 把代码写到项目内脚本（如 `scripts/task.mjs`），再传 " +
                "`script_path` 运行；仅一次性测试用短代码才可以用 `code`。\n\n" +
                "**依赖**：需要额外 npm 包时填 `dependencies`（自动写回项目 package.json），不要自行执行 " +
                "`npm install`。\n\n" +
                "**路径**：默认 cwd 为项目根。**超时**：默认 5 分钟，按需显式传 `timeout_ms`。",
            inputSchema: {
                type: "object",
                properties: {
                    script_path: {
                        type: "string",
                        description:
                            "项目根下的相对路径脚本（.js/.mjs/.cjs）；与 `code` 二选一。**优先**此方式。",
                    },
                    code: {
                        type: "string",
                        description:
                            "内联 Node.js 代码；与 `script_path` 二选一。仅用于一次性测试用短代码。",
                    },
                    dependencies: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                        description:
                            "运行前需要安装的 npm 依赖列表；自动写入项目 package.json。不要自行 `npm install`。",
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
                mode: "stdin-temp",
                tempSuffix: ".js",
                argvTemplate: ["${script}", "${args}"],
                // 无项目时（通常是运行时测试 / 无项目内联执行）不落脚本文件，
                // 直接用 `node -e` 把代码传给命令行，避免污染主进程 cwd。
                noProjectArgvTemplate: [
                    "-e",
                    "${code}",
                    "${if:args}",
                    "--",
                    "${endif}",
                    "${args}",
                ],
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