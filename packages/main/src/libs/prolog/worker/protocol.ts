import type { PrologQueryResult } from '../types.js';

/**
 * master ↔ worker 之间的线协议（纯类型）。
 *
 * ⚠️ 必须是 `type` 而非 `interface`：threadsx 的 `expose()` 与 `spawn<T>()`
 * 约束依赖 `WorkerModule<any>` 的隐式索引签名判定，而 TS 只对
 * object-literal type alias 授予隐式索引签名，**不**对 interface 授予。
 *
 * worker 职责：「装载 .pl 知识 + 执行 query + 会话级动态子句维护」。
 * 装载优先走 NODEFS 挂载的真实路径（使文件内的相对加载可用），
 * 未挂载时退回 master 下发的行内源文本。
 * 动态层（assertz/retract 的子句）只活在 worker 实例里：
 * rebuildInstance（文件重载）会将其全部清空。
 */

/** 一次装载的输入。 */
export type SwiplLoadSpec = {
    /** .pl 文件真实绝对路径（实例身份）。 */
    readonly filePath: string;
    /**
     * 项目根真实绝对路径：worker 用 Emscripten NODEFS 把它挂载进 wasm
     * 虚拟文件系统（挂载点 /prj），使文件内的相对加载（consult('utils.pl')
     * 等）能解析到挂载树中的真实文件。null 表示不挂载
     * （退回行内装载，相对加载不可用）。
     */
    readonly basePath: string | null;
    /**
     * .pl 文件内容快照（master 读取）。挂载可用时 worker 直接从挂载路径
     * 读取磁盘文件，本字段仅用于降级行内装载；null 表示空知识库
     * （master 读到空内容或文件不存在）。
     */
    readonly source: string | null;
};

export type SwiplWorkerProtocol = {
    /**
     * 首次为某 key 创建 swipl 实例。
     * - `spec.filePath` 是实例对应的 .pl 文件绝对路径，用作 load_files 的
     *   源文件名（source_file/1、错误信息、装载簿记都会引用它）；
     *   挂载模式下源文件名为虚拟 FS 内的挂载路径。
     * - `spec.source` 是 .pl 文件的完整文本（仅未挂载时装载使用）；
     *   null 表示空知识库。
     * - 若 key 实例已存在，no-op（幂等）。
     */
    ensureInstance(key: string, spec: SwiplLoadSpec): Promise<void>;

    /**
     * 全量替换：按 spec 重新装载，替换当前实例的 user 模块
     * （动态子句层随之清空）。同一实例的文件路径不变（文件路径即实例身份）。
     */
    rebuildInstance(key: string, spec: SwiplLoadSpec): Promise<void>;

    query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult>;

    /**
     * 向 user 模块逐条 assertz 一组子句（会话级动态层）。
     * 某条失败时抛错（错误信息含该子句原文），此前已成功的保留。
     * 返回成功 assertz 的子句数。
     */
    assertClauses(key: string, clauses: readonly string[]): Promise<number>;

    /**
     * 按子句模式从 user 模块 retract 所有匹配子句（模式中的变量是通配符）。
     * 目标不存在视为 no-op；返回实际删除的子句总数。
     */
    retractClauses(key: string, targets: readonly string[]): Promise<number>;

    /** 释放指定实例。 */
    releaseInstance(key: string): Promise<void>;

    /** 释放整个 worker 内的资源（worker 自身由 master 侧 `Thread.terminate` 关闭）。 */
    shutdown(): Promise<void>;
};

/** worker 侧接受的查询选项子集（序列化安全：只保留纯值）。 */
export type SwiplWorkerQueryOptions = {
    readonly maxSolutions?: number;
    readonly once?: boolean;
};