
/**
 * 将外部取消信号与超时信号合并为单一 AbortSignal。
 *
 * 依赖 Node.js 20.3+ 的 AbortSignal.any()。若运行环境不支持，
 * 回退到手动 AbortController 桥接。
 */
export function combineSignals(
    external: AbortSignal | undefined,
    timeoutMs: number,
): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);

    if (!external) return timeoutSignal;

    if (typeof AbortSignal.any === "function") {
        return AbortSignal.any([external, timeoutSignal]);
    }

    // 回退路径：手动桥接
    const controller = new AbortController();
    const abort = (reason?: unknown) => controller.abort(reason);

    if (external.aborted) {
        abort(external.reason);
        return controller.signal;
    }

    const onExternalAbort = () => abort(external.reason);
    const onTimeoutAbort = () => abort(timeoutSignal.reason);

    external.addEventListener("abort", onExternalAbort, { once: true });
    timeoutSignal.addEventListener("abort", onTimeoutAbort, { once: true });

    // 任一信号触发后清理另一个监听器
    controller.signal.addEventListener(
        "abort",
        () => {
            external.removeEventListener("abort", onExternalAbort);
            timeoutSignal.removeEventListener("abort", onTimeoutAbort);
        },
        { once: true },
    );

    return controller.signal;
}