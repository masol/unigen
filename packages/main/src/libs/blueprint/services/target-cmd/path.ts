import type { Dirent } from 'node:fs';
import * as nodePath from 'node:path';

/**
 * PAC 标记段：`meta/pac`。
 *
 * 同时兼容 POSIX 与 Windows 分隔符；仅匹配完整路径段，避免 `metadata/pac` 之类误判。
 */
const PAC_MARKER_RE = /(^|[\\/])meta[\\/]pac(?=$|[\\/])/;

/** 判断路径是否包含完整的 `meta/pac` 段。 */
export function hasPacMarker(inputPath: string): boolean {
    return PAC_MARKER_RE.test(nodePath.normalize(inputPath));
}

/**
 * 将路径中的 PAC 前缀替换为目标命令目录。
 *
 * 示例（targetPath = `/commands/foo`）：
 * - `/old/meta/pac/index.md` -> `/commands/foo/meta/pac/index.md`
 * - `/commands/foo/meta/pac/index.md` -> 原样返回（避免递归）
 * - `/old/pac/index.md` -> 原样返回（不含完整 `meta/pac` 段）
 */
export function resolveTargetPath(inputPath: string, targetPath: string): string {
    if (!inputPath) return inputPath;

    const normalizedInput = nodePath.normalize(inputPath);
    const normalizedTarget = nodePath.normalize(targetPath);

    // 已经位于目标命令目录下时不再重定向，这是避免 readdir 无限递归的关键。
    if (isPathInside(normalizedInput, normalizedTarget)) {
        return normalizedInput;
    }

    const match = PAC_MARKER_RE.exec(normalizedInput);
    if (!match) {
        return normalizedInput;
    }

    // match[1] 是 `meta` 前面的分隔符（或空串）；保留 `meta/pac` 及其后缀。
    const suffixStart = match.index + match[1].length;
    const suffix = normalizedInput.slice(suffixStart);

    return nodePath.join(normalizedTarget, suffix);
}

/**
 * 判断 candidate 是否等于 parent 或位于 parent 之下。
 *
 * 使用 `path.relative` 而非字符串 startsWith，避免 `/foo/bar` 与 `/foo/bar2` 误判。
 * 相对路径一律返回 false；本服务的目标路径按约定为绝对路径。
 */
export function isPathInside(candidate: string, parent: string): boolean {
    const normalizedCandidate = nodePath.normalize(candidate);
    const normalizedParent = nodePath.normalize(parent);

    if (!nodePath.isAbsolute(normalizedCandidate) || !nodePath.isAbsolute(normalizedParent)) {
        return false;
    }

    const relative = nodePath.relative(normalizedParent, normalizedCandidate);
    return relative === ''
        || (relative !== '..' && !relative.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(relative));
}

/**
 * 从标准 `Dirent` 推导完整路径。
 *
 * Node 20+ 使用 `parentPath`；旧版本使用 `path`。两者都不存在时退回 `name`，
 * 此时调用方应保证 `name` 本身是可用于判断的路径。
 */
export function getDirentPath(entry: Dirent): string {
    const withParent = entry as Dirent & { parentPath?: string };
    const withPath = entry as Dirent & { path?: string };
    const parentPath = withParent.parentPath ?? withPath.path;

    return parentPath
        ? nodePath.normalize(nodePath.join(parentPath, entry.name))
        : nodePath.normalize(entry.name);
}