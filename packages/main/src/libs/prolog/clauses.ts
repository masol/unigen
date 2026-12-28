import type { PrologClause } from './types.js';

const TRAILING_DOT = /\.\s*$/;

/**
 * 规范化 prolog 子句片段：去首尾空白、去尾部句点。
 *
 * 规范化是**唯一**入口——任何地方（manager / 调用方 / 序列化器）需要把
 * 用户输入的 head/body 对齐到身份键时，都走这个函数。
 */
export function normalizeClausePart(part: string): string {
    return part.trim().replace(TRAILING_DOT, '').trim();
}

/**
 * 将一条 `PrologClause` 序列化为可直接被 SWIPL `load_files` 接受的 prolog 源文本。
 *
 * 规则：`<head> :- <body>.`
 * 事实：`<head>.`
 *
 * 校验：
 *  - head 不得为空，不得含 `:-`；
 *  - kind === 'rule' 必须带 body；
 *  - kind === 'fact' 必须不带 body（严格契约，避免"到底是规则还是事实"的歧义）。
 */
export function toPrologSource(clause: PrologClause): string {
    const head = normalizeClausePart(clause.head);
    if (head.length === 0) {
        throw new Error('[PrologClause] head 不能为空');
    }
    if (head.includes(':-')) {
        throw new Error(
            `[PrologClause] head 不应包含 ":-"（主体应放在 body 字段）: "${clause.head}"`,
        );
    }

    const body = clause.body ? normalizeClausePart(clause.body) : '';

    if (clause.kind === 'rule') {
        if (body.length === 0) {
            throw new Error(
                `[PrologClause] rule 缺少 body: head="${clause.head}"`,
            );
        }
        return `${head} :- ${body}.`;
    }

    // fact
    if (body.length > 0) {
        throw new Error(
            `[PrologClause] fact 不应携带 body: head="${clause.head}"`,
        );
    }
    return `${head}.`;
}