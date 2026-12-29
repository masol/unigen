// packages/main/src/libs/prolog/api.ts
import type { ISessionService } from '$types/blueprint/services.js';
import type { PrologQueryOptions, PrologQueryResult } from './types.js';

export interface SwiplService {
    /**
     * 以 .pl 文件为单位获取（或创建）Prolog 实例。
     * 文件路径即实例身份；同一文件的多次调用共享同一实例。
     *
     * 知识装载**不依赖** basePath：主文件与静态引用文件（master 扫描推导，
     * 含递归传递）一律写入 wasm 虚拟会话目录并按依赖顺序 load_files；引用
     * 指令在装载前已被中和，因此不依赖 SWI 的文件内相对加载。
     *
     * 主文件内静态写死的装载引用（consult / ensure_loaded / use_module /
     * `:- [文件].` 指令，含递归传递的引用）由 master 扫描推导，自动读取并
     * 随实例内容预装；本接口不再接受调用方传入的 include 参数。
     *
     * @param basePath 项目根的绝对路径。提供时 worker 会尽力把项目根以 NODEFS
     *   挂载进 wasm 虚拟文件系统（挂载点 /prj），供查询期访问真实文件；
     *   省略、或当前 swipl-wasm 构建未暴露 FS/NODEFS 时 /prj 不可用，知识
     *   装载不受影响。
     */
    ensureSwipl(filePath: string, basePath?: string | null): Promise<SwiplInstance>;

    releaseSwipl(filePath: string): Promise<void>;
    shutdown(): Promise<void>;
}

/**
 * 一个 .pl 文件对应的 Prolog 实例代理。
 *
 * 实例不持有持久状态；知识分三层：
 *   1. 文件层：磁盘上的 .pl 主文件（真相源，LLM 维护）——每次操作前自动同步；
 *   2. 静态引用层：主文件内静态写死的装载引用所指向的 .pl 文件（含递归
 *      传递的引用），master 每次同步时扫描推导、stat 判变更，变化即触发
 *      重载；以已中和文本与主文件一起预装进 wasm 虚拟会话目录；
 *   3. 动态层：assertClauses 注入 / retractClauses 删除的会话级临时子句，
 *      叠加在文件层之上；任何重载（主文件或引用文件变化、forceReload）
 *      都会清空它。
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