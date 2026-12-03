import type { IProjectContext } from '$libs/project/type.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import { knowledgeCenter } from '$libs/utils/kc.js';
import { dataCenter } from '$libs/utils/sys/data.js';
import { UI_clarify } from '$libs/utils/ui/clarify.js';
import { type ProjectType, projectTypeSchema } from '$types/shared/template/prjtype.js';
import { app } from 'electron';
import Logger from 'electron-log/main.js';
import { ensureDir, move, pathExists, remove } from 'fs-extra';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import {
    extractArchive,
    listArchiveEntries,
    safeInstallDirName,
} from '../archive.js';

const TEMP_PREFIX = '.install-';

interface EntryInfo {
    meta: ProjectType;
    /** 需要剥离子路径前缀（entry.json 所在目录） */
    stripPrefix: string;
}

export type InstallProjectTypeResult =
    | { canceled: true }
    | { canceled: false; type: ProjectType };

function normalizeEntryPath(p: string): string {
    return posix
        .normalize(p.replace(/\\/g, '/'))
        .replace(/^\.\/+/, '')
        .replace(/^\/+/, '');
}

function pathDepth(p: string): number {
    return normalizeEntryPath(p).split('/').filter(Boolean).length;
}

function assertSafeId(id: string): string {
    const normalized = id.trim();
    if (!normalized || normalized !== safeInstallDirName(normalized)) {
        throw new Error(`项目类型 id 非法: ${id}`);
    }
    return normalized;
}

/**
 * 从 zip 中定位 entry.json / type.json，并校验 entry.json 为合法 ProjectType。
 * 选择层级最浅的 entry.json，避免误选 references/examples 中的同名文件。
 */
async function inspectArchive(zipPath: string): Promise<EntryInfo> {
    const entries = await listArchiveEntries(zipPath);

    const candidates = entries
        .filter((e) => !e.isDirectory)
        .map((e) => ({ entry: e, normalizedPath: normalizeEntryPath(e.path) }))
        .filter(
            ({ normalizedPath }) =>
                posix.basename(normalizedPath).toLowerCase() === 'entry.json',
        )
        .sort(
            (a, b) =>
                pathDepth(a.normalizedPath) - pathDepth(b.normalizedPath),
        );

    const chosen = candidates[0];
    if (!chosen) {
        throw new Error('安装包内未找到 entry.json');
    }

    const entryDir = posix.dirname(chosen.normalizedPath);
    const typeEntry = entries.find((e) => {
        const p = normalizeEntryPath(e.path);
        return (
            !e.isDirectory &&
            posix.basename(p).toLowerCase() === 'type.json' &&
            posix.dirname(p) === entryDir
        );
    });

    if (!typeEntry) {
        throw new Error('安装包内 entry.json 同目录下未找到 type.json');
    }

    const raw = JSON.parse((await chosen.entry.read()).toString('utf-8'));
    const parsed = projectTypeSchema.safeParse(raw);
    if (!parsed.success) {
        throw new Error(
            `entry.json 格式非法: ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }

    return {
        meta: parsed.data,
        stripPrefix: entryDir === '.' ? '' : entryDir,
    };
}

/**
 * 在指定根目录下按 id 查找项目类型目录。
 * 仅识别同时存在 entry.json、type.json 且 entry.json 合法的目录。
 */
async function findProjectTypeDirById(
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
        const entryJson = join(dir, 'entry.json');
        const typeJson = join(dir, 'type.json');

        if (!(await pathExists(entryJson)) || !(await pathExists(typeJson))) {
            continue;
        }

        try {
            const raw = JSON.parse(await readFile(entryJson, 'utf-8'));
            const parsed = projectTypeSchema.safeParse(raw);
            if (parsed.success && parsed.data.id === id) {
                return dir;
            }
        } catch {
            // 忽略非法 entry.json，继续扫描
        }
    }

    return null;
}

async function refreshTemplateCache(): Promise<void> {
    try {
        await dataCenter.loadTplMetas(true);
    } catch (err) {
        Logger.warn('[ProjectType] 刷新模板缓存失败', err);
    }
}

/**
 * 安装项目类型。
 *
 * - 从 zip 中提取 entry.json 所在目录，剥离该前缀后解压到 kcPath/<id>；
 * - 若同 id 已存在（或目标目录已存在），通过 UI_clarify(confirm) 询问是否覆盖；
 * - 先解压到临时目录并复验，再原子地移动到目标目录，避免半安装状态。
 */
export async function installProjectType(
    prj: IProjectContext,
    zipPath: string,
): Promise<InstallProjectTypeResult> {
    if (!(await pathExists(zipPath))) {
        throw new Error(`安装包不存在: ${zipPath}`);
    }

    const info = await inspectArchive(zipPath);
    const id = assertSafeId(info.meta.id);
    const targetDir = join(knowledgeCenter.kcPath, id);

    const existingDir = await findProjectTypeDirById(
        knowledgeCenter.kcPath,
        id,
    );
    const targetExists = await pathExists(targetDir);

    if (existingDir || targetExists) {
        const answer = await UI_clarify.clarify(prj, {
            question: `项目类型「${info.meta.name}」(${id}) 已存在，是否覆盖？`,
            options: ['覆盖', '取消'],
            mode: 'confirm',
        });
        const text = answer.user_response.trim().toLowerCase();
        const confirmed = [
            '覆盖',
            '是',
            'yes',
            'y',
            'confirm',
            'ok',
        ].includes(text);
        if (!confirmed) {
            return { canceled: true };
        }
    }

    await ensureDir(knowledgeCenter.kcPath);
    const tempDir = await mkdtemp(
        join(knowledgeCenter.kcPath, `${TEMP_PREFIX}${randomUUID()}-`),
    );

    try {
        await extractArchive({
            archivePath: zipPath,
            targetDir: tempDir,
            stripPrefix: info.stripPrefix,
        });

        const entryJsonPath = join(tempDir, 'entry.json');
        const typeJsonPath = join(tempDir, 'type.json');
        if (
            !(await pathExists(entryJsonPath)) ||
            !(await pathExists(typeJsonPath))
        ) {
            throw new Error('安装包解压后缺少 entry.json 或 type.json');
        }

        const raw = JSON.parse(await readFile(entryJsonPath, 'utf-8'));
        const parsed = projectTypeSchema.safeParse(raw);
        if (!parsed.success) {
            throw new Error(
                `entry.json 格式非法: ${parsed.error.issues
                    .map((i) => i.message)
                    .join('; ')}`,
            );
        }
        if (parsed.data.id !== id) {
            throw new Error(
                `安装包 entry.json id 不一致: ${parsed.data.id} !== ${id}`,
            );
        }

        const dirsToRemove = new Set<string>();
        if (existingDir) {
            dirsToRemove.add(existingDir);
        }
        if (targetExists) {
            dirsToRemove.add(targetDir);
        }
        for (const dir of dirsToRemove) {
            if (await pathExists(dir)) {
                await remove(dir);
            }
        }

        await move(tempDir, targetDir, { overwrite: false });
        Logger.info(`[ProjectType] 已安装 ${id} -> ${targetDir}`);

        await refreshTemplateCache();

        return { canceled: false, type: parsed.data };
    } catch (err) {
        await remove(tempDir).catch(() => undefined);
        throw err;
    }
}

async function removeProjectTypeDir(id: string, dir: string): Promise<void> {
    await remove(dir);
    Logger.info(`[ProjectType] 已卸载 ${id} -> ${dir}`);
    await refreshTemplateCache();
}

/**
 * 卸载项目类型。
 *
 * - kcPath 下存在目标路径时直接删除；
 * - 否则在非开发环境中允许删除 resourcePath 下的内置类型；
 * - 开发环境中忽略删除内置类型的请求并抛出异常，避免误删源码目录。
 */
export async function uninstallProjectType(id: string): Promise<void> {
    const safeId = assertSafeId(id);

    const kcTargetDir = join(knowledgeCenter.kcPath, safeId);
    if (await pathExists(kcTargetDir)) {
        await removeProjectTypeDir(safeId, kcTargetDir);
        return;
    }

    const installedDir = await findProjectTypeDirById(
        knowledgeCenter.kcPath,
        safeId,
    );
    if (installedDir) {
        await removeProjectTypeDir(safeId, installedDir);
        return;
    }

    if (!app.isPackaged) {
        Logger.debug(
            `[ProjectType] 开发环境忽略卸载内置项目类型请求: ${safeId}`,
        );
        throwUnprocessable(`开发环境不允许卸载内置项目类型: ${safeId}`);
    }

    const resourceDir = await findProjectTypeDirById(
        knowledgeCenter.resourcePath,
        safeId,
    );
    if (!resourceDir) {
        throwUnprocessable(`项目类型不存在: ${safeId}`);
    }

    await removeProjectTypeDir(safeId, resourceDir);
}