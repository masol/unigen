import { MetaDirname } from '$libs/const.js';
import type { IProjectContext } from '$libs/project/type.js';
import nodePath from 'node:path';

/**
 * 项目级 Prolog 知识库的目录约定。
 *
 * 真实位置由上层项目上下文决定，通常等价于：
 *   <项目根>/metadir/prolog/main.pl
 *
 * 本文件是该约定的**唯一**维护处；如需调整，只改这里。
 */

export const PROLOG_SUBDIR = 'prolog';
export const PROLOG_MAIN_FILE = 'main.pl';

/**
 * 从 `basePath`（项目根目录）计算项目级 Prolog 目录。
 * 供 `SwiplService.ensureSwipl(basePath)` 内部使用。
 */
export function getPrologDirFromBasePath(basePath: string): string {
    return nodePath.join(basePath, MetaDirname, PROLOG_SUBDIR);
}

/**
 * 从 `basePath`（项目根目录）计算主 `.pl` 文件路径。
 */
export function getPrologMainFileFromBasePath(basePath: string): string {
    return nodePath.join(getPrologDirFromBasePath(basePath), PROLOG_MAIN_FILE);
}

/**
 * 从 `IProjectContext` 直接计算项目级 Prolog 目录。
 */
export function getProjectPrologDir(prj: IProjectContext): string {
    return prj.getPath([MetaDirname, PROLOG_SUBDIR]);
}

/**
 * 从 `IProjectContext` 直接计算主 `.pl` 文件路径。
 * 若项目的目录约定与上面的 `PROLOG_META_DIR / PROLOG_SUBDIR / PROLOG_MAIN_FILE`
 * 一致，则结果与 `getPrologMainFileFromBasePath(basePath)` 相同。
 */
export function getProjectPrologMainFile(prj: IProjectContext): string {
    return prj.getPath([MetaDirname, PROLOG_SUBDIR, PROLOG_MAIN_FILE]);
}