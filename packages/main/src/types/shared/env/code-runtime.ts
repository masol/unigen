// packages/main/src/types/shared/env/code-runtime.ts
//
// 代码运行时 / 本机工具的共享类型定义。
//
// 这里的类型同时被主进程与渲染进程引用，因此必须保持对 Node 内置 API
// 与主进程专用工具函数的零依赖；唯一允许的对外协作方式是“纯数据 + 类型”。

/**
 * 代码运行时 / 本机工具引擎标识的候选值（内建集合）。
 *
 * 注意：这只是内建工具的稳定集合。外部 JSON 工具允许任意非空字符串 id；
 * 不要把此类型当作运行时白名单使用。运行时校验请使用 string + spec 查找。
 */
export const CODE_RUNTIME_ENGINE_IDS = [
    "python",
    "nodejs",
    "aria2",
    "ffmpeg",
    "bash",
] as const;

export type CodeRuntimeEngineId = (typeof CODE_RUNTIME_ENGINE_IDS)[number];

/**
 * 引擎在磁盘上的状态机。
 *
 * - `not_ready`   ：尚未安装 / 需要重装；
 * - `installing`  ：安装进行中（持久化，使进程异常退出的情况可被感知）；
 * - `ready`       ：最近一次安装 / 验证成功；
 * - `failed`      ：上一次安装 / 验证失败；
 * - `interrupted` ：进程在安装过程中退出，重启后视为“历史残留”。
 */
export type CodeRuntimeEngineState =
    | "not_ready"
    | "installing"
    | "ready"
    | "failed"
    | "interrupted";

/** 单个引擎的用户配置（可备份 / 恢复）。 */
export interface CodeRuntimeEngineConfig {
    /** 是否启用；关闭时不会下载 / 更新，不会注册对应工具。 */
    enabled: boolean;
    /** 期望版本号；仅展示用途，实际以归档为准。 */
    version?: string;
    /** 自定义归档下载 URL。 */
    archiveUrl?: string;
    /** 归档 SHA256（hex）。提供则下载后校验，缺失则跳过。 */
    archiveSha256?: string;
    /** 解压后需要剥离的路径前缀。 */
    extractStripPrefix?: string;
    /** 入口可执行文件相对运行时根的路径。 */
    executableRelativePath?: string;
    /** pip / npm 等包管理器的额外源配置。 */
    registry?: string;
}

/**
 * 代码运行时 / 本机工具配置。
 *
 * engines 是开放集合：外部 JSON 工具可以写入任意 id。
 */
export interface CodeRuntimeConfig {
    /** 按引擎分项配置。 */
    engines: Record<string, CodeRuntimeEngineConfig>;
}

/**
 * 单个引擎的持久化状态。
 */
export interface CodeRuntimeEngineStatus {
    state: CodeRuntimeEngineState;
    installedRoot?: string;
    executablePath?: string;
    lastError?: string;
    lastCheckAt?: number;
    phase?: string;
    message?: string;
    progress?: number;
    verifiedVersion?: string;
}

/** 状态快照聚合。用于持久化与跨重启恢复。 */
export interface CodeRuntimeStatus {
    engines: Record<string, CodeRuntimeEngineStatus>;
    /** 状态最近一次整体更新时间（毫秒时间戳）。 */
    updatedAt: number;
}

/** npm registry 测速缓存。 */
export interface NpmRegistryCache {
    /** 选中的 registry URL。 */
    url: string;
    /** 选中时间戳（ms）；0 表示已失效。 */
    checkedAt: number;
    /** 选中时的 isChina 状态，用于区域变化时自动失效。 */
    isChina: boolean;
}