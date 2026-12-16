import type { IRunnerContext } from '$types/blueprint/context.js';

/**
 * 判断错误是否由取消/超时触发(AbortError / TimeoutError / ABORT_ERR)。
 * 用 unknown 输入,调用方无需 eslint-disable any。
 */
export function isAbortError(error: unknown): boolean {
    const e = error as { name?: string; code?: string } | undefined;
    return (
        e?.name === 'AbortError' ||
        e?.name === 'TimeoutError' ||
        e?.code === 'ABORT_ERR'
    );
}

/**
 * 判断错误是否为可重试的瞬时性错误(429/5xx)。
 * 逻辑与原先各 get-smart-* 内联版本一致,集中维护。
 */
export function isRetryableError(error: unknown): boolean {
    const e = error as { statusCode?: number; status?: number } | undefined;
    const status = e?.statusCode ?? e?.status;
    return status === 429 || status === 500 || status === 502 || status === 503;
}

/**
 * 把 IRunnerContext.signal 合并进 ModelCallOptions.abortSignal。
 * 若 options 已有 abortSignal 且支持 AbortSignal.any,则合并两者。
 */
export function mergeAbortSignal<T extends { abortSignal?: AbortSignal }>(
    options: T,
    ctx?: IRunnerContext,
): T {
    if (!ctx?.signal) return options;
    const existing = options.abortSignal;
    const merged =
        existing && typeof AbortSignal.any === 'function'
            ? AbortSignal.any([existing, ctx.signal])
            : ctx.signal;
    return { ...options, abortSignal: merged } as T;
}