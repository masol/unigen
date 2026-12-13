// packages/main/src/libs/loader/skill/install.ts
import { openGlobalSearch } from "$libs/searchsrv/index.js";
import { parseSkillFile } from "$libs/searchsrv/skill-loader.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { globalSkillDir } from "$libs/utils/sys/dir.js";
import Logger from "electron-log/main.js";
import { copy, ensureDir, move, pathExists, remove } from "fs-extra";
import { randomUUID } from "node:crypto";
import { writeFile } from 'node:fs/promises';
import {
    isAbsolute,
    join,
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

const SKILL_MD_FILENAME = "SKILL.md";

export interface InstallSkillOptions {
    /**
     * 远程下载使用的附加请求头（例如 `Authorization` / `X-Client-Id`）。
     * 本地归档/单文件安装会忽略该字段。
     */
    headers?: Record<string, string>;
    /** 取消信号；下载、解压、写库阶段均可中断。 */
    signal?: AbortSignal;
    /** 远程下载源的日志标签。 */
    label?: string;
    /**
     * SKILL.md 原始内容 URL。
     *
     * 仅对 URL 安装生效：当归档下载/安装失败时，回退为"只下载 SKILL.md
     * 并作为单文件技能安装"。本地归档/单文件安装忽略该字段。
     *
     * 该值通常来自搜索结果里的 `SkillSearchResultItem.skillMdUrl`；
     * 未提供时不回退。
     */
    skillMdUrl?: string;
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

function isAbortError(error: unknown): boolean {
    return (
        !!error &&
        typeof error === "object" &&
        (error as { name?: string }).name === "AbortError"
    );
}

function isPathInside(root: string, target: string): boolean {
    const rel = relative(resolve(root), resolve(target));

    return (
        rel === "" ||
        (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    );
}

function isMarkdownFilePath(filePath: string): boolean {
    return /\.md$/i.test(filePath);
}

function stripBom(value: string): string {
    return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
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
 * 入口按来源分派：
 * - `http(s)://...`：走远程安装。若 `options.skillMdUrl` 存在，会启用
 *   "归档失败 → SKILL.md 单文件安装"的回退；
 * - 本地 `*.md` 文件：当作 SKILL.md 单文件安装（技能目录取自 SKILL.md 的 name）；
 * - 其它本地路径：当作归档安装（zip/tar 等）。
 *
 * 归档安装的语义（原有行为，未变）：
 * - 归档内必须存在 SKILL.md。若 SKILL.md 位于某个子目录中，则安装该子目录内容；
 * - 解压后解析 SKILL.md 的 front-matter，将其 `name` 作为安装目录名；
 * - 解压成功后会解析该 skill 并增量写入检索库；只有检索库写入成功才算安装成功，
 *   任一步失败都会回滚，保证用户原有技能不会因一次失败的安装丢失；
 * - 目标目录已存在时**静默覆盖**（旧目录先备份，成功后清理，失败则回滚）；
 * - 如果待安装技能与已有内置技能同名，在触碰目标目录前直接抛错。
 *
 * 单文件安装的语义：
 * - 目标目录由 SKILL.md 的 `name` 决定（`safeInstallDirName(name)`）；
 * - 目录内**只**包含 SKILL.md，不包含任何附属资源；
 * - 与归档安装共享同一套覆盖/备份/回滚/写库事务语义。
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
        if (options.skillMdUrl?.trim()) {
            return installSkillFromUrlWithFallback(trimmed, options);
        }
        const { installSkillFromUrl } = await import("./remote.js");
        return installSkillFromUrl(trimmed, options);
    }

    if (isMarkdownFilePath(trimmed)) {
        return installSkillFromSkillMdFile(trimmed, options);
    }

    return installSkillFromArchiveFile(trimmed, options);
}

/**
 * 从本地归档安装 Skill（原有路径，行为不变）。
 */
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

    const root = globalSkillDir();
    const tempDir = join(root, `.install-${randomUUID()}`);

    await ensureDir(root);
    await ensureDir(tempDir);

    Logger.debug(
        `[Skill] 解压开始: source=${JSON.stringify(filePath)}, ` +
        `tempDir=${JSON.stringify(tempDir)}`,
    );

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

        if (!(await pathExists(join(tempDir, SKILL_MD_FILENAME)))) {
            throw new Error("归档解压后缺少 SKILL.md");
        }
    } catch (error) {
        Logger.warn(
            `[Skill] 解压失败，已清理: ${tempDir}`,
            error,
        );
        await remove(tempDir).catch(() => undefined);
        throw error;
    }

    return finalizeSkillInstallFromStagedDir(tempDir, filePath, options);
}

/**
 * 从本地单文件 SKILL.md 安装 Skill。
 *
 * 技能目录由 SKILL.md front-matter 的 `name` 决定（见 `safeInstallDirName`）；
 * 目录内**只**包含 SKILL.md。适合：
 * - 远程下载回退：归档不可用时只取 SKILL.md；
 * - 用户直接提供单文件。
 */
export async function installSkillFromSkillMdFile(
    filePath: string,
    options: InstallSkillOptions = {},
): Promise<InstalledSkill> {
    if (options.signal?.aborted) {
        throw makeAbortError(`安装已取消：${filePath}`);
    }

    const resolvedFile = resolve(filePath);
    if (!(await pathExists(resolvedFile))) {
        throw new Error(`SKILL.md 文件不存在: ${filePath}`);
    }

    const root = globalSkillDir();
    const tempDir = join(root, `.install-md-${randomUUID()}`);

    await ensureDir(root);
    await ensureDir(tempDir);

    Logger.debug(
        `[Skill] 单文件 SKILL.md 安装开始: source=${JSON.stringify(filePath)}, ` +
        `tempDir=${JSON.stringify(tempDir)}`,
    );

    try {
        await copy(resolvedFile, join(tempDir, SKILL_MD_FILENAME));
    } catch (error) {
        Logger.warn(
            `[Skill] 拷贝 SKILL.md 到暂存目录失败: ${tempDir}`,
            error,
        );
        await remove(tempDir).catch(() => undefined);
        throw error;
    }

    return finalizeSkillInstallFromStagedDir(tempDir, filePath, options);
}

/**
 * 从 SKILL.md 文本内容安装 Skill。
 *
 * 语义与 `installSkillFromSkillMdFile` 一致，只是内容已经在内存里。
 * 适用场景：远程下载回退、粘贴安装等。
 */
export async function installSkillFromSkillMdContent(
    content: string,
    options: InstallSkillOptions = {},
): Promise<InstalledSkill> {
    if (typeof content !== "string" || !content.trim()) {
        throwUnprocessable("SKILL.md 内容不能为空");
    }
    if (options.signal?.aborted) {
        throw makeAbortError("安装已取消：SKILL.md");
    }

    const root = globalSkillDir();
    const tempDir = join(root, `.install-md-${randomUUID()}`);

    await ensureDir(root);
    await ensureDir(tempDir);

    Logger.debug(
        `[Skill] 单文件 SKILL.md 内容安装开始: ` +
        `bytes=${Buffer.byteLength(content, "utf8")}, ` +
        `tempDir=${JSON.stringify(tempDir)}`,
    );

    try {
        await writeFile(
            join(tempDir, SKILL_MD_FILENAME),
            stripBom(content),
            "utf8",
        );
    } catch (error) {
        Logger.warn(
            `[Skill] 写入 SKILL.md 到暂存目录失败: ${tempDir}`,
            error,
        );
        await remove(tempDir).catch(() => undefined);
        throw error;
    }

    return finalizeSkillInstallFromStagedDir(tempDir, "inline:SKILL.md", options);
}

/**
 * 从 URL 下载 SKILL.md 并安装。
 *
 * - 只做"下载文本 + 单文件安装"，不解析 zip；
 * - `options.headers` 会原样透传给 fetch，可用于携带 Bearer token；
 * - `options.signal` 会同时用于 fetch 与安装阶段。
 */
export async function installSkillFromSkillMdUrl(
    url: string,
    options: InstallSkillOptions = {},
): Promise<InstalledSkill> {
    const trimmed = url.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
        throw new Error(`SKILL.md URL 非法: ${url}`);
    }
    if (options.signal?.aborted) {
        throw makeAbortError(`安装已取消：${trimmed}`);
    }

    const fetchImpl = globalThis.fetch;
    if (typeof fetchImpl !== "function") {
        throw new Error("当前运行环境缺少 fetch，无法下载 SKILL.md");
    }

    const headers = new Headers(options.headers ?? {});
    if (!headers.has("Accept")) {
        headers.set("Accept", "text/markdown, text/plain, */*");
    }
    if (!headers.has("User-Agent")) {
        headers.set("User-Agent", "unigen-skill-finder/1.0");
    }

    Logger.debug(
        `[Skill] 下载 SKILL.md: url=${JSON.stringify(trimmed)}` +
        (options.label ? `, label=${JSON.stringify(options.label)}` : ""),
    );

    let response: Response;
    try {
        response = await fetchImpl(trimmed, {
            method: "GET",
            headers,
            signal: options.signal,
        });
    } catch (error) {
        if (options.signal?.aborted || isAbortError(error)) {
            throw makeAbortError(`安装已取消：${trimmed}`);
        }
        throw error;
    }

    if (!response.ok) {
        throw new Error(
            `下载 SKILL.md 失败: HTTP ${response.status} ${response.statusText}`,
        );
    }

    const content = await response.text();
    return installSkillFromSkillMdContent(content, options);
}

/**
 * 远程安装 + SKILL.md 回退。
 *
 * 语义：
 * 1. 先按 `archiveUrl` 走远程归档安装（`remote.ts` 的 `installSkillFromUrl`）；
 * 2. 归档安装失败时，若 `options.skillMdUrl` 存在，则回退为"只下载 SKILL.md
 *    并作为单文件技能安装"；
 * 3. 两步都失败时抛错，`cause` 保留回退阶段的错误，原始错误放入 message，
 *    便于上层定位"归档失败"还是"回退也失败"。
 *
 * 调用方取消（`options.signal` 触发）不会被当作可回退的失败。
 */
export async function installSkillFromUrlWithFallback(
    archiveUrl: string,
    options: InstallSkillOptions = {},
): Promise<InstalledSkill> {
    const trimmed = archiveUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
        throw new Error(`Skill 来源 URL 非法: ${archiveUrl}`);
    }

    const fallbackUrl = options.skillMdUrl?.trim();

    const { installSkillFromUrl } = await import("./remote.js");

    try {
        return await installSkillFromUrl(trimmed, options);
    } catch (error) {
        if (options.signal?.aborted || isAbortError(error)) {
            throw isAbortError(error)
                ? error
                : makeAbortError(`安装已取消：${trimmed}`);
        }

        if (!fallbackUrl) {
            throw error;
        }

        Logger.warn(
            `[Skill] 归档安装失败，回退到 SKILL.md 单文件安装: ` +
            `archive=${JSON.stringify(trimmed)}, ` +
            `fallback=${JSON.stringify(fallbackUrl)}`,
            error,
        );

        try {
            return await installSkillFromSkillMdUrl(fallbackUrl, options);
        } catch (fallbackError) {
            Logger.error(
                `[Skill] SKILL.md 回退安装也失败: url=${JSON.stringify(fallbackUrl)}`,
                fallbackError,
            );

            const originalMessage =
                error instanceof Error ? error.message : String(error);
            const fallbackMessage =
                fallbackError instanceof Error
                    ? fallbackError.message
                    : String(fallbackError);

            const wrapped = new Error(
                `归档安装与 SKILL.md 回退安装均失败: ${originalMessage} | ${fallbackMessage}`,
            );
            (wrapped as Error & { cause?: unknown }).cause = fallbackError;
            throw wrapped;
        }
    }
}

/**
 * 安装事务的公共尾部：
 *
 * 前置约定：`stagedDir` 下已经有 `SKILL.md`，且 `stagedDir` 是 `globalSkillDir()`
 * 下的一次性目录（要么被本函数 move 到目标目录，要么被本函数清理）。
 *
 * 步骤：
 * 1. 预解析 SKILL.md（拿 `name`）、内置同名冲突校验；
 * 2. 目标目录已存在时先备份；
 * 3. 把 `stagedDir` 移动到目标目录；
 * 4. 重新解析目标目录中的 SKILL.md 并写入检索库；
 * 5. 成功清理备份。
 *
 * 任一步失败都会回滚：未落位的 `stagedDir` 被清理，已落位的目标目录被移除，
 * 备份被恢复。archive 安装与单文件安装共用本函数，避免事务语义漂移。
 */
async function finalizeSkillInstallFromStagedDir(
    stagedDir: string,
    source: string,
    options: InstallSkillOptions,
): Promise<InstalledSkill> {
    const root = globalSkillDir();
    const backupDir = join(root, `.backup-${randomUUID()}`);

    // 1) 预解析 + 内置同名校验。失败时清理暂存目录，不触碰目标目录。
    let dirName: string;
    let targetDir: string;
    try {
        if (options.signal?.aborted) {
            throw makeAbortError(`安装已取消：${source}`);
        }

        const stagedSkillMd = join(stagedDir, SKILL_MD_FILENAME);
        if (!(await pathExists(stagedSkillMd))) {
            throw new Error("暂存目录缺少 SKILL.md");
        }

        const staged = await parseSkillFile(stagedSkillMd, root);
        if (!staged) {
            throwUnprocessable(
                "安装的 Skill 无效（缺少 name/description 或正文）",
            );
        }

        dirName = safeInstallDirName(staged.name);
        targetDir = join(root, dirName);

        Logger.debug(
            `[Skill] 解析完成: name=${JSON.stringify(staged.name)}, ` +
            `dirName=${JSON.stringify(dirName)}, ` +
            `target=${JSON.stringify(targetDir)}`,
        );

        await assertNoBuiltinNameConflict(staged.name, root);
    } catch (error) {
        Logger.warn(
            `[Skill] 暂存目录处理失败，已清理: ${stagedDir}`,
            error,
        );
        await remove(stagedDir).catch(() => undefined);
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
            await remove(stagedDir).catch(() => undefined);
            throw error;
        }
    }

    // 3) 落位。
    try {
        await move(stagedDir, targetDir, { overwrite: false });
    } catch (error) {
        Logger.error(
            `[Skill] 移动暂存目录失败，尝试恢复旧目录: ${targetDir}`,
            error,
        );
        await remove(stagedDir).catch(() => undefined);
        await restoreBackup(backupDir, targetDir, backedUp);
        throw error;
    }

    // 4) 解析目标目录中的 SKILL.md 并写入检索库（addSkill 内部按 id 先删后加，
    //    避免重复行）。
    let installedSkillId: string | undefined;
    let installedSkillName: string | undefined;

    try {
        const scanned = await parseSkillFile(
            join(targetDir, SKILL_MD_FILENAME),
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
        source,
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