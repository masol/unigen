import { MetaDirname } from '$libs/const.js';
import type { IProjectContext } from '$libs/project/type.js';
import nodePath from 'node:path';

/**
 * 项目级 Z3 文件目录约定。
 *
 *   <项目根>/<MetaDirname>/z3/main.smt2
 *
 * LLM 可直接维护该默认文件，也可在工具参数中指定项目内其它 .smt2 文件。
 */
export const Z3_SUBDIR = 'z3';
export const Z3_DEFAULT_FILE = 'main.smt2';

export function getProjectZ3Dir(prj: IProjectContext): string {
    return prj.getPath([MetaDirname, Z3_SUBDIR]);
}

export function getProjectZ3MainFile(prj: IProjectContext): string {
    return prj.getPath([MetaDirname, Z3_SUBDIR, Z3_DEFAULT_FILE]);
}

export function getZ3DirFromBasePath(basePath: string): string {
    return nodePath.join(basePath, MetaDirname, Z3_SUBDIR);
}

export function getZ3MainFileFromBasePath(basePath: string): string {
    return nodePath.join(basePath, MetaDirname, Z3_SUBDIR, Z3_DEFAULT_FILE);
}