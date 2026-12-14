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

// ── 对外服务接口（用于依赖倒置 / 注册表注入） ─────────────────────

/**
 * 工具调用时「按需安装运行时」的可选项。
 *
 * 原定义在 `tools/utils/lazy-ensure.ts`；迁到这里是为了让类型边界
 * 清晰，并避免 `appLife` / `manager` / `tools/proc` 对
 * `lazy-ensure` 的反向引用形成循环。
 */
export interface EnsureEngineReadyOptions {
    /**
     * 本次工具调用要执行的 input（Zod 校验后的结构）。
     *
     * 仅用于权限确认窗口里展示“本次要执行什么”。**不参与**就绪 /
     * 安装判断，也不写入任何状态；仅在 `requirePermission` 的 reason
     * 里被引用一次。
     */
    input?: unknown;

    /**
     * 本次请求的「用户可读意图描述」（可选）。
     *
     * 用于非工具调用场景（例如 packages 包管理）向用户展示「为什么
     * 要弹这个权限窗」。**优先于** `input.summary`。
     */
    purpose?: string;
}

/**
 * 工具注册函数；由应用启动阶段注入，用于把工具注册到全局 ToolDB。
 *
 * 原定义在 `manager/types.ts`；迁到这里是为了让 `CodeRuntimeService`
 * 及其管理面接口可以共享同一签名，避免多处重复定义。
 */
export type RegisterToolFn = (
    def: ToolDefinition<unknown, unknown>,
) => Promise<unknown>;

/**
 * `init()` 的可选项。
 *
 * 应用启动阶段可覆盖默认注册函数（例如测试、非 Electron 环境）。
 */
export interface CodeRuntimeInitOptions {
    /** 自定义注册函数；默认使用 `globalToolDB.register`。 */
    registerTool?: RegisterToolFn;
}

/**
 * `ensureEngine()` 的可选项。
 *
 * 单独触发安装时也可覆盖默认注册函数。
 */
export interface EnsureEngineOptions {
    /** 自定义注册函数；默认使用 `globalToolDB.register`。 */
    registerTool?: RegisterToolFn;
}

/**
 * `removeToolspec()` 的返回值。
 *
 * 区分两种失败：
 *   - 内置 / programmatic spec 不可删除 → `deleted: false` 且带 `reason`；
 *   - 文件不存在 → `deleted: false`（无 `reason`，幂等语义）。
 */
export interface RemoveToolspecResult {
    /** 是否真的从磁盘删除了 spec 文件。 */
    deleted: boolean;
    /** 需要向用户解释的失败原因（如“内置工具不可删除”）。 */
    reason?: string;
}

/**
 * `uninstallEngine()` 的返回值。
 *
 * 区分字段是为了让调用方（UI / API）能翻译成用户友好的提示：
 *   - `removedRoot` / `removedDownload`：磁盘上原本有没有东西、删没删；
 *   - `alreadyAbsent`：一个都没有（幂等调用）；
 *   - `failedRemovals`：磁盘删除过程报告了错误（此时仍写 `not_ready`，
 *     但抛错给上层，避免"以为删了其实没删"）。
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
 *
 * 覆盖「工具执行 + 懒安装」以及「spec / 状态 / 安装 / 停用 / 卸载」管理面，
 * 供 `appLife.coderuntime` 的单例注入使用。
 *
 * 目的：打破 `tooldb/tools/proc` 与 `coderuntime/manager` 的循环
 * 依赖。工具层通过 `appLife.coderuntime` 使用（**建议继续只使用其中的
 * 执行类方法**）；API / UI / 包管理等需要管理面的调用方，也通过本接口
 * 访问同一对象，避免为了拿一个方法而 import `manager`。
 *
 * 行为契约：
 *   - **enabled 闸口**：`assertReady` / `ensureEngine` / `ensureEngineReadyOrThrow`
 *     都会校验 `enabled === true`；未启用时不会写 `ready`、不会触发
 *     系统运行时兜底自愈。
 *   - **init 一次性**：`init()` 的调用与返回都幂等（第一次的结果被永久
 *     复用）；如需重跑安装，请走 `disableEngine` / `uninstallEngine` 后
 *     再显式调用 `ensureEngine`，不要依赖 `init()` 重入。
 *   - **remove vs uninstall**：`removeToolspec` 只删 spec 文件；
 *     `uninstallEngine` 只删磁盘产物；完整清理需要先
 *     `uninstallEngine` 再 `removeToolspec`。
 */
export interface CodeRuntimeService {
    // ── 生命周期 ────────────────────────────────────────────────

    /**
     * 应用启动编排：归一化状态 → 加载 spec → 对每个已启用 id 跑
     * `ensureEngine`。进程生命周期内只跑一次。
     */
    init(opts?: CodeRuntimeInitOptions): Promise<void>;

    /** 清空并重新加载 spec 缓存（含外部 spec）。 */
    refreshSpecs(): Promise<void>;

    // ── spec 管理 ───────────────────────────────────────────────

    /** 列出当前已加载的全部 toolspec（只读）。 */
    listToolspecs(): Promise<LoadedToolSpec[]>;

    /** 写入外部 spec，并触发一次 `refreshSpecs`。 */
    addToolspec(spec: ToolSpec): Promise<void>;

    /**
     * 删除外部 spec 文件。
     *
     * 内置 / programmatic spec 不可删除（返回 `deleted: false` +
     * `reason`）；文件不存在时返回 `deleted: false`。
     *
     * ⚠️ 与 `uninstallEngine` 的边界：本方法**不**清理磁盘产物；
     * 完整清理需要先 `uninstallEngine` 再 `removeToolspec`。
     */
    removeToolspec(id: string): Promise<RemoveToolspecResult>;

    // ── 状态查询 ────────────────────────────────────────────────

    /** 一次性读取所有引擎的状态（同步，返回浅拷贝）。 */
    getStates(): Record<string, CodeRuntimeEngineStatus>;

    /** 只读查询单个引擎状态。 */
    getState(engineId: string): CodeRuntimeEngineStatus | undefined;

    /**
     * 当前平台是否有内置归档。
     *
     * `true` 表示该 engine 在当前平台有 `install.archivePath` 声明，
     * 即可走 `download` 策略。
     */
    hasDefaultArchive(engineId: string): Promise<boolean>;

    // ── 就绪断言 ────────────────────────────────────────────────

    /**
     * 断言引擎已启用且 ready，并返回运行期上下文。
     *
     * **未启用时直接抛错**，不会触发系统运行时兜底自愈。
     */
    assertReady(engineId: string): Promise<ReadyRuntime>;

    /**
     * 校验引擎在当前环境是否具备安装条件（不写状态）。
     *
     * 检查顺序：`archiveUrl` → 内置归档 → 系统已安装运行时；
     * 三者都没有时抛出用户可读错误。
     */
    assertInstallable(engineId: string): Promise<void>;

    /**
     * 工具调用入口：懒安装 + 等待就绪。
     *
     * 语义详见 `tools/utils/lazy-ensure.ts` 顶部注释（enabled 闸口、
     * 无项目时拒绝、事件优先 + p-timeout 状态兜底）。
     */
    ensureEngineReadyOrThrow(
        engineId: string,
        opts?: EnsureEngineReadyOptions,
    ): Promise<void>;

    // ── 安装 / 停用 / 卸载 ──────────────────────────────────────

    /**
     * 触发安装（或等待正在进行的安装）。
     *
     * 同引擎并发调用共享同一个 promise；结束后返回最新状态。
     */
    ensureEngine(
        engineId: string,
        options?: EnsureEngineOptions,
    ): Promise<CodeRuntimeEngineStatus>;

    /**
     * 停用引擎：取消进行中的安装、等待结算、注销工具、广播取消事件。
     *
     * 不删除磁盘产物；磁盘清理请走 `uninstallEngine`。
     */
    disableEngine(engineId: string): Promise<void>;

    /**
     * 卸载已安装产物：删除可执行文件根目录 + 下载缓存，状态回写
     * `not_ready`。
     *
     * 前置会自动 `disableEngine`；不触碰 config 意图字段，也不删除
     * spec 文件（那是 `removeToolspec` 的职责）。
     */
    uninstallEngine(engineId: string): Promise<UninstallEngineResult>;
}