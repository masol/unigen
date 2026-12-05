// packages/main/src/libs/loader/project-type/project-meta.ts
import { MetaDirname } from '$libs/const.js';
import type { IProjectContext } from '$libs/project/type.js';
import { secondConfig } from '$libs/store/second.js';
import { knowledgeCenter } from '$libs/utils/kc.js';
import {
    projectTypeSchema,
    type ProjectType,
} from '$types/shared/template/prjtype.js';
import type {
    ProjectTypeMeta,
    PublishProjectTypeResult,
    UpdateProjectTypeMetaInput,
} from '$types/shared/template/project-type-meta.js';
import {
    projectActivityDataSchema,
    type ProjectActivityData,
} from '$types/shared/template/project.js';
import Logger from 'electron-log/main.js';
import {
    copy,
    ensureDir,
    move,
    pathExists,
    remove,
} from 'fs-extra';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { confirmProjectTypeOverwrite } from './confirm.js';
import { ENTRY_FILE, TEMP_PREFIX, TYPE_FILE, TYPE_TXT } from './constants.js';
import { readProjectTypeEntry, toClientProjectType } from './entry.js';
import {
    assertProjectTypeIdNotReserved,
    assertSafeProjectTypeId,
} from './id.js';
import {
    readJsonFile,
    writeFileAtomic,
    writeJsonAtomic,
} from './json.js';
import { findProjectTypeDirById, refreshTemplateCache } from './registry.js';

function parseProjectActivityData(
    raw: unknown,
    filePath: string,
): ProjectActivityData {
    const parsed = projectActivityDataSchema.safeParse(raw);
    if (!parsed.success) {
        throw new Error(
            `${TYPE_FILE} 格式非法 (${filePath}): ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }
    return parsed.data;
}

async function readProjectActivityDataAt(
    filePath: string,
): Promise<ProjectActivityData> {
    const raw = await readJsonFile(filePath);
    return parseProjectActivityData(raw, filePath);
}

/** 从 meta/type.txt 读取项目类型 id（纯文本，单值）。 */
async function readProjectTypeId(prj: IProjectContext): Promise<string> {
    const filePath = prj.getPath([MetaDirname, TYPE_TXT]);

    if (!(await pathExists(filePath))) {
        throw new Error(`未找到 ${TYPE_TXT}: ${filePath}`);
    }

    const raw = await readFile(filePath, 'utf-8');
    const id = raw.trim();
    if (!id) {
        throw new Error(`${TYPE_TXT} 内容为空: ${filePath}`);
    }

    return assertSafeProjectTypeId(id);
}

async function readProjectActivityData(
    prj: IProjectContext,
): Promise<ProjectActivityData> {
    const filePath = prj.getPath([MetaDirname, TYPE_FILE]);
    if (!(await pathExists(filePath))) {
        throw new Error(`未找到 ${TYPE_FILE}: ${filePath}`);
    }
    return readProjectActivityDataAt(filePath);
}

async function readOptionalProjectActivityData(
    prj: IProjectContext,
): Promise<ProjectActivityData | null> {
    const filePath = prj.getPath([MetaDirname, TYPE_FILE]);
    if (!(await pathExists(filePath))) {
        return null;
    }
    return readProjectActivityDataAt(filePath);
}

/**
 * 从项目级 type.json 动态合成 entry（等价于 entry.json 的载荷，但项目侧不存在物理文件）。
 *
 * 对应关系：
 * - id            ← meta/type.txt
 * - name          ← type.header.title
 * - description   ← type.header.detail
 * - icon          ← type.icon
 */
function projectTypeFromActivityData(
    id: string,
    type: ProjectActivityData,
): ProjectType {
    const entry: ProjectType = {
        id,
        name: type.header.title.trim(),
        description: type.header.detail,
        icon: type.icon.trim(),
    };

    const parsed = projectTypeSchema.safeParse(entry);
    if (!parsed.success) {
        throw new Error(
            `entry.json 动态合成校验失败: ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }

    return parsed.data;
}

export async function readProjectTypeMeta(
    prj: IProjectContext,
): Promise<ProjectTypeMeta> {
    const id = await readProjectTypeId(prj);
    const type = await readProjectActivityData(prj);

    return { entry: projectTypeFromActivityData(id, type), type };
}

/**
 * 编辑项目专属 meta 下的 type.txt / type.json。
 *
 * 规则：
 * - id 保存到 meta/type.txt（纯文本，单值）；
 * - name / description 同步到 type.json.header.title / header.detail；
 * - icon 同步到 type.json.icon；
 * - requirements 不参与 UI 编辑，原样保留；若显式传入则覆盖。
 */
export async function updateProjectTypeMeta(
    prj: IProjectContext,
    input: UpdateProjectTypeMetaInput,
): Promise<ProjectTypeMeta> {
    const id = assertSafeProjectTypeId(input.id);
    const name = input.name.trim();
    const description = input.description.trim();
    const icon = input.icon.trim();

    if (!name) {
        throw new Error('项目类型名称不能为空');
    }
    if (!icon) {
        throw new Error('项目类型图标不能为空');
    }

    const existing = await readOptionalProjectActivityData(prj);
    const prevTitle = existing?.header.title;
    const prevIcon = existing?.icon;

    const base: ProjectActivityData = existing ?? {
        icon,
        statusText: name,
        header: { title: name, detail: description },
    };

    const nextType: ProjectActivityData = {
        ...base,
        icon,
        statusText:
            base.statusText === prevTitle ? name : base.statusText,
        header: {
            ...base.header,
            title: name,
            detail: description,
        },
    };

    if (input.requirements !== undefined) {
        nextType.requirements = input.requirements;
    }

    const parsed = projectActivityDataSchema.safeParse(nextType);
    if (!parsed.success) {
        throw new Error(
            `${TYPE_FILE} 格式非法: ${parsed.error.issues
                .map((i) => i.message)
                .join('; ')}`,
        );
    }

    await writeFileAtomic(prj.getPath([MetaDirname, TYPE_TXT]), id);
    await writeJsonAtomic(prj.getPath([MetaDirname, TYPE_FILE]), parsed.data);

    if (prevIcon !== icon) {
        try {
            secondConfig().updateProjectIcon(
                dirname(prj.getPath([MetaDirname])),
                icon,
            );
        } catch (err) {
            Logger.warn('[ProjectType] 同步最近项目图标失败', err);
        }
    }

    return {
        entry: projectTypeFromActivityData(id, parsed.data),
        type: parsed.data,
    };
}

/**
 * 将当前项目 meta 发布为全局项目类型。
 *
 * 按约定：
 * - 项目侧没有 entry.json，发布时基于 meta/type.txt + meta/type.json 动态生成；
 * - 发布目标目录为 kcPath/<id>；
 * - 仅落盘动态生成的 entry.json、校验后的 type.json、以及 meta/pac/（若存在）；
 *   其它项目级文件忽略，避免把非项目类型资产带入 kc；
 * - 若 kcPath 或 resourcePath 下已存在同 id，则通过 UI_clarify(confirm) 询问是否覆盖；
 *   覆盖内置版本时明确提示“卸载自定义版本后可恢复”；
 *   写入始终只写 kcPath，不修改 resourcePath。
 * - `blank` 为保留 id，禁止发布覆盖。
 */
export async function publishProjectTypeFromMeta(
    prj: IProjectContext,
): Promise<PublishProjectTypeResult> {
    const id = await readProjectTypeId(prj);
    assertProjectTypeIdNotReserved(id);

    const type = await readProjectActivityData(prj);
    const entry = projectTypeFromActivityData(id, type);

    const targetDir = join(knowledgeCenter.kcPath, id);
    const existingKcDir = await findProjectTypeDirById(
        knowledgeCenter.kcPath,
        id,
    );
    const existingResourceDir = await findProjectTypeDirById(
        knowledgeCenter.resourcePath,
        id,
    );
    const targetExists = await pathExists(targetDir);

    const replacingExisting = Boolean(existingKcDir || targetExists);
    const shadowsBuiltin = Boolean(existingResourceDir);

    if (replacingExisting || shadowsBuiltin) {
        const confirmed = await confirmProjectTypeOverwrite(prj, entry, {
            action: 'publish',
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
        // 动态生成 entry.json（仅落发布目录，项目侧不存在）。
        await writeJsonAtomic(join(tempDir, ENTRY_FILE), entry);

        // 写入校验后的 type.json。
        await writeJsonAtomic(join(tempDir, TYPE_FILE), type);

        // 仅拷贝 pac 子目录（若存在），其它项目级文件忽略。
        const pacSource = prj.getPath([MetaDirname, 'pac']);
        if (await pathExists(pacSource)) {
            await copy(pacSource, join(tempDir, 'pac'), {
                recursive: true,
            });
        }

        // 复验生成产物，确保 entry.json 与目标 id 一致且 type.json 仍可解析。
        const installedEntry = await readProjectTypeEntry(tempDir);
        if (installedEntry.id !== id) {
            throw new Error(
                `发布后 entry.json id 不一致: ${installedEntry.id} !== ${id}`,
            );
        }
        await readProjectActivityDataAt(join(tempDir, TYPE_FILE));

        const dirsToRemove = new Set<string>();
        if (existingKcDir) {
            dirsToRemove.add(existingKcDir);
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
        Logger.info(`[ProjectType] 已发布 ${id} -> ${targetDir}`);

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