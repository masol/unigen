import { throwPrecondition } from "$libs/utils/err.js";
import { IRunnerContext } from "$types/blueprint/context.js";
import { AsyncLocalStorage } from "async_hooks";

const RUNNER_CONTEXT_TLS_KEY = Symbol.for('unigen.singleton.runnerContextTLS');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const runnerContextTLS: AsyncLocalStorage<IRunnerContext> = ((globalThis as any)[RUNNER_CONTEXT_TLS_KEY] ??= new AsyncLocalStorage<IRunnerContext>());

export function getRunnerContextWithNull(): IRunnerContext | null {
    return runnerContextTLS.getStore() ?? null;
}

export function getRunnerContext(): IRunnerContext {
    const ctx = getRunnerContextWithNull();
    if (!ctx) {
        throwPrecondition("getRunnerContext()无法获取 IRunnerContext");
    }
    return ctx;
}
