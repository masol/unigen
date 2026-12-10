import type { Dirent } from 'node:fs';
import * as nodePath from 'node:path';

/**
 * PAC 标记段：`meta/pac`。
 *
 * 匹配的是 **AI 视角的路径**——`<projectRoot>/meta/pac/...`。命令目录内部
 * 没有 `meta` 段（实际路径是 `<cmdPath>/pac/...`），因此这里只负责识别
 * "这是一次 PAC 请求"，真正的映射在 `resolveTargetPath` 里完成。
 *
 * 同时兼容 POSIX 与 Windows 分隔符；仅匹配完整路径段，避免 `metadata/pac`
 * 之类误判。
 */
const PAC_MARKER_RE = /(^|[\\/])meta[\\/]pac(?=$|[\\/])/;

/** 判断路径是否包含完整的 `meta/pac` 段。 */
export function hasPacMarker(inputPath: string): boolean {
    return PAC_MARKER_RE.test(nodePath.normalize(inputPath));
}

/**
 * 将 AI 视角的 `.../meta/pac/...` 路径重定向到目标命令目录。
 *
 * 映射口径：
 *   - AI 视角：`<projectRoot>/meta/pac/...`；
 *   - 命令内部：`<cmdPath>/pac/...`（**没有** `meta` 段）。
 *
 * 示例（targetPath = `/cmds/agent-improver`）：
 * - `/proj/meta/pac/index.md` → `/cmds/agent-improver/pac/index.md`
 * - `/proj/meta/pac`          → `/cmds/agent-improver/pac`
 * - `/cmds/agent-improver/pac/index.md` → 原样返回（已位于命令目录下，幂等）
 * - `/proj/src/main.ts`（不含完整 `meta/pac` 段）→ 原样返回
 */
export function resolveTargetPath(inputPath: string, targetPath: string): string {
    if (!inputPath) return inputPath;

    const normalizedInput = nodePath.normalize(inputPath);
    const normalizedTarget = nodePath.normalize(targetPath);

    // 已经位于目标命令目录下时不再重定向——这是避免 readdir 无限递归的关键。
    // 命中该分支的路径包括 `<cmdPath>/pac/...`，命令内部不含 `meta` 段。
    if (isPathInside(normalizedInput, normalizedTarget)) {
        return normalizedInput;
    }

    const match = PAC_MARKER_RE.exec(normalizedInput);
    if (!match) {
        return normalizedInput;
    }

    // match[0] 形如 `/meta/pac` 或 `\meta\pac`；match[1] 是 meta 前的分隔符。
    // suffixStart 指向 `meta/pac` 的起始字符（m）。
    const suffixStart = match.index + match[1].length;
    const afterMarker = normalizedInput.slice(suffixStart); // "meta/pac[/...]"

    // 命令目录下没有 `meta` 目录，PAC 直接位于 `<cmdPath>/pac`。
    // 剥离开头的 `meta/`，把剩下的 `pac[/...]` 拼到命令目录后，得到
    // `<cmdPath>/pac[/...]` —— 与真实目录结构严格一致。
    const pacRelative = afterMarker.replace(/^meta[\\/]/, "");

    return nodePath.join(normalizedTarget, pacRelative);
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