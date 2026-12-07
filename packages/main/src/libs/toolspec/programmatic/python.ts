// packages/main/src/libs/toolspec/programmatic/python.ts
//
// Python（uv）程序预置 spec。
//
// `python.runtime.ts` 直接复用本文件的 PYPI_INDEX / PYTHON_BUILD_STANDALONE_MIRROR /
// PYTHON_DEFAULT_VERSION 常量。

import type { ToolSpec } from "../types.js";

// ── 常量（供 runtime hook 复用；导出） ───────────────────────────

export const UV_VERSION = "0.13.9";

export const UV_BINARY_BASE = {
    official: "https://github.com/astral-sh/uv/releases/download",
    china: [
        "https://mirrors.ustc.edu.cn/github-release/astral-sh/uv",
    ],
} as const;

export const UV_ASSETS: Record<
    string,
    { target: string; archive: "zip" | "tar.gz" }
> = {
    "win32-x64": { target: "x86_64-pc-windows-msvc", archive: "zip" },
    "win32-arm64": { target: "aarch64-pc-windows-msvc", archive: "zip" },
    "darwin-x64": { target: "x86_64-apple-darwin", archive: "tar.gz" },
    "darwin-arm64": { target: "aarch64-apple-darwin", archive: "tar.gz" },
    "linux-x64": { target: "x86_64-unknown-linux-gnu", archive: "tar.gz" },
    "linux-arm64": { target: "aarch64-unknown-linux-gnu", archive: "tar.gz" },
};

export const PYTHON_DEFAULT_VERSION = "3.15.2";

export const PYTHON_BUILD_STANDALONE_MIRROR = {
    china: [
        "https://mirror.nju.edu.cn/github-release/astral-sh/python-build-standalone",
        "https://mirror.lzu.edu.cn/github-release/astral-sh/python-build-standalone",
        "https://mirrors.ustc.edu.cn/github-release/astral-sh/python-build-standalone",
    ],
} as const;

export const PYPI_INDEX = {
    official: "https://pypi.org/simple",
    china: [
        "https://pypi.tuna.tsinghua.edu.cn/simple",
        "https://mirrors.aliyun.com/pypi/simple",
        "https://mirrors.ustc.edu.cn/pypi/simple",
        "https://mirrors.hust.edu.cn/pypi/web/simple",
        "https://mirrors.nju.edu.cn/pypi/web/simple",
        "https://mirrors.bfsu.edu.cn/pypi/web/simple",
        "https://mirrors.cloud.tencent.com/pypi/simple",
        "https://repo.huaweicloud.com/repository/pypi/simple",
        "https://mirror.sjtu.edu.cn/pypi/web/simple",
    ],
} as const;

// ── 平台-架构 派生 ─────────────────────────────────────────────

const targets: Array<{ key: string; target: string; archive: "zip" | "tar.gz" }> = [];
for (const [key, asset] of Object.entries(UV_ASSETS)) {
    targets.push({ key, target: asset.target, archive: asset.archive });
}

function buildArchivePath(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const t of targets) {
        out[t.key] = `${UV_VERSION}/uv-${t.target}.${t.archive}`;
    }
    return out;
}

function buildArchiveExt(): Record<string, "zip" | "tar.gz"> {
    const out: Record<string, "zip" | "tar.gz"> = { default: "tar.gz" };
    for (const t of targets) {
        out[t.key] = t.archive;
    }
    return out;
}

function buildStripPrefix(): Record<string, string | null> {
    const out: Record<string, string | null> = { default: null };
    for (const t of targets) {
        out[t.key] = t.key.startsWith("win32") ? "" : `uv-${t.target}/`;
    }
    return out;
}

// ── Spec ────────────────────────────────────────────────────────

export const pythonSpec: ToolSpec = {
    id: "python",
    name: "Python",
    kind: "language",
    tagline: "让 AI 使用 Python 工作，并利用 Python 生态。",
    icon: "IconBrandPython",
    badge: "开发",
    approximateDownloadMB: 120,
    testSnippet: "print(1 + 1)",

    install: {
        strategy: "download",
        primaryExecutable: "uv",
        executables: [
            {
                name: "uv",
                relativePath: {
                    win32: "uv.exe",
                    default: "uv",
                },
                locate: "none",
            },
        ],
        baseUrls: {
            official: [UV_BINARY_BASE.official],
            china: [...UV_BINARY_BASE.china],
        },
        archivePath: buildArchivePath(),
        archiveExt: buildArchiveExt(),
        stripPrefix: buildStripPrefix(),
        isGithubArchive: true,
        locate: "none",
        postExtract: "uv-python-install",
        postExtractParams: { pythonVersion: "3.15.2" },
    },

    detect: {
        binaryNames: {
            win32: ["uv.exe"],
            default: ["uv"],
        },
        extraDirs: ["~/.local/bin", "~/.cargo/bin"],
    },

    verify: { argv: ["--version"], timeoutMs: 15000, parser: "firstLine" },

    tools: [
        {
            name: "run_python",
            description:
                "在隔离的 Python 运行时（uv）中执行代码。" +
                "**这是 Agent 核心执行步骤**：先把代码写入项目文件（或直接" +
                "传 code），再调用本工具运行，根据 stdout / stderr / exit_code " +
                "决定修复、重试或继续。",
            inputSchema: {
                type: "object",
                properties: {
                    script_path: {
                        type: "string",
                        description: "项目根下相对路径脚本文件；与 code 二选一。",
                    },
                    code: {
                        type: "string",
                        description: "内联 Python 代码；与 script_path 二选一。",
                    },
                    args: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                    },
                    dependencies: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                        description:
                            "运行前通过 `uv run --with <pkg>` 临时注入的依赖列表（不落盘）。",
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
                mode: "stdin-temp",
                tempSuffix: ".py",
                argvTemplate: [
                    "run",
                    "--active",
                    "--no-project",
                    "${script}",
                    "${args}",
                ],
                cwd: "project",
                stdin: "ignore",
                timeoutMs: 300000,
                allowNoProject: true,
                envProvider: "uv",
            },
            output: { report: "default" },
        },
    ],
};