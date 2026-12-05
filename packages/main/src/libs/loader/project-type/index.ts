// packages/main/src/libs/loader/project-type/index.ts
import type { IProjectContext } from '$libs/project/type.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import { knowledgeCenter } from '$libs/utils/kc.js';
import {
    type ProjectType,
    projectTypeSchema,
} from '$types/shared/template/prjtype.js';
import type {
    InstallProjectTypeResult,
    UninstallProjectTypeResult,
} from '$types/shared/template/project-type-meta.js';
import { app } from 'electron';
import Logger from 'electron-log/main.js';
import { ensureDir, move, pathExists, remove } from 'fs-extra';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { join, posix } from 'node:path';
import {
    createArchive,
    extractArchive,
    listArchiveEntries,
} from '../archive.js';
import { confirmProjectTypeOverwrite } from './confirm.js';
import { ENTRY_FILE, TEMP_PREFIX, TYPE_FILE } from './constants.js';
import { readProjectTypeEntry, toClientProjectType } from './entry.js';
import {
    assertProjectTypeIdNotReserved,
    assertSafeProjectTypeId,
} from './id.js';
import { findProjectTypeDirById, refreshTemplateCache } from './registry.js';

export type {
    InstallProjectTypeResult,
    ProjectTypeMeta,
    PublishProjectTypeResult,
    UninstallProjectTypeResult,
    UpdateProjectTypeMetaInput
} from '$types/shared/template/project-type-meta.js';
export {
    publishProjectTypeFromMeta,
    readProjectTypeMeta,
    updateProjectTypeMeta
} from './project-meta.js';

interface EntryInfo {
    meta: ProjectType;
    /** 需要剥离子路径前缀（entry.json 所在目录） */
    stripPrefix: string;
}

function normalizeEntryPath(p: string): string {
    return posix
        .normalize(p.replace(/\\/g, '/'))
        .replace(/^\.\/+/, '')
        .replace(/^\/+/, '');
}

function pathDepth(p: string): number {
    return normalizeEntryPath(p).split('/').filter(Boolean).length;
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
                posix.basename(normalizedPath).toLowerCase() === ENTRY_FILE,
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
            posix.basename(p).toLowerCase() === TYPE_FILE &&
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

async function removeProjectTypeDir(id: string, dir: string): Promise<void> {
    await remove(dir);
    Logger.info(`[ProjectType] 已卸载 ${id} -> ${dir}`);
    await refreshTemplateCache();
}

/**
 * 安装项目类型。
 *
 * - 从 zip 中提取 entry.json 所在目录，剥离该前缀后解压到 kcPath/<id>；
 * - 保留 id（如 `blank`）直接拒绝，不允许通过 zip 覆盖；
 * - 若同 id 已存在（或目标目录已存在），或该 id 在内置目录中存在，通过
 *   UI_clarify(confirm) 询问是否覆盖；覆盖内置版本时明确提示“卸载自定义版本后可恢复”；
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
    const id = assertSafeProjectTypeId(info.meta.id);
    assertProjectTypeIdNotReserved(id);

    const targetDir = join(knowledgeCenter.kcPath, id);

    const existingDir = await findProjectTypeDirById(
        knowledgeCenter.kcPath,
        id,
    );
    const existingResourceDir = await findProjectTypeDirById(
        knowledgeCenter.resourcePath,
        id,
    );
    const targetExists = await pathExists(targetDir);

    const replacingExisting = Boolean(existingDir || targetExists);
    const shadowsBuiltin = Boolean(existingResourceDir);

    if (replacingExisting || shadowsBuiltin) {
        const confirmed = await confirmProjectTypeOverwrite(prj, info.meta, {
            action: 'install',
            replacingExisting,
            shadowsBuiltin,
        });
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

        const entryJsonPath = join(tempDir, ENTRY_FILE);
        const typeJsonPath = join(tempDir, TYPE_FILE);
        if (
            !(await pathExists(entryJsonPath)) ||
            !(await pathExists(typeJsonPath))
        ) {
            throw new Error('安装包解压后缺少 entry.json 或 type.json');
        }

        const installedEntry = await readProjectTypeEntry(tempDir);
        if (installedEntry.id !== id) {
            throw new Error(
                `安装包 entry.json id 不一致: ${installedEntry.id} !== ${id}`,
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

        const clientType = toClientProjectType(
            installedEntry,
            targetDir,
            false,
        );

        return {
            canceled: false,
            type: clientType,
            ...(shadowsBuiltin ? { shadowedBuiltin: true } : {}),
        };
    } catch (err) {
        await remove(tempDir).catch(() => undefined);
        throw err;
    }
}

/**
 * 导出已安装的项目类型为 zip。
 *
 * - 优先使用 kcPath 下的可写版本；
 * - 不存在时回退到 resourcePath 下的内置版本；
 * - 压缩包以 entry.json / type.json 所在目录为根，可直接被 installProjectType 安装回去；
 * - 先写临时 zip，再覆盖目标文件，避免压缩失败破坏已有文件。
 */
export async function exportProjectType(
    id: string,
    zipPath: string,
): Promise<boolean> {
    const safeId = assertSafeProjectTypeId(id);

    if (!zipPath.trim()) {
        throw new Error('导出 zip 路径不能为空');
    }
    if (!zipPath.toLowerCase().endsWith('.zip')) {
        throw new Error('导出文件必须为 .zip');
    }

    const sourceDir =
        (await findProjectTypeDirById(knowledgeCenter.kcPath, safeId)) ??
        (await findProjectTypeDirById(knowledgeCenter.resourcePath, safeId));

    if (!sourceDir) {
        throwUnprocessable(`项目类型不存在: ${safeId}`);
    }

    const tempOutputPath = `${zipPath}.${randomUUID()}.tmp.zip`;
    try {
        await createArchive({
            outputPath: tempOutputPath,
            sourcePath: sourceDir,
        });
        await move(tempOutputPath, zipPath, { overwrite: true });
    } catch (err) {
        await remove(tempOutputPath).catch(() => undefined);
        throw err;
    }

    Logger.info(`[ProjectType] 已导出 ${safeId} -> ${zipPath}`);
    return true;
}

/**
 * 读取 resourcePath 下同 id 的项目类型（若存在）。
 *
 * 用于卸载后告知客户端“内置版本重新可见”，客户端据此把该类型补回列表。
 */
async function readResourceProjectTypeOrEmpty(
    id: string,
): Promise<UninstallProjectTypeResult> {
    const resourceDir = await findProjectTypeDirById(
        knowledgeCenter.resourcePath,
        id,
    );
    if (!resourceDir) {
        return [];
    }

    const entry = await readProjectTypeEntry(resourceDir);
    return [toClientProjectType(entry, resourceDir, true)];
}

/**
 * 卸载项目类型。
 *
 * - kcPath 下存在目标路径时直接删除；
 * - 删除 kcPath 版本后，如果 resourcePath 下存在同 id，则返回该内置版本，
 *   供客户端把“重新显示出来的内置类型”补回列表；
 * - 否则在非开发环境中允许删除 resourcePath 下的内置类型；
 * - 开发环境中忽略删除内置类型的请求并抛出异常，避免误删源码目录。
 */
export async function uninstallProjectType(
    id: string,
): Promise<UninstallProjectTypeResult> {
    const safeId = assertSafeProjectTypeId(id);

    const kcTargetDir = join(knowledgeCenter.kcPath, safeId);
    if (await pathExists(kcTargetDir)) {
        await removeProjectTypeDir(safeId, kcTargetDir);
        return readResourceProjectTypeOrEmpty(safeId);
    }

    const installedDir = await findProjectTypeDirById(
        knowledgeCenter.kcPath,
        safeId,
    );
    if (installedDir) {
        await removeProjectTypeDir(safeId, installedDir);
        return readResourceProjectTypeOrEmpty(safeId);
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
    return [];
}