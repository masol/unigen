import * as nodePath from 'node:path';

import type { IRunnerContext } from '$types/blueprint/context.js';
import { isPathInside } from './path.js';
import { TARGET_CMD_SERVICE_TYPE, type ITargetCmdService } from './types.js';

/**
 * target-cmd 的 VFS 视图。
 *
 * 三层职责（严格区分，全部以**绝对路径**为口径）：
 * - `redirectPacPath()`：单向把 `<projectRoot>/meta/pac/...` 重定向到
 *   `<targetPath>/pac/...`（命令目录内部**没有** `meta` 段）；只针对
 *   `<projectRoot>/meta/pac` 前缀，其它路径一律原样返回。
 * - `virtualizeAbsolutePath()`：反向把 `<targetPath>/pac/...` 还原为
 *   `<projectRoot>/meta/pac/...`；用于向 AI 展示时保持原始视角。
 * - `mapEffectiveChildToDisplay()`：以 effectiveBase → displayBase 的相对关系
 *   映射目录类工具的子项（read_dir / grep / pack_codebase）。
 *
 * **无 VFS 时零副作用**：三个导出函数在 `vfs == null` 时**原样返回入参**，
 * 不做任何 `normalize`。这样所有下游工具在 target-cmd 服务不存在时，
 * 与改动前的行为完全一致。
 */
export interface TargetCmdVfsContext {
    readonly service: ITargetCmdService;
    readonly projectRoot: string;
    /** `<projectRoot>/meta/pac` 的规范化绝对路径（AI 视角）。 */
    readonly pacRoot: string;
}

export function getTargetCmdVfs(ctx: IRunnerContext): TargetCmdVfsContext | null {
    const service = ctx.services.get<ITargetCmdService>(TARGET_CMD_SERVICE_TYPE);
    if (!service) return null;

    const projectRoot = ctx.prj.getPath([]) ?? ctx.prj.path;
    if (!projectRoot) return null;

    const normalizedProjectRoot = nodePath.normalize(projectRoot);
    return {
        service,
        projectRoot: normalizedProjectRoot,
        // AI 视角的 PAC 根：`<projectRoot>/meta/pac`。
        // 命令目录实际是 `<cmdPath>/pac`，由 service.resolve 完成去 meta 的替换。
        pacRoot: nodePath.normalize(
            nodePath.join(normalizedProjectRoot, 'meta', 'pac'),
        ),
    };
}

/**
 * 单向重定向：只针对 `<projectRoot>/meta/pac` 前缀。
 *
 * - `absPath` 位于 `<projectRoot>/meta/pac` 及其子路径 → 替换为
 *   `<targetPath>/pac/...`（去 `meta`，命令目录内部没有此段）；
 * - 其它路径（`<projectRoot>/src`、项目外路径、`<projectRoot>/src/meta/pac/...`
 *   这类"文本上含 meta/pac 但不在 PAC 根下"的路径）→ 原样返回。
 *
 * 之所以把"是否 PAC 根"收在 `pacRoot` 前缀判断、而不是依赖
 * `service.resolve` 的通用 `meta/pac` 段匹配：通用匹配会把
 * `<projectRoot>/some/meta/pac/x.md` 也替换掉，违背"只针对 PAC 根"的语义。
 * 前缀判断放这里、只做一次，`service.resolve` 只负责完成去 meta 的替换；
 * 同时保证幂等（已位于 `<targetPath>/pac/...` 下的路径由 service.resolve 原样返回）。
 *
 * **无 VFS 时**：直接返回 `absPath`（不 normalize），零副作用。
 */
export function redirectPacPath(
    absPath: string,
    vfs: TargetCmdVfsContext | null,
): string {
    if (!vfs) return absPath;

    const normalized = nodePath.normalize(absPath);
    if (!isPathInside(normalized, vfs.pacRoot)) {
        return normalized;
    }

    return nodePath.normalize(vfs.service.resolve(normalized));
}

/**
 * 反向虚拟化：把 `<targetPath>/pac/...` 还原为 `<projectRoot>/meta/pac/...`。
 *
 * 命令目录内部**没有** `meta` 段，PAC 子目录直接名为 `pac`。这里检查
 * `rel`（相对命令目录）是否以 `pac` 起始：
 *   - `pac`          → `<projectRoot>/meta/pac`
 *   - `pac/xxx/...`  → `<projectRoot>/meta/pac/xxx/...`
 *
 * 命令目录内的其它内容、以及命令目录外的路径原样返回。用于 `stat` 的
 * `realPath` 等需回显给 AI 的字段，避免向 AI 泄漏真实命令目录。
 *
 * **无 VFS 时**：直接返回 `absPath`（不 normalize），与 `realpath()` 的输出
 * 逐字节一致。
 */
export function virtualizeAbsolutePath(
    absPath: string,
    vfs: TargetCmdVfsContext | null,
): string {
    if (!vfs) return absPath;

    const normalized = nodePath.normalize(absPath);
    if (!isPathInside(normalized, vfs.service.path)) {
        return normalized;
    }

    const rel = nodePath.relative(vfs.service.path, normalized);
    if (!rel) return normalized;

    const relPosix = rel.split(nodePath.sep).join('/');

    // 命令内部 PAC 子目录直接叫 `pac`（无 `meta`）。命中时还原为
    // `<projectRoot>/meta/pac[/...]`，让 AI 看到的路径与它写入时保持一致。
    if (relPosix === 'pac' || relPosix.startsWith('pac/')) {
        return nodePath.normalize(
            nodePath.join(vfs.projectRoot, 'meta', relPosix),
        );
    }

    return normalized;
}

/**
 * 目录类工具的展示映射：以 effectiveBase → displayBase 的相对关系，
 * 把 effectiveChild 映射到展示路径。
 *
 * `effectiveBase` / `displayBase` 只用于计算相对关系，不依赖其具体前缀；
 * 因此命令目录内部叫作 `pac` 还是 `meta/pac`，都**不影响本函数**。
 *
 * 典型场景：
 * - read_dir 扫描 base 下条目；
 * - grep 搜索 base 下匹配文件；
 * - pack_codebase 扫描 base 下文件。
 *
 * 当 child 不在 base 下时回退到 `virtualizeAbsolutePath`。
 *
 * **无 VFS 时**：直接返回 `effectiveChild`（不 normalize），与改动前一致。
 */
export function mapEffectiveChildToDisplay(
    effectiveChild: string,
    effectiveBase: string,
    displayBase: string,
    vfs: TargetCmdVfsContext | null,
): string {
    if (!vfs) return effectiveChild;

    const child = nodePath.normalize(effectiveChild);
    const base = nodePath.normalize(effectiveBase);
    const rel = nodePath.relative(base, child);

    if (rel === '') {
        return nodePath.normalize(displayBase);
    }

    if (
        rel !== '..' &&
        !rel.startsWith(`..${nodePath.sep}`) &&
        !nodePath.isAbsolute(rel)
    ) {
        return nodePath.normalize(nodePath.join(displayBase, rel));
    }

    return virtualizeAbsolutePath(child, vfs);
}