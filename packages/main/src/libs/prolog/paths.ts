import { MetaDirname } from '$libs/const.js';
import type { IProjectContext } from '$libs/project/type.js';
import { throwPrecondition } from '$libs/utils/err.js';
import nodePath from 'node:path';

/**
 * 项目级 Prolog 文件目录约定（文件即真相源，文件路径即实例身份）。
 *
 *   <项目根>/<MetaDirname>/prolog/main.pl   ← 默认 .pl 文件
 *
 * 除默认文件外，工具层可以指定项目内其它 .pl 文件；每个文件对应一个
 * 独立的 Prolog 实例（独立 worker 槽位与独立 session service）。
 */
export const PROLOG_SUBDIR = 'prolog';
export const PROLOG_MAIN_FILE = 'main.pl';

export function getPrologDirFromBasePath(basePath: string): string {
    return nodePath.join(basePath, MetaDirname, PROLOG_SUBDIR);
}

/**
 * 取默认 .pl 文件绝对路径。
 * （无 instanceId 概念：实例身份就是文件路径本身。）
 */
export function getPrologMainFileFromBasePath(basePath: string): string {
    return nodePath.join(getPrologDirFromBasePath(basePath), PROLOG_MAIN_FILE);
}

export function getProjectPrologDir(prj: IProjectContext): string {
    return prj.getPath([MetaDirname, PROLOG_SUBDIR]);
}

export function getProjectPrologMainFile(prj: IProjectContext): string {
    return prj.getPath([MetaDirname, PROLOG_SUBDIR, PROLOG_MAIN_FILE]);
}

/**
 * 以 .pl 文件绝对路径为实例身份，构造内部 key。
 *
 * 用途：
 *  - `SwiplManager` 内部 `instanceRefs` Map 的 key；
 *  - `SwiplInstance.type` 的正文部分（`makeSwiplServiceType` 再加 `swipl:` 前缀）。
 *
 * 统一 `resolve` 归一相对段；Windows 文件系统大小写不敏感，再统一小写，
 * 避免同一文件被当成两个实例。
 */
export function makePrologFileKey(filePath: string): string {
    const abs = nodePath.resolve(filePath);
    return nodePath.sep === '\\' ? abs.toLowerCase() : abs;
}

/**
 * 把工具层传入的 `file` 参数解析为项目内部的绝对路径：
 *  - 缺省使用约定路径 <meta>/prolog/main.pl；
 *  - 相对路径按项目根解析；
 *  - 绝对路径也要求最终位于项目目录内（避免读写项目外任意文件）。
 */
export function resolvePrologFileInsideBasePath(
    basePath: string,
    file?: string,
): string {
    const trimmed = file?.trim();
    const candidate = trimmed
        ? nodePath.resolve(basePath, trimmed)
        : getPrologMainFileFromBasePath(basePath);

    const rel = nodePath.relative(basePath, candidate);
    if (!rel || rel.startsWith('..') || nodePath.isAbsolute(rel)) {
        throwPrecondition(`Prolog 文件路径必须位于项目内部: ${file}`);
    }

    return candidate;
}