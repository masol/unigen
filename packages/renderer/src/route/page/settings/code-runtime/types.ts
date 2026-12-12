/**
 * 代码运行时环境 id。
 *
 * 不再是内建枚举，而是任意非空字符串：
 *   - 内建工具（python / nodejs / aria2 / ffmpeg / bash）是外部 JSON 工具
 *     的超集；
 *   - 用户外部 JSON 工具（如 "jq"）在 `listRuntimes` 里同样会出现。
 *
 * 若需要判断是否为内建工具，请使用主进程的
 * `packages/main/src/api/common/code.cfg.ts` 的 `isCodeRuntimeId`。
 */
export type CodeRuntimeId = string;

export type CodeRuntimeStatus = 'disabled' | 'preparing' | 'ready' | 'failed';

/** 环境类型：语言级 / 沙盒级 / 本机工具。 */
export type CodeRuntimeKind = 'language' | 'sandbox' | 'utility';

export interface CodeRuntimeInfo {
    id: CodeRuntimeId;
    name: string;
    kind: CodeRuntimeKind;
    tagline: string;
    icon?: string;
    badge?: string;
    approximateDownloadMB?: number;
    testSnippet: string;
    available?: boolean;
}

export interface CodeRuntimeState {
    id: CodeRuntimeId;
    status: CodeRuntimeStatus;
    version?: string;
    progress?: number;
    message?: string;
    error?: string;
}

export interface CodeRuntimeEntry {
    info: CodeRuntimeInfo;
    state: CodeRuntimeState;
    /**
     * 是否允许删除该工具规范（仅 external spec 为 true）。
     * builtin / programmatic 不可删除。
     */
    removable?: boolean;
}

export interface CodeRuntimeTestResult {
    ok: boolean;
    output: string;
    elapsedMs: number;
    error?: string;
}

/** 软件 / 包切换 tab。 */
export type CodeRuntimeTab = 'software' | 'packages';

/** listToolspecs 返回的行；用于补齐 listRuntimes 未覆盖的扩展工具。 */
export interface ToolspecRow {
    id: string;
    name: string;
    kind: CodeRuntimeKind;
    tagline: string;
    badge?: string;
    icon?: string;
    approximateDownloadMB?: number;
    testSnippet: string;
    specSource: 'builtin' | 'programmatic' | 'external';
    removable: boolean;
    enabled: boolean;
    state: CodeRuntimeState;
}

export type PackageManager = 'uv' | 'npm';

export interface PackageSpec {
    id: string;
    name: string;
    manager: PackageManager;
    package: string;
    executable: string;
    argvTemplate?: string[];
    timeoutMs?: number;
    description?: string;
    managerPath?: string;
}

export interface PackageState {
    manager: PackageManager;
    package: string;
    lastEnsuredAt: number;
    version?: string;
    lastError?: string;
}

export type PackageStatus =
    | { status: 'ready'; executablePath: string; version?: string }
    | { status: 'installing' }
    | { status: 'failed'; error: string };

export interface PackageRow {
    spec: PackageSpec;
    state?: PackageState;
    status: PackageStatus;
}

export type InstalledFromFileResult =
    | { type: 'toolspec'; value: CodeRuntimeEntry }
    | { type: 'package'; value: PackageRow };