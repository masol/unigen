// packages/main/src/libs/coderuntime/types.ts
//
// 代码运行时核心类型。被 manager / engines / tools / toolspec / API 共享。

import type { ToolDefinition } from "$libs/tooldb/type.js";
import type {
    LoadedToolSpec,
    ToolSpec,
} from "$libs/toolspec/types.js";
import type {
    CodeRuntimeEngineConfig,
    CodeRuntimeEngineStatus,
} from "$types/appconfig.js";

/**
 * 多 executable 的路径映射。
 *
 * key 是 `ToolSpecInstall.executables[].name`；value 是绝对路径。
 */
export type ReadyRuntimeExecutables = Readonly<Record<string, string>>;

/**
 * 引擎安装后的运行期上下文。
 * 工具调用 `assertReady` 时返回，工具据此执行代码。
 */
export interface ReadyRuntime {
    /** 工具 id；外部 JSON 工具也可以是任意非空字符串。 */
    engine: string;
    /** 主可执行文件（= executables[primaryExecutable]）。 */
    executablePath: string;
    /** 全部可执行文件的绝对路径。 */
    executables: ReadyRuntimeExecutables;
    rootDir: string;
}

/** 后处理上下文（解压后，可执行文件被验证前）。 */
export interface PostExtractContext {
    /** 运行时根目录（解压完成）。 */
    rootDir: string;
    /** 主入口可执行文件的绝对路径。 */
    executablePath: string;
    /** 全部可执行文件路径映射。 */
    executables: ReadyRuntimeExecutables;
    /** 下载缓存目录。 */
    downloadDir: string;
    /** 引擎配置。 */
    engineConfig: CodeRuntimeEngineConfig;
    /** 安装取消信号。 */
    signal?: AbortSignal;
}

/**
 * 安装器上下文（用于 Windows setup.exe 等非归档安装模式）。
 */
export interface InstallerContext {
    /** 已下载到本地的安装器路径。 */
    savePath: string;
    /** 下载缓存目录。 */
    downloadDir: string;
    /** 运行时根目录（通常是应用数据目录下的 engine 目录）。 */
    rootDir: string;
    /** 引擎配置。 */
    engineConfig: CodeRuntimeEngineConfig;
    /** 安装取消信号。 */
    signal?: AbortSignal;
}

/**
 * 安装器结果：返回实际安装出来的可执行文件路径与根目录。
 */
export interface InstallerResult {
    executablePath: string;
    executables: ReadyRuntimeExecutables;
    rootDir: string;
}

/**
 * 单个引擎的处理逻辑：管理器只通过此接口与具体语言交互。
 */
export interface EngineRuntimeHandler {
    readonly id: string;

    /** 归档是否来自 GitHub Release。 */
    isGithubArchive?: boolean;

    /** 当前平台是否有内置默认下载源。 */
    hasDefaultArchive(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): boolean;

    /** 探测系统已安装的运行时，返回绝对路径；未检测到返回 null。 */
    detectSystemExecutable?(): Promise<string | null>;

    /** 内置源 / 系统探测都失败时的用户可读错误。 */
    getMissingRuntimeMessage?(): string;

    /** 按平台返回候选归档下载 URL 列表。 */
    getDefaultArchiveUrls(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): string[] | undefined;

    /**
     * 手动安装策略（`install.strategy === "manual"`）的浏览器下载页 URL。
     *
     * 该模式不自动下载归档：打开用户浏览器 → 用户自行下载安装 →
     * confirm 确认 → 探测 / 向用户询问可执行文件路径 → verify 后持久化。
     */
    getManualDownloadUrl?(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): string | undefined;

    /** 单 executable 兼容接口。 */
    getDefaultExecutableRelativePath(
        platform: NodeJS.Platform,
    ): string | undefined;

    /** 解压时剥离前缀。 */
    getDefaultExtractStripPrefix?(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): string | undefined;

    /** 是否允许 tar 归档中的符号链接。 */
    getExtractAllowSymlinks?(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): boolean;

    /** 归档期望 SHA256。 */
    getExpectedSha256?(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): string | undefined;

    /** 定位单个可执行文件（兼容老接口）。 */
    locateExecutable?(ctx: {
        rootDir: string;
        signal?: AbortSignal;
    }): Promise<string | null>;

    /** 定位全部 executable。 */
    locateExecutables?(ctx: {
        rootDir?: string;
        systemPath?: string;
        signal?: AbortSignal;
    }): Promise<Record<string, string>>;

    /** 解压后、验证前的平台定制步骤。 */
    applyPostExtract?(ctx: PostExtractContext): Promise<void>;

    /**
     * 运行安装器（Windows setup.exe 等非归档安装模式）。
     *
     * 存在时，Pipeline 会在下载 / SHA 校验后调用本方法，并跳过解压 /
     * locate / postExtract 步骤；安装器负责返回实际安装出的可执行文件路径。
     */
    runInstaller?(ctx: InstallerContext): Promise<InstallerResult>;

    /** 构造版本探测实际要执行的命令。 */
    buildVerifyCommand?(
        executablePath: string,
    ): Promise<{ executable: string; argv: string[] }>;

    /** 验证可执行文件；成功时返回版本描述字符串，失败抛错。 */
    verifyExecutable(
        executablePath: string,
        ctx: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<string>;
}

// ── 对外服务接口（用于依赖倒置 / 注册表注入） ─────────────────────

/**
 * 工具调用时「按需安装运行时」的可选项。
 */
export interface EnsureEngineReadyOptions {
    input?: unknown;
    purpose?: string;
}

/**
 * 工具注册函数；由应用启动阶段注入，用于把工具注册到全局 ToolDB。
 */
export type RegisterToolFn = (
    def: ToolDefinition<unknown, unknown>,
) => Promise<unknown>;

/**
 * `init()` 的可选项。
 */
export interface CodeRuntimeInitOptions {
    /** 自定义注册函数；默认使用 `globalToolDB.register`。 */
    registerTool?: RegisterToolFn;
}

/**
 * `ensureEngine()` 的可选项。
 */
export interface EnsureEngineOptions {
    /** 自定义注册函数；默认使用 `globalToolDB.register`。 */
    registerTool?: RegisterToolFn;
}

/**
 * `removeToolspec()` 的返回值。
 */
export interface RemoveToolspecResult {
    /** 是否真的从磁盘删除了 spec 文件。 */
    deleted: boolean;
    /** 需要向用户解释的失败原因（如“内置工具不可删除”）。 */
    reason?: string;
}

/**
 * `uninstallEngine()` 的返回值。
 */
export interface UninstallEngineResult {
    /** 是否删除了可执行文件根目录（含原来是否存在的判断）。 */
    removedRoot: boolean;
    /** 是否删除了下载缓存目录（含原来是否存在的判断）。 */
    removedDownload: boolean;
    /** 两项都不存在时 `true`；用于幂等性判断。 */
    alreadyAbsent: boolean;
    /** 磁盘删除失败的项（人类可读）；空数组表示全部成功。 */
    failedRemovals: string[];
}

/**
 * 代码运行时的完整对外能力接口。
 */
export interface CodeRuntimeService {
    // ── 生命周期 ────────────────────────────────────────────────
    init(opts?: CodeRuntimeInitOptions): Promise<void>;
    refreshSpecs(): Promise<void>;

    // ── spec 管理 ───────────────────────────────────────────────
    listToolspecs(): Promise<LoadedToolSpec[]>;
    addToolspec(spec: ToolSpec): Promise<void>;
    removeToolspec(id: string): Promise<RemoveToolspecResult>;

    // ── 状态查询 ────────────────────────────────────────────────
    getStates(): Record<string, CodeRuntimeEngineStatus>;
    getState(engineId: string): CodeRuntimeEngineStatus | undefined;
    hasDefaultArchive(engineId: string): Promise<boolean>;

    /**
     * 已就绪工具运行时的可执行文件所在目录列表（去重）。
     *
     * 用途：把已启用工具（node / npm / uv / ffmpeg / aria2 等）的 bin 目录
     * 前置到子进程 PATH，让 bash / python / node 等「脚本执行型」工具能
     * 直接按命令名调用它们，而不必写绝对路径。
     *
     * 缓存：内部短 TTL（约 5 秒），避免 bash 每次执行都扫一遍全部状态。
     *
     * 调用方（例如 `tool-factory`）应在注入前过滤掉**已在 process.env.PATH
     * 里出现**的目录——尤其对系统探测的运行时（如 `/usr/bin`），这一步
     * 避免无故改变原 PATH 的搜索顺序。
     *
     * 返回值可能为空数组（没有任何已就绪运行时）。
     */
    getReadyBinDirs(): Promise<string[]>;

    // ── 就绪断言 ────────────────────────────────────────────────
    assertReady(engineId: string): Promise<ReadyRuntime>;
    assertInstallable(engineId: string): Promise<void>;
    ensureEngineReadyOrThrow(
        engineId: string,
        opts?: EnsureEngineReadyOptions,
    ): Promise<void>;

    // ── 安装 / 停用 / 卸载 ──────────────────────────────────────
    ensureEngine(
        engineId: string,
        options?: EnsureEngineOptions,
    ): Promise<CodeRuntimeEngineStatus>;
    disableEngine(engineId: string): Promise<void>;
    uninstallEngine(engineId: string): Promise<UninstallEngineResult>;
}