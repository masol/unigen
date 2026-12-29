// packages/main/src/libs/prolog/worker/wire.ts

/**
 * JS ↔ Prolog 之间的记录/字段编码与 wasm 返回值归一（纯函数，无引擎依赖）。
 */

/** 查询结果编码用分隔符（JS 侧与 Prolog 侧必须一致）。 */
export const RECORD_SEP = '\u001e';
export const FIELD_SEP = '\u001f';
export const RECORD_SEP_PROLOG = '\\u001e';
export const FIELD_SEP_PROLOG = '\\u001f';

/** 一次查询返回的「变量名 → 值」绑定表（wasm 侧形态：值可能是任意 JS 值）。 */
export type Bindings = Record<string, unknown>;

export function asText(v: unknown): string {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v;
    return String(v);
}

export function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * 把 wasm 返回值归一成「绑定表」或「null（通道完全不可用）」。
 *
 * ⚠️ 实测行为，成败判断不能依赖本函数的真值结果：
 *  - goal 失败 / 读取期异常时，once() 返回 truthy 的空对象 {}（非 false/null），
 *    所以「是否成功」必须检查显式绑定的 QStatus；
 *  - 未绑定的变量会以 JS 对象形态出现在绑定表里（String 化即 [object Object]），
 *    因此 goal 必须在两条分支里都显式绑定 QStatus / QErr。
 * 兼容三种历史/版本形态：绑定对象、迭代器形态、布尔。
 */
export function unwrapBindings(res: unknown): Bindings | null {
    if (res === false || res === null || res === undefined) return null;
    if (res === true) return {};
    if (typeof res !== 'object') return null;

    const obj = res as Record<string, unknown>;
    // 迭代器形态（IteratorResult：{ done: boolean, value }）才当作迭代器。
    //
    // ⚠️ 不能用 `'done' in obj` 判定：绑定表的键是**求解变量名**，用户写
    // `done(X), ...` 时绑定表里就有 `done` 键，值若为真值会被误判成
    // `{done: true}` → 返回 null → 调用方报「查询通道异常 / 未返回状态变量」，
    // 一个完全合法的 query 被当成通道故障。
    if (typeof obj.done === 'boolean' && 'value' in obj) {
        if (obj.done) return null;
        const value = obj.value;
        if (value === true) return {};
        return value && typeof value === 'object'
            ? (value as Bindings)
            : null;
    }
    return obj;
}

/**
 * 解析一条解记录（RECORD_SEP 之后的部分）为绑定表。
 * 单条记录内各 `名=值` 对以 FIELD_SEP 分隔；空行返回空绑定表
 * （对应「无变量的 ground goal 成立」的那一条解）。
 */
export function parseBindingLine(line: string): Readonly<Record<string, string>> {
    const bindings: Record<string, string> = {};
    if (line.length === 0) return bindings;

    for (const kv of line.split(FIELD_SEP)) {
        const eq = kv.indexOf('=');
        if (eq > 0) bindings[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
    return bindings;
}