// packages/main/src/libs/toolspec/programmatic/nodejs.ts
//
// Node.js 程序预置 spec。
//
// 官方 MAC/Linux tar.gz 中的 bin/npm / bin/npx / bin/corepack 是符号链接，
// 解压器不一定恢复 → 由 `postExtract: "nodejs-symlink-repair"` 兜底。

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
                "在隔离的 Node.js 运行时中执行代码。**这是 Agent 核心执行步骤**：" +
                "先把代码写入项目文件（或直接传 code），再调用本工具运行，" +
                "根据 stdout / stderr / exit_code 决定修复、重试或继续。",
            inputSchema: {
                type: "object",
                properties: {
                    script_path: {
                        type: "string",
                        description:
                            "项目根下相对路径脚本文件；与 code 二选一。" +
                            "推荐放入以功能命名的二级子目录（如 'mytask/main.js'）。",
                    },
                    code: {
                        type: "string",
                        description:
                            "内联 Node.js 代码；与 script_path 二选一。" +
                            "无项目内联模式（node -e）下参数到 process.argv[1:]。",
                    },
                    args: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                        description: "传给脚本的命令行参数数组。",
                    },
                    dependencies: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                        description:
                            "运行前通过 npm 安装并写入项目根 package.json 的依赖列表。",
                    },
                    timeout_ms: {
                        type: "integer",
                        minimum: 1,
                        description: "执行超时（毫秒），默认 5 分钟，无上限。",
                    },
                    env: {
                        type: "object",
                        additionalProperties: { type: "string" },
                        description: "额外环境变量。",
                    },
                },
                additionalProperties: true,
            },
            exec: {
                mode: "stdin-temp",
                tempSuffix: ".js",
                argvTemplate: ["${script}", "${args}"],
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