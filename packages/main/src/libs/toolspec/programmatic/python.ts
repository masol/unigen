// packages/main/src/libs/toolspec/programmatic/python.ts
//
// Python（uv）程序预置 spec。
//
// `python.runtime.ts` 直接复用本文件的 PYPI_INDEX / PYTHON_BUILD_STANDALONE_MIRROR /
// PYTHON_DEFAULT_VERSION 常量。
//
// 【PATH 注入约定】
//   同 nodejs.ts：已启用的内置工具 bin 目录由 tool-factory 统一前置到
//   PATH，run_python 子进程可直接按裸名调用 ffmpeg / npm 等。
//
// 【提示（面向 LLM）精简】
//   与 `run_node` 完全对齐 —— 只保留 4 段（选择规则 / 脚本推荐 / 依赖 /
//   路径 & 超时），去掉重复表达。

import type { ToolSpec } from "../types.js";

// ── 常量（供 runtime hook 复用；导出） ───────────────────────────

export const UV_BINARY_BASE = {
    official: "https://github.com/astral-sh/uv/releases/latest/download",
    china: [
        "https://mirrors.ustc.edu.cn/github-release/astral-sh/uv/LatestRelease",
        "https://mirror.nyist.edu.cn/github-release/astral-sh/uv/LatestRelease",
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
        out[t.key] = `uv-${t.target}.${t.archive}`;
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
        postExtractParams: { pythonVersion: PYTHON_DEFAULT_VERSION },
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
                "在隔离的 Python 运行时（uv）中执行 Python 代码。**兜底工具**——有专门工具能做的（文件读写/" +
                "搜索、HTTP、数据转换、图像/音视频、格式校验、包管理、数据库等）用专门工具；能用现有工具组合" +
                "完成的，不要写代码。只有找不到现成工具时，才用本工具自行编写代码。\n\n" +
                "**优先用脚本**：先 write_file 把代码写到项目内脚本（如 `scripts/task.py`），再传 " +
                "`script_path` 运行；仅一次性测试用短片段用 `code`。\n\n" +
                "**依赖**：需要额外 Python 包时填 `dependencies`，不要自行执行 `pip install`。\n\n" +
                "**路径**：默认 cwd 为项目根。**超时**：默认 5 分钟，按需显式传 `timeout_ms`。",
            inputSchema: {
                type: "object",
                properties: {
                    script_path: {
                        type: "string",
                        description:
                            "项目根下的相对路径 Python 脚本；与 `code` 二选一。**优先**此方式。",
                    },
                    code: {
                        type: "string",
                        description:
                            "内联 Python 代码；与 `script_path` 二选一。仅用于一次性测试用短片段。",
                    },
                    dependencies: {
                        type: "array",
                        items: { type: "string" },
                        default: [],
                        description:
                            "运行前需要安装的 Python 依赖列表（以 `--with` 注入 `uv run`）。不要自行 `pip install`。",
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
                tempSuffix: ".py",
                // ⚠️ **不要**加 `--active`：
                //   `--active` 让 uv 优先使用用户**激活**的虚拟环境（`VIRTUAL_ENV`）。
                //   `buildUvEnv()` 以 `{ ...process.env }` 为底 → `VIRTUAL_ENV` 从
                //   process.env 继承进子进程；用户从 shell / IDE 启动应用时若激活
                //   过系统 python 的 venv，`--active` 会让 uv 走**那个** venv 的
                //   python，绕过 `UV_PYTHON_INSTALL_DIR` 里的 managed 3.15.2。
                //
                //   `run_python` 的语义是「用隔离的 uv python」，不是「用我激活
                //   的 venv」。uv 文档也明确：`--active` 是**可选**；不加时
                //   `uv run` 默认忽略激活的虚拟环境。
                argvTemplate: [
                    "run",
                    "--no-project",
                    "${script}",
                    "${args}",
                ],
                // 无项目时（通常是运行时测试 / 无项目内联执行）不落脚本文件，
                // 直接用 `python -c` 把代码传给命令行，避免污染主进程 cwd。
                noProjectArgvTemplate: [
                    "run",
                    "--no-project",
                    "python",
                    "-c",
                    "${code}",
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