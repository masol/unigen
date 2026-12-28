import type { ISessionService } from '$types/blueprint/services.js';
import type { PrologQueryOptions, PrologQueryResult } from './types.js';

export interface SwiplService {
    /**
     * 以 .pl 文件为单位获取（或创建）Prolog 实例。
     * 文件路径即实例身份；同一文件的多次调用共享同一实例。
     *
     * @param basePath 项目根的绝对路径。提供时 worker 侧用 Emscripten NODEFS
     *   把项目根挂载进 wasm 虚拟文件系统（挂载点 /prj），.pl 文件内的相对加载
     *   （consult('utils.pl') / use_module(...) 等）才能解析到挂载树中的
     *   真实文件；省略时 worker 退回 open_string 行内装载，相对加载不可用。
     */
    ensureSwipl(filePath: string, basePath?: string | null): Promise<SwiplInstance>;

    releaseSwipl(filePath: string): Promise<void>;
    shutdown(): Promise<void>;
}

/**
 * 一个 .pl 文件对应的 Prolog 实例代理。
 *
 * 实例不持有持久状态；知识分两层：
 *   1. 文件层：磁盘上的 .pl 文件（真相源，LLM 维护）——每次操作前自动同步；
 *   2. 动态层：assertClauses 注入 / retractClauses 删除的会话级临时子句，
 *      叠加在文件层之上；任何文件重载（内容变化或 forceReload）都会清空它。
 */
export interface SwiplInstance extends ISessionService {
    readonly filePath: string;

    query(
        query: string,
        options?: PrologQueryOptions,
    ): Promise<PrologQueryResult>;

    /**
     * 向 user 模块逐条 assertz 一组子句（动态层）。
     * 某条失败时抛错（错误信息含该子句原文），此前已成功的子句保留。
     * 返回成功 assertz 的子句数。
     */
    assertClauses(clauses: readonly string[]): Promise<number>;

    /**
     * 按子句模式从 user 模块 retract 匹配的子句（模式中的变量是通配符），
     * 返回实际删除的子句总数。目标不存在视为成功（no-op）。
     * 只作用于动态层：文件加载的静态子句删除会报错——请直接编辑 .pl 文件
     * （否则下次文件同步它们必然"复活"）。
     */
    retractClauses(targets: readonly string[]): Promise<number>;
}