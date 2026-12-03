import {
    projectTypeSchema,
    type ProjectType,
} from '$types/shared/template/prjtype.js';
import { pathExists } from 'fs-extra';
import { join } from 'node:path';
import { ENTRY_FILE } from './constants.js';
import { isRecord, readJsonFile, writeJsonAtomic } from './json.js';

export interface ProjectTypeEntryDocument {
    entry: ProjectType;
    raw: Record<string, unknown>;
}

export async function readProjectTypeEntryDocument(
    dir: string,
): Promise<ProjectTypeEntryDocument> {
    const filePath = join(dir, ENTRY_FILE);

    if (!(await pathExists(filePath))) {
        throw new Error(`未找到 ${ENTRY_FILE}: ${filePath}`);
    }

    const raw = await readJsonFile(filePath);
    if (!isRecord(raw)) {
        throw new Error(`${ENTRY_FILE} 必须是 JSON 对象`);
    }

    const parsed = projectTypeSchema.safeParse(raw);
    if (!parsed.success) {
        throw new Error(
            `entry.json 格式非法: ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }

    return { entry: parsed.data, raw };
}

export async function readProjectTypeEntry(
    dir: string,
): Promise<ProjectType> {
    return (await readProjectTypeEntryDocument(dir)).entry;
}

export async function writeProjectTypeEntryDocument(
    dir: string,
    raw: Record<string, unknown>,
): Promise<void> {
    const parsed = projectTypeSchema.safeParse(raw);
    if (!parsed.success) {
        throw new Error(
            `entry.json 格式非法: ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }

    await writeJsonAtomic(join(dir, ENTRY_FILE), raw);
}