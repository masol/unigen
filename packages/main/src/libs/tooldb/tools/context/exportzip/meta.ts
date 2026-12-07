// packages/main/src/libs/tooldb/tools/context/exportzip/meta.ts
import { extractFrontMatter } from '$libs/blueprint/capability/local/compiler/frontmatter.js';
import fsExtra from 'fs-extra';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import {
    DEFAULT_DETAIL,
    DEFAULT_TITLE,
    DEFAULT_TYPE_ICON,
    DETAIL_MAX,
    TITLE_MAX,
} from './constants.js';

export interface PacIndexMeta {
    name: string;
    description: string;
}

export interface ResolvedPackageMeta {
    title: string;
    detail: string;
    icon: string;
}

/**
 * 读取 pac/index.md front-matter。
 *
 * - pac/index.md 必须存在，它是项目模板的入口；
 * - name / description 允许为空，由上层回落到默认值。
 */
export async function readPacIndexMeta(
    packageDir: string,
): Promise<PacIndexMeta> {
    const indexPath = join(packageDir, 'pac', 'index.md');
    if (!(await fsExtra.pathExists(indexPath))) {
        throw new Error(`缺少必需文件 pac/index.md（${indexPath}）`);
    }

    const { fm } = await extractFrontMatter(indexPath);
    const fmAny = fm as unknown as Record<string, unknown>;

    const name = typeof fmAny.name === 'string' ? fmAny.name.trim() : '';
    const description =
        typeof fmAny.description === 'string'
            ? fmAny.description.trim()
            : '';

    return { name, description };
}

/**
 * 写入安装项目模板所需的 type.json / entry.json。
 *
 * 每次安装使用调用方传入的随机 packageId，不做任何已有 id 复用。
 */
export async function writeProjectTypeMeta(
    packageDir: string,
    packageId: string,
    pacMeta: PacIndexMeta,
): Promise<ResolvedPackageMeta> {
    const title = truncate(pacMeta.name, TITLE_MAX) || DEFAULT_TITLE;
    const detail =
        truncate(pacMeta.description, DETAIL_MAX) || DEFAULT_DETAIL;
    const icon = DEFAULT_TYPE_ICON;

    const typePayload = {
        icon,
        statusText: title,
        header: { title, detail },
    };
    await fs.writeFile(
        join(packageDir, 'type.json'),
        JSON.stringify(typePayload, null, 4),
        'utf-8',
    );

    const entryPayload = {
        name: title,
        id: packageId,
        icon,
        description: detail,
    };
    await fs.writeFile(
        join(packageDir, 'entry.json'),
        JSON.stringify(entryPayload, null, 4),
        'utf-8',
    );

    return { title, detail, icon };
}

function truncate(s: string, max: number): string {
    const t = (s ?? '').trim();
    if (!t) return '';
    if (t.length <= max) return t;
    return t.slice(0, max).trimEnd() + '…';
}