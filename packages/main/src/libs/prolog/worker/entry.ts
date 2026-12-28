/**
 * SWIPL worker 入口。
 *
 * 构建提示：
 *  - 该文件**必须**作为独立模块打包（vite 多入口，或经由
 *    `new Worker(new URL(..., import.meta.url))`）；
 *  - 主进程通过 threadsx 的 `new Worker(<路径>) + spawn(...)` 调用它；
 *  - 该文件在 worker 实例内运行，**不**应 import electron 相关的任何模块；
 *  - 它**不**处理文件系统（sources 都来自 master）。
 */

import { expose } from 'threadsx/worker';
import { SwiplHost } from './host.js';
import type { SwiplWorkerQueryOptions } from './protocol.js';

const host = new SwiplHost();

// 直接使用 fresh object literal（不经过中间 `const protocol: SwiplWorkerProtocol`）：
// 使用 object literal 时 TS 的隐式索引签名总是应用到 fresh 类型上，
// 无论 `SwiplWorkerProtocol` 是什么形态，都能通过 `expose()` 的约束。
expose({
    ensureInstance: (key: string, mainPlSource: string | null) =>
        host.ensureInstance(key, mainPlSource),

    rebuildInstance: (key: string, sources: readonly string[]) =>
        host.rebuildInstance(key, sources),

    query: (key: string, queryText: string, options: SwiplWorkerQueryOptions) =>
        host.query(key, queryText, options),

    validate: (key: string, sources?: readonly string[]) =>
        host.validate(key, sources),

    explain: (key: string, queryText: string, options: SwiplWorkerQueryOptions) =>
        host.explain(key, queryText, options),

    releaseInstance: (key: string) => host.releaseInstance(key),

    shutdown: () => host.shutdown(),
});