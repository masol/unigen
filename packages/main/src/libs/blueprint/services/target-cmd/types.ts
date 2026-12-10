import type { ISessionService } from '$types/blueprint/services.js';
import type { Dirent } from 'node:fs';

/** SessionServices 中的服务类型标识。 */
export const TARGET_CMD_SERVICE_TYPE = 'target-cmd' as const;

/**
 * 目标命令 PAC 服务。
 *
 * 该服务无内部可变状态；目标命令变化时，应由宿主创建新的实例并替换旧实例。
 */
export interface ITargetCmdService extends ISessionService {
    readonly type: typeof TARGET_CMD_SERVICE_TYPE;

    /** 目标命令 id。 */
    readonly cmdId: string;

    /** 目标命令目录的绝对路径。 */
    readonly path: string;

    /**
     * 将包含 `.../meta/pac/...` 的路径重定向到目标命令目录。
     *
     * - 若路径已经位于目标命令目录下，则原样返回，避免递归重定向；
     * - 若路径不包含完整的 `meta/pac` 段，则返回规范化后的原路径。
     */
    resolve(inputPath: string): string;

    /**
     * 对 `fs.readdir(dir, { withFileTypes: true })` 的返回值做重定向检查。
     *
     * 对每个条目计算完整路径：
     * - 若 `resolve` 后路径未变化，保留原条目；
     * - 若路径发生变化且条目为目录，移除原条目，并读取重定向后的目录内容填充结果；
     * - 非目录条目无法通过 readdir 展开，保留原条目。
     *
     * 返回值的条目仍为 Node 标准 `Dirent`，可直接用于后续目录遍历。
     */
    readdir(entries: readonly Dirent[]): Promise<Dirent[]>;
}