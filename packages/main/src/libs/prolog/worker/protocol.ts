import type { PrologQueryResult } from '../types.js';

/**
 * master ↔ worker 之间的线协议（纯类型）。
 *
 * ⚠️ 必须是 `type` 而非 `interface`：threadsx 的 `expose()` 与 `spawn<T>()`
 * 约束依赖 `WorkerModule<any>` 的隐式索引签名判定，而 TS 只对
 * object-literal type alias 授予隐式索引签名，**不**对 interface 授予。
 *
 * worker 职责：「装载 .pl 知识 + 执行 query + 会话级动态子句维护」。
 * 装载统一走「虚拟会话目录」：主文件与静态引用文件按虚拟路径
 * （/inline/<relPath>）写入 wasm 虚拟 FS（MEMFS），按「依赖在前」顺序逐份
 * load_files——因为 master 已把静态装载指令中和，被引文件必须由 worker 显式
 * 装载，且必须装载**已中和**的文本（磁盘原始文本仍带指令，会重新触发
 * reconsult）。仅当 FS 完全不可用（连 writeFile 都没暴露）时最后退回流式
 * 联合装载（inlineSource 按依赖在前顺序联合装载，相对加载不可用）。
 * 静态引用文件由 master 扫描主文件文本（consult/ensure_loaded/use_module/
 * `:- [文件].` 指令，含递归传递的引用）推导，调用方与工具层均不传入。
 * 动态层（assertz/retract 的子句）只活在 worker 实例里：
 * rebuildInstance（文件重载）会将其全部清空。
 *
 * 宿主文件系统**只读**：/prj 是知识目录的只读内存快照（由 worker 在装载时
 * 从磁盘拷贝，见 engine.ts 的 refreshReadOnlySnapshot），wasm 里的任何写
 * 操作只落在沙箱内存，不会触达真实磁盘。LLM 改文件走主进程编辑工具，知识
 * 变化由 master 的内容变化检测 → rebuildInstance 带进来。
 */

/** 静态引用预装文件（master 扫描主文件的静态装载引用推导）。 */
export type SwiplIncludeFile = {
    /** 相对主文件所在目录的 posix 路径，如 'lib/utils.pl'。 */
    readonly relPath: string;
    /** 文件全文（master 读取并**已中和**静态装载指令）。 */
    readonly content: string;
};

/** 一次装载的输入。 */
export type SwiplLoadSpec = {
    /** .pl 文件真实绝对路径（实例身份）；其所在目录即 /prj 只读快照的根。 */
    readonly filePath: string;
    /**
     * .pl 主文件内容快照（master 读取，**已中和静态装载指令**）。
     *
     * 写入虚拟 FS 的 /inline/<basename> 后 load_files；
     * null 表示空知识库（master 读到空内容）——此时不 load_files。
     * 文件不存在会在 master 侧报错（不再被静默当作空知识库）。
     */
    readonly source: string | null;
    /**
     * 静态引用预装文件（master 扫描主文件的静态装载引用推导，**依赖在前**
     * 顺序，内容**已中和静态装载指令**；rebuild 时整组替换）。
     *
     * worker 按 relPath 写入 /inline，并在主文件之前逐份 load_files。
     */
    readonly includeFiles: readonly SwiplIncludeFile[];
};

export type SwiplWorkerProtocol = {
    /**
     * 首次为某 key 创建 swipl 实例。
     * - `spec.filePath` 是实例对应的 .pl 文件绝对路径（实例身份；虚拟会话
     *   目录下的主文件名为其 basename）；
     * - `spec.source` 是已中和的主文件全文；null 表示空知识库；
     * - `spec.includeFiles` 已中和、依赖在前，在主文件之前装载；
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
    /**
     * 查询超时（毫秒）；缺省不设超时。
     *
     * swipl-wasm 构建不含 library(time)，无法精确按墙钟中断；worker 侧按
     * 毫秒估算推理步数上限，经 call_with_inference_limit/3 注入。超限时
     * 由 Prolog 层中断并以工具错误返回，而不是卡死 worker 线程。
     */
    readonly timeoutMs?: number;
};