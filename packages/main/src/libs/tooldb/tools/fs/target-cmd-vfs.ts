import {
    getTargetCmdVfs,
    mapEffectiveChildToDisplay,
    redirectPacPath,
    virtualizeAbsolutePath,
    type TargetCmdVfsContext,
} from "$libs/blueprint/services/target-cmd/vfs.js";
import { getRunnerContext } from "$libs/project/controllers/runner.js";
import { resolveReadPath, toPreferredPath } from "../path-utils.js";
import { resolveWritePathWithPermission } from "../permit-util.js";

export interface ResolvedVfsPath {
    /** 原始（虚拟）绝对路径，用于展示给 AI。 */
    displayAbsolutePath: string;
    /** 实际读写的绝对路径。 */
    effectiveAbsolutePath: string;
    /** 优先展示路径：项目内相对路径，项目外绝对路径。 */
    displayPath: string;
}

function currentVfs(): TargetCmdVfsContext | null {
    try {
        return getTargetCmdVfs(getRunnerContext());
    } catch {
        return null;
    }
}

/**
 * 读路径：只做 PAC 重定向，不做权限检查（读操作不涉及写盘权限，
 * 与原有 `resolveReadPath` 的行为一致）。
 *
 * **无 VFS 时**：`displayAbsolutePath === effectiveAbsolutePath ===
 * resolveReadPath(inputPath)`，与原代码逐字节一致。
 */
export function resolveReadPathVfs(inputPath: string): ResolvedVfsPath {
    const displayAbsolutePath = resolveReadPath(inputPath);
    const vfs = currentVfs();
    const effectiveAbsolutePath = vfs
        ? redirectPacPath(displayAbsolutePath, vfs)
        : displayAbsolutePath;

    return {
        displayAbsolutePath,
        effectiveAbsolutePath,
        displayPath: toPreferredPath(displayAbsolutePath),
    };
}

/**
 * 写路径：
 *
 * - **无 VFS**：直接 `resolveWritePathWithPermission(inputPath)` ——
 *   与改动前的 `write_file / edit_file / apply_patch / remove / copy` 逐字节一致。
 * - **有 VFS，但目标不是 `<projectRoot>/meta/pac` 下**：仍以**原始输入**调用
 *   `resolveWritePathWithPermission(inputPath)`，保留原函数的全部输入校验
 *   （包括对 `..` 等非法输入的处理），不预解析，只做 VFS 判断需要的
 *   `resolveReadPath`（无副作用、不弹授权）。
 * - **有 VFS，且目标命中 `<projectRoot>/meta/pac`**：先重定向到
 *   `<targetPath>/pac/...`（命令内部没有 `meta` 段），再对**重定向后的真实
 *   目标路径**执行权限校验。这样当命令目录位于项目外时，需要 `all` 权限；
 *   避免"项目内放行、项目外写盘"的缺口。
 *
 * 该函数**只做一次**权限校验（不重复弹窗）：
 * - 重定向命中 → 只对 effective path 校验；
 * - 重定向未命中 → 只对原始输入校验（走原路径）。
 */
export async function resolveWritePathVfs(inputPath: string): Promise<ResolvedVfsPath> {
    const vfs = currentVfs();

    // 1) 无 VFS：走原始路径 + 原始调用形态，零回归。
    if (!vfs) {
        const absPath = await resolveWritePathWithPermission(inputPath);
        return {
            displayAbsolutePath: absPath,
            effectiveAbsolutePath: absPath,
            displayPath: toPreferredPath(absPath),
        };
    }

    // 2) 有 VFS：先判定是否命中 PAC 根（只读计算，无副作用）。
    const displayAbsolutePath = resolveReadPath(inputPath);
    const redirectedPath = redirectPacPath(displayAbsolutePath, vfs);

    // 3a) 未命中重定向：保持原输入形态交给原始 API，行为与无 VFS 完全一致。
    if (redirectedPath === displayAbsolutePath) {
        const absPath = await resolveWritePathWithPermission(inputPath);
        return {
            displayAbsolutePath: absPath,
            effectiveAbsolutePath: absPath,
            displayPath: toPreferredPath(absPath),
        };
    }

    // 3b) 命中重定向：对真实目标路径做权限校验。
    const effectiveAbsolutePath = await resolveWritePathWithPermission(redirectedPath);

    return {
        displayAbsolutePath,
        effectiveAbsolutePath,
        displayPath: toPreferredPath(displayAbsolutePath),
    };
}

/**
 * 目录类工具的子项映射：effectiveChild → 展示路径。
 *
 * 保留此包装函数（而非各处直接 import `mapEffectiveChildToDisplay`），
 * 让工具层仅依赖 `target-cmd-vfs.ts` 一个入口，方便未来继续加入
 * 权限校验、projectRoot 过滤等。
 *
 * **无 VFS 时**：返回入参（不 normalize），与改动前工具直接用 `absPath`
 * 的展示口径完全一致。
 */
export function mapEffectiveChildPath(
    effectiveChild: string,
    effectiveBase: string,
    displayBase: string,
): string {
    return mapEffectiveChildToDisplay(
        effectiveChild,
        effectiveBase,
        displayBase,
        currentVfs(),
    );
}

/**
 * 反向虚拟化：把 `<targetPath>/pac/...` 还原为 `<projectRoot>/meta/pac/...`。
 * 用于 `stat` 的 `realPath` 等字段。
 *
 * **无 VFS 时**：返回入参（不 normalize），与改动前 `realpath()` 的输出
 * 逐字节一致。
 */
export function virtualizePath(absPath: string): string {
    return virtualizeAbsolutePath(absPath, currentVfs());
}