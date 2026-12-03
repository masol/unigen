import { remove } from 'fs-extra';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function readJsonFile(filePath: string): Promise<unknown> {
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw) as unknown;
}

/**
 * 原子写入任意文本内容。
 *
 * 同目录写临时文件 + rename，避免半写状态被外部读到。
 */
export async function writeFileAtomic(
    filePath: string,
    content: string,
): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });

    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
        await writeFile(tempPath, content, 'utf-8');
        await rename(tempPath, filePath);
    } catch (err) {
        await remove(tempPath).catch(() => undefined);
        throw err;
    }
}

export async function writeJsonAtomic(
    filePath: string,
    value: unknown,
): Promise<void> {
    await writeFileAtomic(filePath, `${JSON.stringify(value, null, 4)}\n`);
}