// packages/main/src/libs/cmd/install.ts

import { CmdsDirName } from '$libs/const.js';
import {
    createArchive,
    extractArchive,
    listArchiveEntries,
    safeInstallDirName,
} from '$libs/loader/archive.js';
import { writeJsonAtomic } from '$libs/loader/project-type/json.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import { dataCenter } from '$libs/utils/sys/data.js';
import { globalCmdsDir } from '$libs/utils/sys/dir.js';
import {
    chatCommandBaseSchema,
    type ChatCommandBase,
} from '$types/shared/api/cmds.js';
import { app } from 'electron';
import Logger from 'electron-log/main.js';
import { ensureDir, move, pathExists, remove } from 'fs-extra';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import { CMD_INDEX_SEGMENTS, CMD_META_FILE } from './loader.js';

const TEMP_PREFIX = '.install-';
const CMD_INDEX_PATH = CMD_INDEX_SEGMENTS.join('/');

interface CmdEntryInfo {
    meta: ChatCommandBase;
    /** 需要剥离子路径前缀（cmd.json 所在目录） */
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

function assertSafeCmdId(id: string): string {
    const normalized = id.trim();
    if (!normalized || normalized !== safeInstallDirName(normalized)) {
        throw new Error(`命令 id 非法: ${id}`);
    }
    return normalized;
}

async function readCmdMeta(dir: string): Promise<ChatCommandBase> {
    const filePath = join(dir, CMD_META_FILE);
    const raw = JSON.parse(await readFile(filePath, 'utf-8')) as unknown;
    const parsed = chatCommandBaseSchema.safeParse(raw);
    if (!parsed.success) {
        throw new Error(
            `${CMD_META_FILE} 格式非法 (${filePath}): ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }
    return parsed.data;
}

/**
 * 从 zip 中定位 cmd.json 与同目录下的 pac/index.md，并校验 cmd.json 合法。
 * 选择层级最浅的 cmd.json，避免误选 references/examples 中的同名文件。
 */
async function inspectCmdArchive(zipPath: string): Promise<CmdEntryInfo> {
    const entries = await listArchiveEntries(zipPath);

    const candidates = entries
        .filter((e) => !e.isDirectory)
        .map((e) => ({ entry: e, normalizedPath: normalizeEntryPath(e.path) }))
        .filter(
            ({ normalizedPath }) =>
                posix.basename(normalizedPath).toLowerCase() ===
                CMD_META_FILE.toLowerCase(),
        )
        .sort(
            (a, b) =>
                pathDepth(a.normalizedPath) - pathDepth(b.normalizedPath),
        );

    const chosen = candidates[0];
    if (!chosen) {
        throw new Error(`安装包内未找到 ${CMD_META_FILE}`);
    }

    const entryDir = posix.dirname(chosen.normalizedPath);
    const indexPath =
        entryDir === '.'
            ? CMD_INDEX_PATH
            : posix.join(entryDir, CMD_INDEX_PATH);
    const hasIndex = entries.some((e) => {
        return (
            !e.isDirectory &&
            normalizeEntryPath(e.path) === indexPath
        );
    });

    if (!hasIndex) {
        throw new Error(
            `安装包内 ${CMD_META_FILE} 同目录下未找到 ${CMD_INDEX_PATH}`,
        );
    }

    const raw = JSON.parse(
        (await chosen.entry.read()).toString('utf-8'),
    ) as unknown;
    const parsed = chatCommandBaseSchema.safeParse(raw);
    if (!parsed.success) {
        throw new Error(
            `${CMD_META_FILE} 格式非法: ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }

    const meta = parsed.data;
    assertSafeCmdId(meta.id);

    return {
        meta,
        stripPrefix: entryDir === '.' ? '' : entryDir,
    };
}

/**
 * 在指定根目录下按 id 查找命令目录。
 *
 * 仅识别同时存在 cmd.json 与 pac/index.md，且 cmd.json 合法的目录。
 * 命令目录允许直接放在 root 下（安装流程默认如此），
 * 也允许更深层的子目录结构；本函数只做一级扫描，更深层的历史目录
 * 不会被识别，这是有意为之——命令目录应当"扁平化"以避免 id 与目录
 * 名失配。
 */
export async function findCommandDirById(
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
        const metaPath = join(dir, CMD_META_FILE);
        const indexPath = join(dir, ...CMD_INDEX_SEGMENTS);

        if (!(await pathExists(metaPath)) || !(await pathExists(indexPath))) {
            continue;
        }

        try {
            const meta = await readCmdMeta(dir);
            if (meta.id === id) {
                return dir;
            }
        } catch {
            // 忽略非法 cmd.json，继续扫描
        }
    }

    return null;
}

function userCmdRoot(): string {
    return globalCmdsDir();
}

function resourceCmdRoot(): string {
    return dataCenter.pathInRes(CmdsDirName);
}

/**
 * 从 zip 安装全局命令。
 *
 * 约定：
 * - 安装目标目录名必须等于 cmd.json 中的 id；
 * - 若同 id 已存在于用户命令目录或内置命令目录，直接失败，不覆盖；
 * - 先解压到临时目录并复验，再原子地移动到目标目录，避免半安装状态。
 */
export async function installCommandFromZip(
    zipPath: string,
): Promise<ChatCommandBase> {
    if (!(await pathExists(zipPath))) {
        throw new Error(`安装包不存在: ${zipPath}`);
    }

    const info = await inspectCmdArchive(zipPath);
    const id = assertSafeCmdId(info.meta.id);

    const existingUser = await findCommandDirById(userCmdRoot(), id);
    if (existingUser) {
        throwUnprocessable(`命令「${id}」已存在，请先卸载后再安装。`);
    }

    const existingResource = await findCommandDirById(resourceCmdRoot(), id);
    if (existingResource) {
        throwUnprocessable(
            `命令「${id}」已作为内置命令存在，请先卸载内置命令后再安装。`,
        );
    }

    const root = userCmdRoot();
    const targetDir = join(root, id);
    if (await pathExists(targetDir)) {
        throwUnprocessable(`命令目录已存在: ${targetDir}`);
    }

    await ensureDir(root);
    const tempDir = await mkdtemp(
        join(root, `${TEMP_PREFIX}${randomUUID()}-`),
    );

    try {
        await extractArchive({
            archivePath: zipPath,
            targetDir: tempDir,
            stripPrefix: info.stripPrefix,
        });

        const metaPath = join(tempDir, CMD_META_FILE);
        const indexPath = join(tempDir, ...CMD_INDEX_SEGMENTS);
        if (!(await pathExists(metaPath)) || !(await pathExists(indexPath))) {
            throw new Error(
                `安装包解压后缺少 ${CMD_META_FILE} 或 ${CMD_INDEX_PATH}`,
            );
        }

        const installedMeta = await readCmdMeta(tempDir);
        if (installedMeta.id !== id) {
            throw new Error(
                `安装包 ${CMD_META_FILE} id 不一致: ${installedMeta.id} !== ${id}`,
            );
        }

        // 目录名必须与 cmd.json 中的 id 保持一致。
        if (basename(targetDir) !== installedMeta.id) {
            throw new Error(
                `命令目录名与 ${CMD_META_FILE} id 不一致: ` +
                `${basename(targetDir)} !== ${installedMeta.id}`,
            );
        }

        await move(tempDir, targetDir, { overwrite: false });
        Logger.info(`[Cmd] 已安装 ${id} -> ${targetDir}`);

        return installedMeta;
    } catch (err) {
        await remove(tempDir).catch(() => undefined);
        throw err;
    }
}

/**
 * 卸载全局命令。
 *
 * - 优先删除用户命令目录；
 * - 用户目录不存在时，在打包环境允许删除内置命令目录；
 * - 开发环境禁止删除内置命令，避免误删源码目录。
 */
export async function uninstallCommand(id: string): Promise<void> {
    const safeId = assertSafeCmdId(id);

    const userDir = await findCommandDirById(userCmdRoot(), safeId);
    if (userDir) {
        await remove(userDir);
        Logger.info(`[Cmd] 已卸载用户命令 ${safeId} -> ${userDir}`);
        return;
    }

    const resourceDir = await findCommandDirById(resourceCmdRoot(), safeId);
    if (!resourceDir) {
        throwUnprocessable(`命令不存在: ${safeId}`);
    }

    if (!app.isPackaged) {
        throwUnprocessable(`开发环境不允许卸载内置命令: ${safeId}`);
    }

    await remove(resourceDir);
    Logger.info(`[Cmd] 已卸载内置命令 ${safeId} -> ${resourceDir}`);
}

/**
 * 导出全局命令为 zip。
 *
 * - 优先使用用户目录下的版本；
 * - 用户版本不存在时回退到内置版本；
 * - 先写临时 zip，再覆盖目标文件，避免压缩失败破坏已有文件。
 */
export async function exportCommandToZip(
    id: string,
    zipPath: string,
): Promise<boolean> {
    const safeId = assertSafeCmdId(id);

    if (!zipPath.trim()) {
        throw new Error('导出 zip 路径不能为空');
    }
    if (!zipPath.toLowerCase().endsWith('.zip')) {
        throw new Error('导出文件必须为 .zip');
    }

    const sourceDir =
        (await findCommandDirById(userCmdRoot(), safeId)) ??
        (await findCommandDirById(resourceCmdRoot(), safeId));

    if (!sourceDir) {
        throwUnprocessable(`命令不存在: ${safeId}`);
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

    Logger.info(`[Cmd] 已导出 ${safeId} -> ${zipPath}`);
    return true;
}

/**
 * 更新命令元信息。
 *
 * 语义：
 * - 用户目录下的命令：任何环境均可编辑。
 * - 内置目录（resourcePath）下的命令：仅**打包环境**（`app.isPackaged`）
 *   允许直接编辑原目录；开发环境下 resources 目录通常指向源码，写入会
 *   污染工作区，因此显式拒绝。
 * - `patch` 仅允许提供 `id / label / icon / desc`；未提供的字段沿用
 *   `cmd.json` 中已有的历史值（由 `readCmdMeta` 读入后合并）。
 * - 若 `id` 发生变更，则：
 *   1. 前置检查新 id 在用户目录、内置目录均未被**其他**命令占用，
 *      且目标目录不存在——这一步在任何写入之前完成，失败则整体失败；
 *   2. 目录名随 id 同步重命名（目录名 === cmd.json.id）；
 *   3. 重命名成功后写回新 cmd.json；写入失败则回滚重命名，避免
 *      "目录名已变、cmd.json 内容仍旧"的不一致状态。
 * - 前置检查失败明确抛 `throwUnprocessable`（用户操作可修复的问题），
 *   上层 `safeApi` 会统一转 toast 提示。
 */
export async function updateCommand(
    id: string,
    patch: Partial<Pick<ChatCommandBase, 'id' | 'label' | 'icon' | 'desc'>>,
): Promise<ChatCommandBase> {
    const safeId = assertSafeCmdId(id);

    // 定位命令目录：用户目录 ≻ 内置目录。
    // 用户目录与内置目录共用同一套编辑流程；唯一差别是"当前命令属于
    // 内置且处于开发环境"时拒绝——因为此时 resources 目录指向源码。
    const userRoot = userCmdRoot();
    const resourceRoot = resourceCmdRoot();

    let oldDir = await findCommandDirById(userRoot, safeId);
    let isBuiltin = false;

    if (!oldDir) {
        oldDir = await findCommandDirById(resourceRoot, safeId);
        if (!oldDir) {
            throwUnprocessable(`命令不存在: ${safeId}`);
        }
        isBuiltin = true;

        if (!app.isPackaged) {
            throwUnprocessable(
                `开发环境不允许编辑内置命令: ${safeId}（请在打包环境中操作）`,
            );
        }
    }

    const oldMeta = await readCmdMeta(oldDir);

    // 用历史对象补全 patch：未提及字段一律保留。
    const nextMetaRaw: ChatCommandBase = {
        ...oldMeta,
        ...(patch.id !== undefined ? { id: patch.id.trim() } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
        ...(patch.desc !== undefined ? { desc: patch.desc } : {}),
    };

    const parsed = chatCommandBaseSchema.safeParse(nextMetaRaw);
    if (!parsed.success) {
        throw new Error(
            `更新后 ${CMD_META_FILE} 格式非法: ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }
    const nextMeta = parsed.data;

    const safeNewId = assertSafeCmdId(nextMeta.id);
    const idChanged = safeNewId !== oldMeta.id;

    const parentDir = dirname(oldDir);
    const newDir = idChanged ? join(parentDir, safeNewId) : oldDir;

    if (idChanged) {
        // 前置检查：新 id 在用户目录与内置目录均不得被"其他"命令占用。
        // 当前命令自己的目录在两侧中恰好命中的位置就是 oldDir 本身，
        // findCommandDirById 按 cmd.json.id 匹配，此时 cmd.json.id === safeId，
        // 而 safeNewId !== safeId，因此不会被自身命中。
        const conflictUser = await findCommandDirById(userRoot, safeNewId);
        if (conflictUser) {
            throwUnprocessable(
                `命令 id 已被占用: ${safeNewId}（位于 ${conflictUser}）`,
            );
        }

        const conflictResource = await findCommandDirById(
            resourceRoot,
            safeNewId,
        );
        if (conflictResource) {
            throwUnprocessable(
                `命令 id 已被占用: ${safeNewId}（位于 ${conflictResource}）`,
            );
        }

        // 目标目录本身可能被"非命令目录"占用（比如手工创建的空目录、
        // 未完成安装的残留），也必须前置拦截，避免后续 rename 失败。
        if (await pathExists(newDir)) {
            throwUnprocessable(`目标命令目录已存在: ${newDir}`);
        }
    }

    if (!idChanged) {
        await writeJsonAtomic(join(oldDir, CMD_META_FILE), nextMeta);
        Logger.info(
            `[Cmd] 已更新${isBuiltin ? '内置' : ''}命令元信息 ` +
            `${safeId} -> ${oldDir}`,
        );
        return nextMeta;
    }

    // id 变更：目录重命名 → 写新 cmd.json。写失败回滚 rename，保持一致性。
    await rename(oldDir, newDir);
    try {
        await writeJsonAtomic(join(newDir, CMD_META_FILE), nextMeta);
    } catch (err) {
        await rename(newDir, oldDir).catch((rollbackErr) => {
            Logger.error(
                `[Cmd] 更新命令 id 失败后回滚重命名失败: ` +
                `${newDir} -> ${oldDir}`,
                rollbackErr,
            );
        });
        throw err;
    }

    Logger.info(
        `[Cmd] 已重命名${isBuiltin ? '内置' : ''}命令 ` +
        `${oldMeta.id} -> ${safeNewId}（${oldDir} -> ${newDir}）`,
    );
    return nextMeta;
}