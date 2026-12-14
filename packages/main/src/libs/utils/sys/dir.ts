import { CmdsDirName, DataDirName, KcDirName, McpDirName, SkillsDirName } from "$libs/const.js";
import type { PackageManagerId } from "$libs/packages/types.js";
import { configService } from "$libs/store/index.js";
import { app } from "electron";
import Logger from "electron-log";
import { join } from "node:path";

/**
 * monaco编辑器的主题存放路径。
 * @param fname 
 * @returns 
 */
export function themeFile(fname?: string): string {
    const dataPath = app.getPath("userData");
    if (fname && fname.length > 0) {
        return join(dataPath, "theme", fname);
    }
    return join(dataPath, "theme");
}

/**
 * 全局lance数据存放目录。
 * @param parts 
 * @returns 
 */
export function lanceGlobalDir(...parts: string[]): string {
    const dataPath = app.getPath("userData");
    return join(dataPath, "lance", ...parts);
}

/**
 * 返回lance_models目录下的文件。
 * @returns 
 */
export function lanceModelDir(...parts: string[]): string {
    return join(app.getPath("userData"), "lance-models", ...parts);
}

export function globalSkillDir(...sub: string[]): string {
    return join(app.getPath("userData"), SkillsDirName, ...sub);
}

export function globalCmdsDir(...sub: string[]): string {
    return join(app.getPath("userData"), DataDirName, CmdsDirName, ...sub);
}

export function globalKbDir(...sub: string[]): string {
    return join(app.getPath("userData"), KcDirName, ...sub);
}

export function globalMCPDir(...sub: string[]): string {
    return join(app.getPath("userData"), McpDirName, ...sub);
}

/**
 * 代码运行时根目录：`<userData>/runtime/code`。
 * 各引擎解压到 `runtime/code/<engine>/`；下载缓存与断点文件存放在
 * `runtime/code/_downloads/<engine>/`（`_` 前缀用于与真实运行时目录区分）。
 */
export function codeRuntimeDir(...parts: string[]): string {
    return join(app.getPath("userData"), "runtime", "code", ...parts);
}

/** 代码运行时下载缓存 / 续传文件目录。 */
export function codeRuntimeDownloadDir(...parts: string[]): string {
    return codeRuntimeDir("_downloads", ...parts);
}

/** uv 可执行文件所在的运行时目录（下载 / 解压目标）。 */
export function codeRuntimeUvDir(...parts: string[]): string {
    return codeRuntimeDir("python", "uv", ...parts);
}

/**
 * uv 托管的 Python 解释器安装目录。
 * 通过 `UV_PYTHON_INSTALL_DIR` 环境变量暴露给 uv，避免污染用户 home。
 */
export function codeRuntimePythonInterpretersDir(...parts: string[]): string {
    return codeRuntimeDir("python", "interpreters", ...parts);
}

// 二进制下载的定义文件，而不是packages的定义--packages的定义已被移除。
export function codeRuntimeUsertoolspecDir() {
    return join(app.getPath("userData"), "runtime", "code", "toolspecs")
}

/**
 * 二级软件包的**根目录**：`<userData>/runtime/code/packages`。
 *
 * 这是 `codeRuntimePackageRoot` 的父级。单独暴露它是为了在需要“包集合级”
 * 文件（如 `_state.json`）时不必借道一个合法包 id —— 包 id 会被
 * `sanitizePkgId` 校验，用 `_` 之类的占位 id 会在启动时产生日志噪音。
 */
export function codeRuntimePackagesRoot(...parts: string[]): string {
    return codeRuntimeDir("packages", ...parts);
}

/**
 * 二级软件包（供 MCP / Agent 调用的用户安装软件）的持久化根目录。
 *
 * 目录结构：
 *   <userData>/runtime/code/packages/<manager>/<pkgId>/
 *
 * 与该函数平级的 `codeRuntimeDir` 是“语言运行时”的根，
 * 两者语义不同、不可合并：runtime 是按“引擎”一次性装；
 * 这里是按“用户软件”按需装，目录结构可各自演进。
 *
 * 再次强调：**目录由代码决定**，spec 自己只能拿到 exec 相对路径，
 * 不能改 root —— 避免用户在外部 JSON 里写 `/` 之类的越权路径。
 */
export const codeRuntimePackageRoot = (
    manager: PackageManagerId,
    pkgId: string,
): string => {
    return codeRuntimePackagesRoot(manager, sanitizePkgId(pkgId));
};

/**
 * 允许的 id 字符集：`[a-z0-9][a-z0-9._-]*`；不允许大写 / 空格 / 路径分隔符。
 *
 * 校验在 loader 层做的，这里是**最后一道防线**：任何拼路径的地方都过一遍，
 * 防止 `..` / 绝对路径穿透。
 */
const sanitizePkgId = (raw: string): string => {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(raw)) {
        Logger.error(
            `[packages] 非法包 id "${raw}"：必须匹配 /^[a-z0-9][a-z0-9._-]*$/`,
        );
    }
    return raw;
};

/**
 * uv 缓存目录（`UV_CACHE_DIR`）。
 * 限制在应用数据目录下，避免写入 `~/.cache/uv`。
 */
export function codeRuntimeUvCacheDir(...parts: string[]): string {
    return codeRuntimeDir("python", "cache", ...parts);
}

export function getBuildinPath(name: string, ...sub: string[]): string {
    let basePath: string | undefined
    switch (name) {
        case 'toolspecs':
            basePath = codeRuntimeUvCacheDir()
            break
        case 'kc':
            basePath = globalKbDir()
            break
        case 'cmds':
            basePath = globalCmdsDir()
            break;
        case 'logs':
            basePath = Logger.transports.file.getFile().path
            break
        case 'global-skill':
            basePath = globalSkillDir()
            break
        case 'task_dir':
            basePath = join(configService().get("task_dir"));
            break
        case 'code-runtime':
            basePath = codeRuntimeDir();
            break;
        default:
            try {
                // @ts-expect-error 无类型。
                const tempPath = app.getPath(name)
                basePath = join(tempPath)
            } catch (e) {
                void e
                return ""
            }
    }
    if (basePath) {
        return join(basePath, ...(sub ?? []))
    }
    return ""
}