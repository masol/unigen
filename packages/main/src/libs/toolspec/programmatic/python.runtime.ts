// packages/main/src/libs/toolspec/programmatic/python.runtime.ts
//
// Python（uv）运行时 hook：
//   - uv 环境变量隔离（buildUvEnv，含中国区镜像）；
//   - `uv python install` 后处理。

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
 * uv 执行环境（所有 uv 调用统一走这里）。
 *
 * 三条 UV_* 环境变量：安装目录 / 解释器目录 / 缓存目录 —— 全部指向应用
 * 数据目录，不污染用户 home。
 */
export function buildUvEnv(
    overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };

    env.UV_INSTALL_DIR = codeRuntimeDir("python", "bin");
    env.UV_PYTHON_INSTALL_DIR = codeRuntimePythonInterpretersDir();
    env.UV_CACHE_DIR = codeRuntimeUvCacheDir();

    if (stableConfig().get("isChina")) {
        const mirror = firstNonEmpty(PYTHON_BUILD_STANDALONE_MIRROR.china);
        if (mirror) env.UV_PYTHON_INSTALL_MIRROR = mirror;
        const index = firstNonEmpty(PYPI_INDEX.china);
        if (index) {
            env.UV_DEFAULT_INDEX = index;
            env.UV_INDEX_URL = index;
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
