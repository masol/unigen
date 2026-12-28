import { MetaDirname } from '$libs/const.js';
import type { IProjectContext } from '$libs/project/type.js';
import nodePath from 'node:path';

/**
 * 项目级 Prolog 快照目录约定。
 *
 * 真相源在 SQLite（PrjDB.prolog_* 表），这里只管理 main.pl 快照路径：
 *   <项目根>/<MetaDirname>/prolog/main.pl            ← instanceId = 'default'
 *   <项目根>/<MetaDirname>/prolog/main.<id>.pl       ← 其它 instance
 *
 * 它由 instance.flush() 从 clause 池构建，供人工排查与后续 Lance 同步参考。
 *
 * ⚠️ 历史实现所有 instance 共用同一个 `main.pl`，多 instance 项目里两个
 *    instance 的 flush 会互相覆盖对方快照（人工排查时看到的内容等价于
 *    "最后一次 flush 的那个 instance"，极易误导）。默认 instance 仍写
 *    `main.pl`（保持既有路径不变），其它 instance 走独立文件名。
 *
 * 说明：历史版本曾用 `<MetaDirname>/prolog/instances/<id>.json` 存每实例
 * JSON 文件；该机制已废弃（仍存在的磁盘文件不再读取），本文件不再提供
 * 对应路径 API。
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
 * 取某 instance 的 main.pl 快照绝对路径。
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
 * 计算某 instance 的快照文件名（不含目录）。
 *
 * - 空白 / 空串按 `'default'` 归一（与 `SwiplManager.ensureSwipl` 同口径）；
 * - `'default'` → `main.pl`（历史路径不变）；
 * - 其它 → `main.<token>.pl`。
 *
 * token 由 `encodeInstanceIdForFileName` 保证是**安全的单段文件名**：
 * instanceId 来自用户/LLM（SQLite 里是任意 text），直接拼进路径会出现
 * 路径穿越（`../../evil`）与非法字符问题；同时同一段 token 必须对
 * "不同 instanceId" 保持单射，避免两份快照互相覆盖。
 */
export function getPrologMainFileName(instanceId?: string): string {
    const id = instanceId?.trim() || PROLOG_DEFAULT_INSTANCE_ID;
    if (id === PROLOG_DEFAULT_INSTANCE_ID) return PROLOG_MAIN_FILE;
    return `main.${encodeInstanceIdForFileName(id)}.pl`;
}

/**
 * 把 instanceId 编码成可用作文件名的一段 token。
 *
 * - 仅保留 `[A-Za-z0-9._-]`，其余字符替换为 `_`（杜绝路径分隔符 / 控制字符 /
 *   Windows 保留字符导致的非法文件名与路径穿越）；
 * - 发生替换或超长截断时，追加原串的 32bit 短哈希 —— 否则 `"a/b"` 与
 *   `"a_b"` 会编码成同一个 token，两份快照互相覆盖。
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
 * 构造 Prolog instance 的复合标识。
 *
 * 用途：
 *  - `SwiplManager` 内部 `instanceRefs` Map 的 key（缓存查找 / 反查）；
 *  - `SwiplInstance.type` 的正文部分（`makeSwiplServiceType` 会再加
 *    `swipl:` 前缀，与其它服务类型在 services 容器里隔离）。
 *
 * ## 为什么不用 `basePath + "::" + instanceId`
 *
 * `basePath`（项目根路径）与 `instanceId`（SQLite text 不限字符集）都允许
 * 任意字符（含 ":"、"::"）。直接拼接会产生歧义：
 *   - 输入 ("a::b", "c") → "a::b::c"；
 *   - 输入 ("a",    "b::c") → "a::b::c"。
 * 两条逻辑不同的 (basePath, instanceId) 会撞到同一个 key：
 *   - services 容器按 type 寻址 → 拿到错误 instance；
 *   - manager `instanceRefs` → 命中别人的缓存、反查回去得到错误 basePath。
 *
 * ## 实现
 *
 * 用 basePath 长度前缀把 basePath 的结束位置显式标出来：
 *
 *     <L>:<basePath>:<instanceId>
 *
 *  - 读取方先读 4 位 `L`，再按 L 个 code unit 精确取其后的 basePath；
 *  - `:` 仅作分隔，`basePath` 自身包含多少个 `:` 都不影响解析；
 *  - `instanceId` 位于尾部，尾部即边界，无需再编码；
 *  - (basePath, instanceId) → key 严格单射（不同输入必不同输出）。
 *
 * 长度用 `basePath.length`（JS UTF-16 code unit 数），与字符串 `slice`
 * 语义一致，理论上可无歧义还原（虽然当前没有还原需求，但保证了单射性
 * 依赖的是"长度与内容同源"这一事实）。
 *
 * ## 幂等性
 *
 * 纯函数：相同 (basePath, instanceId) 反复调用产出完全一致的字符串。
 * instance 被销毁后二次加载、同一逻辑 instance 注册到多个会话——
 * type 字符串保持相等，可被容器按原槽位命中。
 */
export function makePrologInstanceKey(
    basePath: string,
    instanceId: string,
): string {
    return `${basePath.length}:${basePath}:${instanceId}`;
}