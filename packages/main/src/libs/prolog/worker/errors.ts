// packages/main/src/libs/prolog/worker/errors.ts

/**
 * 错误归一与翻译（纯函数，无引擎依赖）。
 */

export function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * 把 permission_error(modify, static_procedure, ...) 翻译成带修复建议的报错。
 *
 * assert/retract 只作用于会话动态层；对文件层已静态定义的谓词，SWI 会抛
 * permission_error(modify, static_procedure, Name/Arity)（实测确认）。
 * 原始错误项对调用方（LLM）排障不够直接，这里保持“报错”语义不变，
 * 只在错误信息后追加原因与修复建议。
 */
export function enrichStaticProcedureError(
    err: unknown,
    action: 'assert' | 'retract',
): unknown {
    const msg = errorMessage(err);
    if (/permission_error\(modify,\s*static_procedure/i.test(msg)) {
        const hint = action === 'assert'
            ? '该谓词已在文件层静态定义，assert 只能操作会话动态层。' +
            '要扩展现有谓词请直接编辑 .pl 文件；确需在会话层 assert，' +
            '请先在 .pl 文件中为该谓词声明 :- dynamic 谓词名/元数。'
            : 'retract 只能操作会话动态层：文件层的子句请直接编辑 .pl 文件来修改。';
        return new Error(`${msg}\n提示: ${hint}`);
    }
    return err;
}