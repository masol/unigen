/**
 * 将外部取消信号与超时信号合并为单一 AbortSignal。
 *
 * （返回的 signal 一旦 abort，reason 由**先触发**者决定：
 *   - 外部信号先 abort → reason 复用外部 reason；
 *   - 超时先到 → reason 是 name === "TimeoutError" 的 DOMException。
 *   与 `AbortSignal.any` / `AbortSignal.timeout` 的**语义保持一致**。）
 *
 * ── 为什么不用内置 `AbortSignal.timeout()` + `AbortSignal.any()` ──
 *
 * 历史实现为：
 *
 *     const timeoutSignal = AbortSignal.timeout(timeoutMs);
 *     if (!external) return timeoutSignal;
 *     if (typeof AbortSignal.any === "function") {
 *         return AbortSignal.any([external, timeoutSignal]);
 *     }
 *     // fallback ...
 *
 * 的两个实际问题：
 *
 *   1. `AbortSignal.timeout(ms)` 内部的 timer **无法 unref**，也**没有
 *      destroy / dispose 接口**。即便命令 3 秒就结束、timeout 是 30
 *      分钟，其内部 timer 也会一直挂到 30 分钟后才触发 —— 在 Electron
 *      主进程（常驻）或 Node 长任务里持续累积；
 *   2. 外部 signal 先 abort 后，timeout timer 仍在（无手段 clear），
 *      直到 timeout 到期才能自然消除 —— 又一份「长时间残留」。
 *
 * 本实现改用 `AbortController` + `setTimeout`，做到：
 *
 *   - `timer.unref?.()`：Node 侧让 timer 不阻止进程退出（Electron 主进程 /
 *     纯 Node）。浏览器 / 无 unref 环境自动短路；
 *   - 外部先 abort → **立刻** `clearTimeout(timer)` + 卸载 external
 *     listener；
 *   - 超时先到 → 立即 abort + 卸载 external listener（避免 listener
 *     挂在长时间外部 signal 上）；
 *   - 外部已 abort（提前）→ 不创建 timer / listener，直接复用
 *     `external.reason` 让 controller 也 abort。
 *
 * ── 接口 / 语义不变 ──
 *
 *   - 签名 `(external: AbortSignal | undefined, timeoutMs: number) =>
 *     AbortSignal` 保持一致；
 *   - 外部先 abort → `reason === external.reason`；
 *   - 超时先到 → `reason` 是 name 为 `"TimeoutError"` 的 `DOMException`
 *     （与 `AbortSignal.timeout` 一致；调用方 `isTimeoutAbortReason` 用
 *     `reason.name === "TimeoutError"` 判别，仍然有效）；
 *   - 两者都未触发 → signal 保持未 abort；
 *   - **重复 abort 幂等**（`AbortController.abort` 语义）：先触发者的
 *     reason 保留，与 `AbortSignal.any` 的「first reason wins」一致。
 *
 * ── 边界：timeoutMs 非正 / 非有限 ──
 *
 *   `timeoutMs <= 0 / NaN / Infinity` 视作「无超时」（**不**创建 timer）。
 *   这与 `AbortSignal.timeout` 的边界行为**有细微差异**（旧实现走
 *   WebIDL unsigned 转换，负数变巨型 timeout、NaN 变 0 等；这些边界
 *   语义在实际使用中无意义、行为也不直观）。当前唯一调用方
 *   （`runCommand`）在传参前已按 `timeoutMs > 0` 过滤，不会走到这一
 *   边界；且「视为无超时」是更保守直白的行为，我们选择这个口径。
 *
 * ── 仍无法彻底销毁的部分 ──
 *
 *   `AbortSignal` 接口不提供 `destroy / dispose / close`。若调用方在
 *   任务**正常结束**（**未**触发任一 abort）后再也不需要该 signal，仍
 *   会留下一个到 timeout 才触发的 timer —— 但它已 `unref`，**不阻止
 *   进程退出**；即使 30 分钟后触发，也只是向一个**不再被监听**的
 *   signal 派发 abort 事件（空回调，无害）。这是在不改接口、不强加
 *   "调用方必须显式 dispose" 约定下的最佳边界。
 */
export function combineSignals(
    external: AbortSignal | undefined,
    timeoutMs: number,
): AbortSignal {
    const controller = new AbortController();

    // ① 外部信号在进入前已经 abort：不创建 timer / listener，直接复用
    //    外部 reason 让 controller 也 abort。与 `AbortSignal.any` 一致。
    if (external?.aborted) {
        controller.abort(external.reason);
        return controller.signal;
    }

    // ② timeout 的有效性：`<= 0` / NaN / Infinity → 视作「无超时」。
    //    见文件头「边界」段落。
    const hasTimeout =
        typeof timeoutMs === "number" &&
        Number.isFinite(timeoutMs) &&
        timeoutMs > 0;

    let timer: ReturnType<typeof setTimeout> | null = null;

    // 外部取消时清除 timer（避免残留）。
    const clearTimer = (): void => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };

    // 提前声明：供 timer-first 路径清理 external listener。
    //
    // 为什么需要显式请：`addEventListener(..., { once: true })` 只会在
    // **abort 时**自动移除 listener；如果 timer 先到，external 还没
    // abort，此时该 listener 会继续挂在 external 上，直到 external 后续
    // abort（可能很久以后）才会被自动清掉。显式 remove 让 timer-first
    // 路径也能干净收尾。
    let removeExternalListener: (() => void) | undefined;

    // ③ 外部信号监听：external 先 abort → 清自己的 timer + abort 组合。
    if (external) {
        const ext = external; // 局部 const 保 narrow（闭包里 external 会被推断成 AbortSignal | undefined）
        const onExternalAbort = (): void => {
            clearTimer();
            controller.abort(ext.reason);
        };
        ext.addEventListener("abort", onExternalAbort, {
            once: true,
        });
        removeExternalListener = () => {
            ext.removeEventListener("abort", onExternalAbort);
        };
    }

    // ④ 超时 timer（若有效）：运行 → 卸载 external listener + abort。
    if (hasTimeout) {
        timer = setTimeout(() => {
            timer = null; // 已触发；置空避免重复 clear
            removeExternalListener?.();
            controller.abort(
                new DOMException(
                    `Signal timed out after ${timeoutMs}ms`,
                    "TimeoutError",
                ),
            );
        }, timeoutMs);

        // Node：`timer.unref()` 不阻止进程退出（Electron 主进程 / 纯 Node）。
        // 浏览器 / 无 unref 环境：可选链安全短路。
        //
        // 类型断言：TS 的 setTimeout 返回类型随 tsconfig `lib` 而异
        // （Node: `NodeJS.Timeout`（有 unref）；DOM: `number`（无））。
        // 向上 cast 后按可选调用，编译期 / 运行期都安全。
        (timer as unknown as { unref?: () => void }).unref?.();
    }

    return controller.signal;
}