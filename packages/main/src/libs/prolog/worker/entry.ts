/**
 * SWIPL worker 入口。
 *
 * 构建提示：
 *  - 该文件必须作为独立模块打包（vite 多入口，或经由
 *    `new Worker(new URL(..., import.meta.url))`）；
 *  - 主进程通过 threadsx 的 `new Worker(<路径>) + spawn(...)` 调用它；
 *  - 该文件在 worker 实例内运行，不应 import electron 相关的任何模块；
 *  - 它不处理文件系统（sources 都来自 master）。
 */
import { expose } from 'threadsx/worker';
import { SwiplHost } from './host.js';
import type { SwiplWorkerQueryOptions } from './protocol.js';

const host = new SwiplHost();

expose({
    ensureInstance: (key: string, source: string | null) =>
        host.ensureInstance(key, source),

    rebuildInstance: (key: string, sources: readonly string[]) =>
        host.rebuildInstance(key, sources),

    query: (key: string, queryText: string, options: SwiplWorkerQueryOptions) =>
        host.query(key, queryText, options),

    assertClauses: (key: string, clauses: readonly string[]) =>
        host.assertClauses(key, clauses),

    retractClauses: (key: string, targets: readonly string[]) =>
        host.retractClauses(key, targets),

    releaseInstance: (key: string) => host.releaseInstance(key),

    shutdown: () => host.shutdown(),
});