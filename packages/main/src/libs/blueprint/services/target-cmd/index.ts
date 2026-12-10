import type { Dirent } from 'node:fs';
import { readdir as fsReaddir } from 'node:fs/promises';
import * as nodePath from 'node:path';

import type { ChatCommand } from '$types/shared/api/cmds.js';
import { getDirentPath, resolveTargetPath } from './path.js';
import { TARGET_CMD_SERVICE_TYPE, type ITargetCmdService } from './types.js';

/**
 * 目标命令 PAC 服务。
 *
 * 职责：当前 agent 操作的目标 PAC 发生变化时，由宿主创建新实例；
 * 该实例负责把 AI 视角的 `.../meta/pac/...` 路径重定向到当前命令目录的
 * `.../pac/...`（命令目录内部**没有** `meta` 段）。
 *
 * 该服务不持有外部资源，因此无需实现 `close`。
 */
export class TargetCmdService implements ITargetCmdService {
    readonly type = TARGET_CMD_SERVICE_TYPE;
    readonly cmdId: string;
    readonly path: string;

    constructor(command: ChatCommand) {
        if (!command.id) {
            throw new TypeError('[TargetCmdService] command.id is empty.');
        }
        if (!command.path) {
            throw new TypeError('[TargetCmdService] command.path is empty.');
        }

        const normalizedPath = nodePath.normalize(command.path);
        if (!nodePath.isAbsolute(normalizedPath)) {
            throw new TypeError(`[TargetCmdService] command.path must be absolute: ${command.path}`);
        }

        this.cmdId = command.id;
        this.path = normalizedPath;
    }

    resolve(inputPath: string): string {
        return resolveTargetPath(inputPath, this.path);
    }

    async readdir(entries: readonly Dirent[]): Promise<Dirent[]> {
        const result: Dirent[] = [];

        for (const entry of entries) {
            const entryPath = getDirentPath(entry);
            const resolvedPath = this.resolve(entryPath);

            if (resolvedPath === entryPath) {
                result.push(entry);
                continue;
            }

            // 非目录条目无法用 readdir 展开；保留原条目，避免静默丢数据。
            // PAC 场景下需要重定向的条目通常都是目录。
            if (!entry.isDirectory()) {
                result.push(entry);
                continue;
            }

            // 命中重定向：移除原条目，用目标路径下的真实条目填充。
            // resolve 已保证位于 this.path 下的路径不会被再次重定向，
            // 因此这里不会产生无限递归。
            const replacement = await fsReaddir(resolvedPath, { withFileTypes: true });
            result.push(...replacement);
        }

        return result;
    }
}

export { getDirentPath, hasPacMarker, isPathInside, resolveTargetPath } from './path.js';
export { TARGET_CMD_SERVICE_TYPE } from './types.js';
export type { ITargetCmdService } from './types.js';

