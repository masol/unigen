import { MetaDirname } from '$libs/const.js';
import type { IProjectContext } from '$libs/project/type.js';
import nodePath from 'node:path';

/**
 * 项目级 Prolog 文件目录约定。
 *
 * 新模型：文件本身是真相源（由 LLM 维护），不再有 SQLite / main.pl 快照之分。
 *
 *   <项目根>/<MetaDirname>/prolog/main.pl            ← instanceId = 'default'
 *   <项目根>/<MetaDirname>/prolog/main.<id>.pl       ← 其它 instance
 *
 * `default` 保持既有路径 `main.pl` 不变；其它 instance 走独立文件名，
 * 避免多 instance 时互相覆盖。
 */
export const PROLOG_SUBDIR = 'prolog';
export const PROLOG_MAIN_FILE = 'main.pl';
export const PROLOG_DEFAULT_INSTANCE_ID = 'default';

/**
 * instanceId 编进文件名时允许的最大字面长度（超出后截断 + 短哈希）。
 * 目的是避免超长 instanceId 触发文件系统 ENAMETOOLONG。
 */
const MAX_INSTANCE_TOKEN_LEN = 64;

export function getPrologDirFromBasePath(basePath: string): string {
    return nodePath.join(basePath, MetaDirname, PROLOG_SUBDIR);
}

/**
 * 取某 instance 的 .pl 文件绝对路径。
 *
 * `instanceId` 缺省按 `'default'` 处理（与 tool 层的缺省值一致）。
 */
export function getPrologMainFileFromBasePath(
    basePath: string,
    instanceId?: string,
): string {
    return nodePath.join(
        getPrologDirFromBasePath(basePath),
        getPrologMainFileName(instanceId),
    );
}

export function getProjectPrologDir(prj: IProjectContext): string {
    return prj.getPath([MetaDirname, PROLOG_SUBDIR]);
}

export function getProjectPrologMainFile(
    prj: IProjectContext,
    instanceId?: string,
): string {
    return prj.getPath([
        MetaDirname,
        PROLOG_SUBDIR,
        getPrologMainFileName(instanceId),
    ]);
}

/**
 * 计算某 instance 的文件名（不含目录）。
 *
 * - 空白 / 空串按 `'default'` 归一（与 `SwiplManager.ensureSwipl` 同口径）；
 * - `'default'` → `main.pl`（历史路径不变）；
 * - 其它 → `main.<token>.pl`。
 *
 * token 由 `encodeInstanceIdForFileName` 保证是安全的单段文件名：
 * instanceId 来自用户/LLM，直接拼进路径会出现路径穿越与非法字符问题；
 * 同一段 token 对 "不同 instanceId" 保持单射，避免两份文件互相覆盖。
 */
export function getPrologMainFileName(instanceId?: string): string {
    const id = instanceId?.trim() || PROLOG_DEFAULT_INSTANCE_ID;
    if (id === PROLOG_DEFAULT_INSTANCE_ID) return PROLOG_MAIN_FILE;
    return `main.${encodeInstanceIdForFileName(id)}.pl`;
}

/**
 * 把 instanceId 编码成可用作文件名的一段 token。
 *
 * - 仅保留 `[A-Za-z0-9._-]`，其余字符替换为 `_`；
 * - 发生替换或超长截断时，追加原串的 32bit 短哈希，避免编码后撞车。
 */
function encodeInstanceIdForFileName(instanceId: string): string {
    const safe = instanceId.replace(/[^A-Za-z0-9._-]/g, '_');
    if (safe === instanceId && safe.length <= MAX_INSTANCE_TOKEN_LEN) {
        return safe;
    }
    const head = safe.slice(0, MAX_INSTANCE_TOKEN_LEN);
    return `${head}-${shortHashHex(instanceId)}`;
}

/** djb2 变体：确定性、无依赖，用于区分"编码后撞车"的 instanceId。 */
function shortHashHex(input: string): string {
    let h = 5381;
    for (let i = 0; i < input.length; i += 1) {
        h = ((h * 33) ^ input.charCodeAt(i)) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

/**
 * 构造 Prolog instance 的复合标识（长度前缀，保证单射）。
 *
 * 用途：
 *  - `SwiplManager` 内部 `instanceRefs` Map 的 key；
 *  - `SwiplInstance.type` 的正文部分（`makeSwiplServiceType` 再加 `swipl:` 前缀）。
 */
export function makePrologInstanceKey(
    basePath: string,
    instanceId: string,
): string {
    return `${basePath.length}:${basePath}:${instanceId}`;
}