// packages/main/src/libs/coderuntime/types.ts
//
// 代码运行时核心类型。被 manager / engines / tools / toolspec 共享。

import type {
    CodeRuntimeEngineConfig,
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