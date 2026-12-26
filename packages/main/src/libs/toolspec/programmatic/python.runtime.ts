// packages/main/src/libs/toolspec/programmatic/python.runtime.ts
//
// Python（uv）运行时 hook：
//   - uv 环境变量隔离（buildUvEnv，含中国区镜像）；
//   - `uv python install` 后处理；
//   - 把 uv 路径类 env 同步到 `process.env`（syncUvProcessEnv），让
//     run_bash / run_node 等「非 uv provider」工具也能找到 uv managed python。

import { stableConfig } from "$libs/store/stable.js";
import {
    codeRuntimeDir,
    codeRuntimePythonInterpretersDir,
    codeRuntimeUvCacheDir,
} from "$libs/utils/sys/dir.js";
import Logger from "electron-log/main.js";
import { execa } from "execa";
import type { PostExtractContext } from "../../coderuntime/types.js";
import type { ToolSpec } from "../types.js";
import {
    PYPI_INDEX,
    PYTHON_BUILD_STANDALONE_MIRROR,
    PYTHON_DEFAULT_VERSION,
} from "./python.js";

function firstNonEmpty(list: readonly string[]): string | undefined {
    return list.map((s) => s.trim()).find(Boolean);
}

/**
 * uv 的路径类环境变量（全部指向应用数据目录，不污染用户 home）。
 *
 * - `UV_INSTALL_DIR`         ：uv 二进制 / standalone installer 的落点；
 * - `UV_PYTHON_BIN_DIR`      ：uv 的 python `shim`（`python` / `python3` /
 *                              `python3.x`）落点 —— **之前缺失**导致这些 shim
 *                              被写进 `~/.local/bin`（用户 home 且不在 PATH），
 *                              最终 bash 里 `python` 走系统 python；
 * - `UV_PYTHON_INSTALL_DIR`  ：uv managed python 解释器落点；
 * - `UV_CACHE_DIR`           ：uv 缓存。
 *
 * 全部来自 `$libs/utils/sys/dir.js`，保证与其它运行时路径一致。
 */
function computeUvPaths(): {
    installDir: string;
    pythonBinDir: string;
    pythonInstallDir: string;
    cacheDir: string;
} {
    return {
        installDir: codeRuntimeDir("python", "bin"),
        pythonBinDir: codeRuntimeDir("python", "bin"),
        pythonInstallDir: codeRuntimePythonInterpretersDir(),
        cacheDir: codeRuntimeUvCacheDir(),
    };
}

/**
 * 把 uv 的路径类环境变量同步到 `process.env`。
 *
 * 目的：让**所有**子进程（不只 `envProvider: "uv"` 的 `run_python`）都能读
 * 到这套路径。
 *
 * 为什么需要：
 *   - `run_python` 通过 `buildUvEnv()` 拿 `UV_PYTHON_INSTALL_DIR`，能定位
 *     managed python；
 *   - `run_bash` / `run_node` 的 `envProvider` 是 `"none"` 且 `exec.env`
 *     未含这些 key，一旦执行 `uv run` 就会 fallback 到
 *     `~/.local/share/uv/python`（默认）→ **找不到**我们在应用目录装的
 *     managed python → 改用系统 python；
 *   - execa 默认 `extendEnv: true` → 子进程自动继承 `process.env`；把
 *     这套路径同步到 `process.env` 即可覆盖「直接从 shell 跑 uv」的场景。
 *
 * 调用时机：
 *   - `CodeRuntimeManager.getReadyBinDirs()` 里 `python` ready 时调一次；
 *   - 幂等（相同值覆盖无害，进程生命期内路径不变）。
 */
export function syncUvProcessEnv(): void {
    const paths = computeUvPaths();
    process.env.UV_INSTALL_DIR = paths.installDir;
    process.env.UV_PYTHON_BIN_DIR = paths.pythonBinDir;
    process.env.UV_PYTHON_INSTALL_DIR = paths.pythonInstallDir;
    process.env.UV_CACHE_DIR = paths.cacheDir;
    if (!process.env.UV_PYTHON_PREFERENCE?.trim()) {
        process.env.UV_PYTHON_PREFERENCE = "managed";
    }
}

/**
 * uv 执行环境（所有 uv 调用统一走这里）。
 *
 * 全部 UV_* 环境变量指向应用数据目录，不污染用户 home。
 *
 * 中国区镜像（与 `packages/manager/impl.ts#uvEnv` 语义对齐）：
 *   - **用户显式设置优先**，只在缺失时注入国内镜像；
 *   - 早期实现是**无条件覆盖**（`env.UV_PYTHON_INSTALL_MIRROR = mirror`），
 *     若用户已在 shell / `input.env` 里设了企业内网镜像会被静默改掉 ——
 *     与 impl.ts 的约定漂移，本次统一。
 */
export function buildUvEnv(
    overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    const paths = computeUvPaths();

    env.UV_INSTALL_DIR = paths.installDir;
    env.UV_PYTHON_BIN_DIR = paths.pythonBinDir;
    env.UV_PYTHON_INSTALL_DIR = paths.pythonInstallDir;
    env.UV_CACHE_DIR = paths.cacheDir;

    // `UV_PYTHON_PREFERENCE` 显式设 managed（只在缺失时补）：
    //   - `uv run --no-project` 仍会读全局 `~/.config/uv/uv.toml`；
    //   - 若那里配了 `python-preference = "system"`，uv 会优先系统 python；
    //   - 这里只在"尚未设置"时兜底，用户显式设值不覆盖。
    if (!env.UV_PYTHON_PREFERENCE?.trim()) {
        env.UV_PYTHON_PREFERENCE = "managed";
    }

    if (stableConfig().get("isChina")) {
        if (!env.UV_PYTHON_INSTALL_MIRROR?.trim()) {
            const mirror = firstNonEmpty(PYTHON_BUILD_STANDALONE_MIRROR.china);
            if (mirror) env.UV_PYTHON_INSTALL_MIRROR = mirror;
        }
        if (!env.UV_DEFAULT_INDEX?.trim() && !env.UV_INDEX_URL?.trim()) {
            const index = firstNonEmpty(PYPI_INDEX.china);
            if (index) {
                env.UV_DEFAULT_INDEX = index;
                env.UV_INDEX_URL = index;
            }
        }
    }

    if (overrides) {
        for (const [k, v] of Object.entries(overrides)) env[k] = v;
    }
    return env;
}

export async function pythonApplyPostExtract(
    spec: ToolSpec,
    ctx: PostExtractContext,
): Promise<void> {
    const version =
        (spec.install.postExtractParams?.pythonVersion as string | undefined) ??
        PYTHON_DEFAULT_VERSION;

    Logger.log(`[toolspec:python] 通过 uv 安装 Python ${version}...`);
    await execa(ctx.executablePath, ["python", "install", version], {
        reject: true,
        windowsHide: true,
        env: buildUvEnv(),
        timeout: 15 * 60 * 1000,
        cancelSignal: ctx.signal,
    });
}

export { PYTHON_DEFAULT_VERSION };
