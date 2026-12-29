/**
 * SWIPL worker 入口。
 *
 * 构建提示：
 *  - 该文件必须作为独立模块打包（vite 多入口，或经由
 *    `new Worker(new URL(..., import.meta.url))`）；
 *  - 主进程通过 threadsx 的 `new Worker(<路径>) + spawn(...)` 调用它；
 *  - 该文件在 worker 实例内运行，不应 import electron 相关的任何模块；
 *  - 它不做内容变化检测（真相源在 master 侧磁盘，master 决定何时重载）；
 *    宿主文件系统只读：知识目录由 worker 物化为 /prj 的只读内存快照，
 *    写操作只落在沙箱内存，不会触达真实磁盘。
 */
import { expose } from 'threadsx/worker';
import { SwiplHost } from './host.js';
import type { SwiplLoadSpec, SwiplWorkerQueryOptions } from './protocol.js';

const host = new SwiplHost();

expose({
    ensureInstance: (key: string, spec: SwiplLoadSpec) =>
        host.ensureInstance(key, spec),

    rebuildInstance: (key: string, spec: SwiplLoadSpec) =>
        host.rebuildInstance(key, spec),

    query: (key: string, queryText: string, options: SwiplWorkerQueryOptions) =>
        host.query(key, queryText, options),

    assertClauses: (key: string, clauses: readonly string[]) =>
        host.assertClauses(key, clauses),

    retractClauses: (key: string, targets: readonly string[]) =>
        host.retractClauses(key, targets),

    releaseInstance: (key: string) => host.releaseInstance(key),

    shutdown: () => host.shutdown(),
});