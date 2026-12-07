import { dataCenter } from '$libs/utils/sys/data.js';
import Logger from 'electron-log/main.js';
import { pathExists } from 'fs-extra';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ENTRY_FILE, TEMP_PREFIX, TYPE_FILE } from './constants.js';
import { readProjectTypeEntry } from './entry.js';

/**
 * 在指定根目录下按 id 查找项目模板目录。
 * 仅识别同时存在 entry.json、type.json 且 entry.json 合法的目录。
 */
export async function findProjectTypeDirById(
    root: string,
    id: string,
): Promise<string | null> {
    if (!(await pathExists(root))) {
        return null;
    }

    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(TEMP_PREFIX)) continue;

        const dir = join(root, entry.name);
        const entryJson = join(dir, ENTRY_FILE);
        const typeJson = join(dir, TYPE_FILE);

        if (!(await pathExists(entryJson)) || !(await pathExists(typeJson))) {
            continue;
        }

        try {
            const parsed = await readProjectTypeEntry(dir);
            if (parsed.id === id) {
                return dir;
            }
        } catch {
            // 忽略非法 entry.json，继续扫描
        }
    }

    return null;
}

export async function refreshTemplateCache(): Promise<void> {
    try {
        await dataCenter.loadTplMetas(true);
    } catch (err) {
        Logger.warn('[ProjectType] 刷新模板缓存失败', err);
    }
}