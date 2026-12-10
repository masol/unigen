import type { ISessionService } from '$types/blueprint/services.js';
import type { Dirent } from 'node:fs';

/** SessionServices 中的服务类型标识。 */
export const TARGET_CMD_SERVICE_TYPE = 'target-cmd' as const;

/**
 * 目标命令 PAC 服务。
 *
 * 该服务无内部可变状态；目标命令变化时，应由宿主创建新的实例并替换旧实例。
 *
 * 路径口径（AI 视角 vs 命令内部）：
 *   - AI 视角：`<projectRoot>/meta/pac/...`（含 `meta` 段）；
 *   - 命令内部：`<cmdPath>/pac/...`（**没有** `meta` 段）。
 * `resolve` 负责把前者映射为后者；反向还原由 vfs.ts 的
 * `virtualizeAbsolutePath` 完成。
 */
export interface ITargetCmdService extends ISessionService {
    readonly type: typeof TARGET_CMD_SERVICE_TYPE;

    /** 目标命令 id。 */
    readonly cmdId: string;

    /** 目标命令目录的绝对路径。 */
    readonly path: string;

    /**
     * 将 AI 视角下包含 `.../meta/pac/...` 的路径重定向到目标命令目录的
     * `.../pac/...`（命令目录内部**没有** `meta` 段）。
     *
     * 示例（targetPath = `/cmds/agent-improver`）：
     * - `/proj/meta/pac/index.md`           → `/cmds/agent-improver/pac/index.md`
     * - `/proj/meta/pac`                    → `/cmds/agent-improver/pac`
     * - `/cmds/agent-improver/pac/index.md` → 原样返回（已位于命令目录下）
     * - `/proj/src/main.ts`（不含完整 `meta/pac` 段）→ 原样返回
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