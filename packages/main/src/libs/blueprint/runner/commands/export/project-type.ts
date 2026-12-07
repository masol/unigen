// packages/main/src/libs/blueprint/runner/commands/export/project-type.ts
//
// 项目模板打包准备。
//
// 目标结构（临时目录内）：
//   <tmpRoot>/
//     <packageId>/
//       pac/
//         index.md            ← 必需，front-matter 含 name/description（可空）
//         ...
//       type.json (或缺省 type.txt)
//       entry.json           ← 强约束：必须进包（缺失自动生成默认）
//
// packageId 决议顺序：
//   1) 显式 --type 参数（合法时）；
//   2) 源目录下 entry.json 中的 id（合法时）；
//   3) randomUUID()。
//
// 无论是否显式 --dir，sourceDir 的 basename 一律不参与决议：
//   - 默认源目录恒为 MetaDirname（"meta"），所有导出包的顶层目录若都叫 meta
//     显然没有任何"项目模板名"的语义；
//   - 用户手写的 --dir 目录名（my-plugin / workspace 之类）重复度同样极高，
//     拿它当包名会导致多次导出互相撞名。
//   缺失可用名字时回落到 UUID，保证每次导出相互独立。
//
// 关于 pac/index.md front-matter：
//   - name / description 缺省或空串 → 使用默认标题 / 空描述，不抛错；
//   - 需要 AI 增强（如从正文再提炼）时，通过 TypeEnrichHook 注入，
//     当前默认 noopEnrich 不做任何增强；
//   - 只有 pac/index.md 文件本身缺失才是硬错误。
//
// 关于 type.txt：
//   旧格式，已不再打进包；元信息统一由 type.json 承载。

import { extractFrontMatter } from '$libs/blueprint/capability/local/compiler/frontmatter.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import type { IRunnerContext } from '$types/blueprint/context.js';
import fsExtra from 'fs-extra';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

/** 缺省 type.json 中使用的固定图标（@tabler/icons-svelte） */
export const DEFAULT_TYPE_ICON = 'IconRobot';
/** 缺省标题（pac/index.md front-matter 未提供 name 时使用） */
export const DEFAULT_TITLE = '未命名项目模板';
/** 缺省描述（pac/index.md front-matter 未提供 description 时使用） */
export const DEFAULT_DETAIL = '';

/** title / statusText 截断宽度 */
const TITLE_MAX = 40;
/** detail 截断宽度 */
const DETAIL_MAX = 160;

/**
 * 完整项目模板模式下从源目录可选拷贝到包根的文件。
 *
 * 注意：type.txt 是旧格式，已不再打包；元信息统一由 type.json 承载。
 */
const PROJECT_TYPE_OPTIONAL_FILES = [
    'type.json',
    'entry.json',
] as const;

/**
 * 判断名称能否安全用作 zip 内顶层子目录名。
 * 允许 unicode，拒绝空 / 点 / 控制字符 / 常见非法字符。
 */
export function isValidPackageDirName(name: string): boolean {
    if (!name || name === '.' || name === '..') return false;
    if (name.length > 200) return false;
    // eslint-disable-next-line no-control-regex
    return !/[<>:"/\\|?*\x00-\x1f]/.test(name);
}

export interface ResolvePackageIdOptions {
    /** 显式 --type 参数（若合法则优先使用） */
    typeName?: string;
}

/**
 * 决议 packageId（决定 zip 内顶层子目录名）。
 *
 * 优先级：
 *   1) 显式 --type 参数（合法时）；
 *   2) entry.json.id（存在且合法时）；
 *   3) randomUUID()。
 *
 * 说明：
 *   - sourceDir 的目录名一律**不**参与决议 —— 默认源目录恒为 "meta"，
 *     `--dir` 指向的目录名（如 my-plugin、workspace 之类）重复度同样极高，
 *     拿它们当包名既无区分度，也会让多个导出包撞名；
 *   - 缺少可用的显式 / 元信息名时一律回落 UUID，保证每次导出相互独立。
 */
export async function resolvePackageId(
    sourceDir: string,
    options: ResolvePackageIdOptions = {},
): Promise<string> {
    const { typeName } = options;

    if (typeof typeName === 'string') {
        const trimmed = typeName.trim();
        if (trimmed !== '' && isValidPackageDirName(trimmed)) {
            return trimmed;
        }
    }

    const entryPath = join(sourceDir, 'entry.json');
    if (await fsExtra.pathExists(entryPath)) {
        try {
            const raw = await fs.readFile(entryPath, 'utf-8');
            const parsed = JSON.parse(raw) as { id?: unknown };
            if (typeof parsed.id === 'string' && isValidPackageDirName(parsed.id)) {
                return parsed.id;
            }
        } catch {
            // 解析失败 → 回退到 UUID
        }
    }

    return randomUUID();
}

/**
 * 完整项目模板：从 sourceDir 拷贝 pac/ 与 type.json / entry.json（存在则拷贝）到 packageDir。
 *
 * type.txt 旧格式已不再打包。
 */
export async function copyProjectType(
    sourceDir: string,
    packageDir: string,
): Promise<void> {
    const pacSrc = join(sourceDir, 'pac');
    if (!(await fsExtra.pathExists(pacSrc))) {
        throwUnprocessable(`源目录缺少 pac 子目录: ${pacSrc}`);
    }
    await fsExtra.copy(pacSrc, join(packageDir, 'pac'));

    for (const name of PROJECT_TYPE_OPTIONAL_FILES) {
        const src = join(sourceDir, name);
        if (await fsExtra.pathExists(src)) {
            await fsExtra.copy(src, join(packageDir, name));
        }
    }
}

/**
 * `--dir` 模式：将 sourceDir 内容视为 pac 内容，直接拷到 <packageDir>/pac/ 下。
 */
export async function copyAsPac(
    sourceDir: string,
    packageDir: string,
): Promise<void> {
    const pacDest = join(packageDir, 'pac');
    await fsExtra.ensureDir(pacDest);
    await fsExtra.copy(sourceDir, pacDest);
}

export interface PacIndexMeta {
    name: string;
    description: string;
}

/**
 * 读取 pac/index.md 的 front-matter。
 *
 * - 文件缺失 → 抛错（无 pac 入口，无法打包）；
 * - name/description 缺失或空串 → 返回空串，由上层回落到默认值，不抛错。
 */
export async function readPacIndexMeta(
    packageDir: string,
): Promise<PacIndexMeta> {
    const indexPath = join(packageDir, 'pac', 'index.md');
    if (!(await fsExtra.pathExists(indexPath))) {
        throwUnprocessable(`缺少必需文件 pac/index.md（${indexPath}）`);
    }

    const { fm } = await extractFrontMatter(indexPath);
    const fmAny = fm as unknown as Record<string, unknown>;
    const name = typeof fmAny.name === 'string' ? fmAny.name.trim() : '';
    const description =
        typeof fmAny.description === 'string' ? fmAny.description.trim() : '';
    return { name, description };
}

/* ───── 元信息增强接口（预留，供未来 AI 补全） ───── */

export interface TypeEnrichResult {
    title?: string;
    detail?: string;
    icon?: string;
}

export type TypeEnrichHook = (args: {
    packageDir: string;
    pacMeta: PacIndexMeta;
    ctx: IRunnerContext;
}) => Promise<TypeEnrichResult>;

/** 默认不增强：直接复用 front-matter 截断结果。 */
export const noopEnrich: TypeEnrichHook = async () => ({});

export interface ResolvedMeta {
    title: string;
    detail: string;
    icon: string;
}

/**
 * 保证 packageDir 里存在 type.json 和 entry.json（缺失则生成默认）。
 *
 * - type.json 仅在缺失时生成；type.txt 旧格式不再打包，也不参与判断；
 * - entry.json **必须存在**（缺失则按默认生成）；
 * - 传入 enrich 可覆盖 title/detail/icon（AI 增强等）。
 */
export async function ensureMetaFiles(
    packageDir: string,
    packageId: string,
    pacMeta: PacIndexMeta,
    ctx: IRunnerContext,
    enrich: TypeEnrichHook = noopEnrich,
): Promise<ResolvedMeta> {
    // 关键：显式声明 fallback 的返回类型为 TypeEnrichResult，
    // 避免推断成 TypeEnrichResult | {} 导致 title/detail/icon 无法访问。
    const enriched: TypeEnrichResult = await enrich({
        packageDir,
        pacMeta,
        ctx,
    }).catch((): TypeEnrichResult => ({}));

    const title =
        truncate(enriched.title ?? pacMeta.name, TITLE_MAX) || DEFAULT_TITLE;
    const detail =
        truncate(enriched.detail ?? pacMeta.description, DETAIL_MAX) ||
        DEFAULT_DETAIL;
    const icon = enriched.icon || DEFAULT_TYPE_ICON;

    const jsonPath = join(packageDir, 'type.json');
    const hasTypeJson = await fsExtra.pathExists(jsonPath);
    if (!hasTypeJson) {
        const payload = {
            icon,
            statusText: title,
            header: { title, detail },
        };
        await fs.writeFile(jsonPath, JSON.stringify(payload, null, 4), 'utf-8');
    }

    const entryPath = join(packageDir, 'entry.json');
    if (!(await fsExtra.pathExists(entryPath))) {
        const payload = {
            name: title,
            id: packageId,
            icon,
            description: detail,
        };
        await fs.writeFile(entryPath, JSON.stringify(payload, null, 4), 'utf-8');
    }

    return { title, detail, icon };
}

function truncate(s: string, max: number): string {
    const t = (s ?? '').trim();
    if (!t) return '';
    if (t.length <= max) return t;
    return t.slice(0, max).trimEnd() + '…';
}