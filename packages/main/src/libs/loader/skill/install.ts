// packages/main/src/libs/loader/skill/install.ts
import { openGlobalSearch } from "$libs/searchsrv/index.js";
import { parseSkillFile } from "$libs/searchsrv/skill-loader.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { globalSkillDir } from "$libs/utils/sys/dir.js";
import Logger from "electron-log/main.js";
import { ensureDir, move, pathExists, remove } from "fs-extra";
import { randomUUID } from "node:crypto";
import {
    basename,
    isAbsolute,
    join,
    posix,
    relative,
    resolve,
    sep,
} from "node:path";
import {
    entryDirName,
    extractArchive,
    findShallowestFile,
    safeArchiveRelativeName,
    safeInstallDirName,
} from "../archive.js";

export interface InstallSkillOptions {
    /**
     * 远程下载使用的附加请求头（例如 `Authorization` / `X-Client-Id`）。
     * 本地归档安装会忽略该字段。
     */
    headers?: Record<string, string>;
    /** 取消信号；下载与解压阶段均可中断。 */
    signal?: AbortSignal;
    /** 远程下载源的日志标签。 */
    label?: string;
}

export interface InstalledSkill {
    source: string;
    targetDir: string;
    /** 解析出的技能 id（成功写入检索库后可用）。 */
    id?: string;
    /** 解析出的技能 name（成功写入检索库后可用）。 */
    name?: string;
}

function makeAbortError(message: string): Error {
    const err = new Error(message);
    err.name = "AbortError";
    return err;
}

function archiveBaseName(filePath: string): string {
    const fileName = basename(filePath);
    const stripped = fileName.replace(
        /\.(?:tar\.bz2|tar\.gz|tgz|tar|zip|bz2)$/i,
        "",
    );
    return stripped || fileName;
}

function isPathInside(root: string, target: string): boolean {
    const rel = relative(resolve(root), resolve(target));

    return (
        rel === "" ||
        (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    );
}

/**
 * 安装前校验：禁止用户安装的技能与内置技能同名。
 *
 * 只拦截内置技能；用户已有同名技能仍按原有覆盖语义处理。
 */
async function assertNoBuiltinNameConflict(
    skillName: string,
    userRoot: string,
): Promise<void> {
    const name = skillName.trim();
    if (!name) {
        throwUnprocessable("Skill 名称不能为空");
    }

    const db = await openGlobalSearch();
    if (!db.opened) {
        throwUnprocessable("全局检索库未就绪，无法校验技能名称");
    }

    const rows = await db.skill.searchSkills(name, {
        limit: 100,
        offset: 0,
    });

    const conflict = rows.find(
        (row) =>
            row.name.trim() === name &&
            !isPathInside(userRoot, row.path),
    );

    if (conflict) {
        throwUnprocessable(`已存在同名内置技能，无法安装: ${name}`);
    }
}

/**
 * 安装 Skill。
 *
 * - URL：下载后交给 `installSkillFromArchiveFile()`；
 * - 本地文件：按归档解压到 globalSkillDir() 下的一级目录。
 *
 * 归档内必须存在 SKILL.md。若 SKILL.md 位于某个子目录中，则安装该子目录内容；
 * 若位于根目录，则使用归档文件名作为安装目录名。
 *
 * 解压成功后会解析该 skill 并增量写入检索库；只有检索库写入成功才算安装成功，
 * 任一步失败都会回滚，保证用户原有技能不会因一次失败的安装丢失。
 *
 * 覆盖语义：目标目录已存在时**静默覆盖**（旧目录先备份，成功后清理，
 * 失败则回滚），不再抛「Skill 已存在」。历史删除残留目录因此可以被
 * 一次正常安装自动修复。
 *
 * 内置保护：如果待安装技能与已有内置技能同名，在触碰目标目录前直接抛错。
 */
export async function installSkill(
    source: string,
    options: InstallSkillOptions = {},
): Promise<InstalledSkill> {
    const trimmed = source.trim();
    if (!trimmed) {
        throw new Error("Skill 来源不能为空");
    }

    if (/^https?:\/\//i.test(trimmed)) {
        // 动态导入，避免 install.ts <-> remote.ts 形成静态循环依赖。
        const { installSkillFromUrl } = await import("./remote.js");
        return installSkillFromUrl(trimmed, options);
    }

    return installSkillFromArchiveFile(trimmed, options);
}

export async function installSkillFromArchiveFile(
    filePath: string,
    options: InstallSkillOptions = {},
): Promise<InstalledSkill> {
    if (options.signal?.aborted) {
        throw makeAbortError(`安装已取消：${filePath}`);
    }

    const skillEntry = await findShallowestFile(filePath, "SKILL.md");

    if (!skillEntry) {
        throw new Error("归档中未找到 SKILL.md");
    }

    const skillPath = safeArchiveRelativeName(skillEntry.path);
    if (!skillPath) {
        throw new Error("SKILL.md 路径非法");
    }

    const rootDir = entryDirName(skillPath);
    const rootName = rootDir
        ? posix.basename(rootDir.replace(/\/+$/, ""))
        : archiveBaseName(filePath);
    const dirName = safeInstallDirName(rootName);

    const root = globalSkillDir();
    const targetDir = join(root, dirName);

    const tempDir = join(root, `.install-${randomUUID()}`);
    const backupDir = join(root, `.backup-${randomUUID()}`);

    await ensureDir(root);
    await ensureDir(tempDir);

    Logger.debug(
        `[Skill] 解压开始: source=${JSON.stringify(filePath)}, ` +
        `target=${JSON.stringify(targetDir)}`,
    );

    // 1) 先解压到临时目录，暂不触碰目标目录。
    try {
        await extractArchive({
            archivePath: filePath,
            targetDir: tempDir,
            stripPrefix: rootDir,
            signal: options.signal,
        });

        if (options.signal?.aborted) {
            throw makeAbortError(`安装已取消：${filePath}`);
        }

        if (!(await pathExists(join(tempDir, "SKILL.md")))) {
            throw new Error("归档解压后缺少 SKILL.md");
        }

        // 在移动/覆盖任何正式目录前完成解析与内置同名校验。
        const staged = await parseSkillFile(
            join(tempDir, "SKILL.md"),
            root,
        );
        if (!staged) {
            throwUnprocessable(
                "安装的 Skill 无效（缺少 name/description 或正文）",
            );
        }

        await assertNoBuiltinNameConflict(staged.name, root);
    } catch (error) {
        Logger.warn(
            `[Skill] 临时安装目录处理失败，已清理: ${tempDir}`,
            error,
        );
        await remove(tempDir).catch(() => undefined);
        throw error;
    }

    // 2) 覆盖语义：目标目录已存在时先备份，安装成功后清理；
    //    任一步失败则回滚，避免用户原有技能被一次失败的安装抹掉。
    const existed = await pathExists(targetDir);
    let backedUp = false;

    if (existed) {
        Logger.debug(
            `[Skill] 目标目录已存在，改为覆盖安装（旧目录将备份）: ${targetDir}`,
        );

        try {
            await move(targetDir, backupDir, { overwrite: false });
            backedUp = true;
        } catch (error) {
            Logger.error(
                `[Skill] 备份旧目录失败，中止安装: ${targetDir}`,
                error,
            );
            await remove(tempDir).catch(() => undefined);
            throw error;
        }
    }

    // 3) 落位。
    try {
        await move(tempDir, targetDir, { overwrite: false });
    } catch (error) {
        Logger.error(
            `[Skill] 移动解压结果失败，尝试恢复旧目录: ${targetDir}`,
            error,
        );
        await remove(tempDir).catch(() => undefined);
        await restoreBackup(backupDir, targetDir, backedUp);
        throw error;
    }

    // 4) 解析并写入检索库（addSkill 内部按 id 先删后加，避免重复行）。
    let installedSkillId: string | undefined;
    let installedSkillName: string | undefined;

    try {
        const scanned = await parseSkillFile(
            join(targetDir, "SKILL.md"),
            root,
        );
        if (!scanned) {
            throwUnprocessable(
                "安装的 Skill 无效（缺少 name/description 或正文）",
            );
        }

        const db = await openGlobalSearch();
        if (!db.opened) {
            throwUnprocessable("全局检索库未就绪，无法注册 Skill");
        }

        await db.skill.addSkill({
            id: scanned.id,
            name: scanned.name,
            description: scanned.description,
            path: scanned.path,
            dir: scanned.dir,
            text: scanned.text,
            metadata: scanned.metadata,
        });

        installedSkillId = scanned.id;
        installedSkillName = scanned.name;

        Logger.debug(
            `[Skill] 安装完成: id=${JSON.stringify(scanned.id)}, ` +
            `dir=${JSON.stringify(dirName)}, ` +
            `path=${JSON.stringify(targetDir)}`,
        );
    } catch (error) {
        Logger.error(
            `[Skill] 安装后写入检索库失败，回滚目录: ${targetDir}`,
            error,
        );
        await remove(targetDir).catch(() => undefined);
        await restoreBackup(backupDir, targetDir, backedUp);
        throw error;
    }

    // 5) 成功：清理备份。
    if (backedUp) {
        await remove(backupDir).catch((error) => {
            Logger.warn(
                `[Skill] 清理备份失败（不影响主流程）: ${backupDir}`,
                error,
            );
        });
    }

    return {
        source: filePath,
        targetDir,
        id: installedSkillId,
        name: installedSkillName,
    };
}

async function restoreBackup(
    backupDir: string,
    targetDir: string,
    backedUp: boolean,
): Promise<void> {
    if (!backedUp) return;

    try {
        await move(backupDir, targetDir, { overwrite: true });
        Logger.debug(`[Skill] 已恢复旧目录: ${targetDir}`);
    } catch (error) {
        Logger.error(
            `[Skill] 恢复旧目录失败，备份保留在: ${backupDir}（目标: ${targetDir}）`,
            error,
        );
    }
}