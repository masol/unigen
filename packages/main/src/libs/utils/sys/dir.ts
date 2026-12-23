// packages/main/src/libs/utils/sys/dir.ts
import { ChannelsDirName, CmdsDirName, DataDirName, KcDirName, McpDirName, SkillsDirName } from "$libs/const.js";
import type { PackageManagerId } from "$libs/packages/types.js";
import { configService } from "$libs/store/index.js";
import { app } from "electron";
import Logger from "electron-log";
import { join } from "node:path";

/**
 * 通道子系统根目录名。
 * 与 KcDirName / McpDirName 等并列，集中放在 userData 下。
 */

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

export function userDataDir(...parts: string[]): string {
    const dataPath = app.getPath("userData");
    return join(dataPath, ...parts);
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

/* ============================================================================
 * 磁盘目录名安全校验（通用）
 *
 * 说明：
 * - 用于把用户可控的「id」作为目录名落盘；一旦校验失败，直接抛错，
 *   绝不"报错了还放行"；
 * - 允许任意合法文件系统目录名（含中文等 Unicode），
 *   只拒绝会破坏路径语义或文件系统不接受的情况；
 * - `sanitizePkgId`（软件包）与 `sanitizeChannelType`（通道）共用同一套规则，
 *   差异仅在日志的 label 前缀。
 * ========================================================================== */

const ID_MAX_LEN = 200;

const hasPathSeparator = (s: string) => s.includes('/') || s.includes('\\');
const hasNul = (s: string) => s.includes('\0');

// 用 charCode 代替 /[\x00-\x1f\x7f]/，避免触发 ESLint no-control-regex
const hasControlChar = (s: string): boolean => {
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
};

// 注意：下面两个正则不含 C0 控制字符，不会触发 no-control-regex
//  - WINDOWS_FORBIDDEN 只含可见 ASCII
//  - BIDI_CONTROLS 是 Unicode Cf（格式字符，\u202A 起），不是 Cc（控制字符）
const WINDOWS_FORBIDDEN = /[<>:"|?*]/;
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * 目录名安全校验入口。
 *
 * @param raw  用户可控的 id
 * @param label 用于日志前缀（如 "包" / "通道"）
 * @returns 校验通过的 id（与入参一致）
 * @throws 任何一条规则不通过都会抛错（不返回 null）
 */
function sanitizeId(raw: string, label: string): string {
    const id = raw;
    const reason =
        id.length === 0
            ? 'id 不能为空'
            : id !== id.trim()
                ? 'id 不能包含首尾空白'
                : id.length > ID_MAX_LEN
                    ? `id 长度不能超过 ${ID_MAX_LEN}`
                    : id === '.' || id === '..'
                        ? 'id 不能是 "." 或 ".."'
                        : hasNul(id)
                            ? 'id 不能包含 NUL'
                            : hasPathSeparator(id)
                                ? 'id 不能包含路径分隔符'
                                : hasControlChar(id)
                                    ? 'id 不能包含控制字符'
                                    : WINDOWS_FORBIDDEN.test(id)
                                        ? 'id 包含 Windows 禁止的字符 <>:"|?*'
                                        : /^[a-zA-Z]:/.test(id)
                                            ? 'id 不能带盘符前缀'
                                            : WINDOWS_RESERVED.test(id)
                                                ? 'id 是 Windows 保留设备名'
                                                : id.endsWith('.')
                                                    ? 'id 不能以 "." 结尾'
                                                    : BIDI_CONTROLS.test(id)
                                                        ? 'id 不能包含 Unicode 方向控制字符'
                                                        : null;

    if (reason) {
        Logger.error(`[${label}] 非法 id ${JSON.stringify(raw)}：${reason}`);
        throw new Error(`[${label}] 非法 id ${JSON.stringify(raw)}：${reason}`);
    }
    return id;
}

/** 软件包 id 校验（内部使用与 `sanitizePkgId` 公开导出保持兼容）。 */
export const sanitizePkgId = (raw: string): string =>
    sanitizeId(raw, 'packages');

/**
 * 通道类型校验。
 *
 * 传入的是 `ChannelType`（受控字面量联合），正常情况下无需校验；
 * 但为了防止调用方拼接 `..` 之类破坏目录结构，仍走统一规则。
 */
export const sanitizeChannelType = (raw: string): string =>
    sanitizeId(raw, 'channels');

/**
 * 通道子系统根目录：`<userData>/channels`。
 *
 * 每个通道一个子目录：`<userData>/channels/<type>/`。
 */
export function channelsRootDir(...sub: string[]): string {
    return join(app.getPath("userData"), ChannelsDirName, ...sub);
}

/**
 * 单个通道的根目录：`<userData>/channels/<type>/`。
 *
 * `type` 会经过 `sanitizeChannelType` 校验；不允许路径穿越。
 * 说明：通道以 `type` 唯一标识（单实例模型），因此目录直接用 type 划分，
 * 不再需要额外的 `id` 层。
 */
export function channelDir(type: string, ...sub: string[]): string {
    return channelsRootDir(sanitizeChannelType(type), ...sub);
}

/**
 * 通道自身的持久化存储目录：`<userData>/channels/<type>/storage/`。
 *
 * 放置凭据 / 会话 / 缓存等敏感数据（如微信 SDK 的 `storage: 'file'`）。
 * 用户不可配置；由 Manager 按 type 自动拼接后通过 `BootstrapConfig` 注入实现。
 */
export function channelStorageDir(
    type: string,
    ...sub: string[]
): string {
    return channelDir(type, "storage", ...sub);
}

/**
 * 通道与 Agent 交换消息的默认目录：`<userData>/channels/<type>/agent/`。
 *
 * 该目录可由用户在 `ChannelConfig.agentDir` 中覆盖；缺省时使用此处。
 * Manager 在聚合视图时填充：若配置未设置，则实际生效路径 = 此函数返回值。
 */
export function channelAgentDir(
    type: string,
    ...sub: string[]
): string {
    return channelDir(type, "agent", ...sub);
}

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
            break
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