// packages/main/src/libs/croner/api.ts
import type {
    CronerCreateInput,
    CronerEntry,
} from '$types/shared/api/croner.js';

/**
 * `listByProject` 的可选过滤条件。
 *
 * - 不传字段：不过滤；
 * - `enabled: true`：仅返回启用中的条目；
 * - `enabled: false`：仅返回已停用的条目。
 */
export interface CronerListFilter {
    enabled?: boolean;
}

/**
 * Croner 服务契约。
 *
 * 边界：
 *   - `start()` / `stop()` 控制**全部**调度的运行状态；
 *   - `list()` / `listByProject()` / `get()` / `create()` / `update()` / `remove()`
 *     完成查询与 CRUD，并同步落盘；
 *   - 触发执行时的具体流程（`ensureProjectByPath` + `crpc_sendmessage`）由实现方完成。
 *
 * 关于 `init()`：
 *   - 从磁盘加载配置的**初始化代码刻意不放在本接口上**，它属于实现细节，
 *     由启动编排方（`UnigenModule`）直接持有 `CronerManager` 实例调用；
 *   - 接口只覆盖运行时使用方（RPC handler / UI 操作 / LLM 工具）关心的行为；
 *   - 为防止调用方忘记 `init()`，实现的 `start()` 内部会兜底触发一次 `init()`。
 */
export interface CronerService {
    /** 启动全部满足条件的调度（enabled=true 且 agentDir 非空）。幂等。 */
    start(): Promise<void>;

    /** 停止全部调度（enabled / entries 状态保留）。幂等。 */
    stop(): Promise<void>;

    /** 列出全部条目（浅拷贝，防止调用方误改内部状态）。 */
    list(): CronerEntry[];

    /**
     * 按项目路径（即 `agentDir`）列出条目（浅拷贝）。
     *
     * 这是给 LLM / 项目级调用方使用的项目视角查询：croner 管理全局条目，
     * 但调用方通常只关心某个项目（`agentDir === projectPath`）下的定时规划。
     *
     * @param projectPath 项目根目录绝对路径；空字符串返回空数组。
     * @param filter 可选过滤条件（当前仅支持按 enabled 过滤）。
     */
    listByProject(
        projectPath: string,
        filter?: CronerListFilter,
    ): CronerEntry[];

    /** 按 id 获取条目；不存在返回 null。 */
    get(id: string): CronerEntry | null;

    /**
     * 新建条目；返回服务端生成 id 的完整条目。
     * cron 表达式语法非法时抛出；持久化失败时抛出（此时内存不变更）。
     *
     * 入参使用 `CronerCreateInput`：普通客户端仍可按 `CronerEntryInput`
     * 调用（不含 session）；服务端内部调用方可额外指定 `session` 初始值。
     */
    create(input: CronerCreateInput): Promise<CronerEntry>;

    /**
     * 整体替换已有条目；条目不存在返回 null。
     * cron 表达式语法非法时抛出；持久化失败时抛出（此时内存不变更）。
     */
    update(entry: CronerEntry): Promise<CronerEntry | null>;

    /** 删除条目；不存在返回 false（幂等）。 */
    remove(id: string): Promise<boolean>;
}