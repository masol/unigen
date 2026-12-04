// packages/main/src/libs/tooldb/tools/context/exportzip/source.ts
import fsExtra from 'fs-extra';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { AGENT_PRESET_DIR } from './constants.js';

/**
 * 解析 agent 定义源目录。
 *
 * - 默认：<projectPath>/agent-system
 * - 显式传入 source_dir 时：按项目根目录解析（支持绝对路径）
 */
export async function resolveAgentSourceDir(
    projectPath: string,
    sourceDirArg?: string,
): Promise<string> {
    const raw = sourceDirArg?.trim();
    const sourceDir = raw
        ? resolve(projectPath, raw)
        : resolve(projectPath, AGENT_PRESET_DIR);

    if (!(await fsExtra.pathExists(sourceDir))) {
        throw new Error(`agent 源目录不存在: ${sourceDir}`);
    }

    const stat = await fs.stat(sourceDir);
    if (!stat.isDirectory()) {
        throw new Error(`agent 源路径不是目录: ${sourceDir}`);
    }

    return sourceDir;
}