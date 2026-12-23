// packages/main/src/libs/croner/api.ts
import type {
    CronerEntry,
    CronerEntryInput,
} from '$types/shared/api/croner.js';

/**
 * Croner 服务契约。
 *
 * 边界：
 *   - `start()` / `stop()` 控制**全部**调度的运行状态；
 *   - `list()` / `get()` / `create()` / `update()` / `remove()` 完成 CRUD 并同步落盘；
 *   - 触发执行时的具体流程（`ensureProjectByPath` + `crpc_sendmessage`）由实现方完成。
 *
 * 关于 `init()`：
 *   - 从磁盘加载配置的**初始化代码刻意不放在本接口上**，它属于实现细节，
 *     由启动编排方（`UnigenModule`）直接持有 `CronerManager` 实例调用；
 *   - 接口只覆盖运行时使用方（RPC handler / UI 操作）关心的行为；
 *   - 为防止调用方忘记 `init()`，实现的 `start()` 内部会兜底触发一次 `init()`。
 */
export interface CronerService {
    /** 启动全部满足条件的调度（enabled=true 且 agentDir 非空）。幂等。 */
    start(): Promise<void>;

    /** 停止全部调度（enabled / entries 状态保留）。幂等。 */
    stop(): Promise<void>;

    /** 列出全部条目（浅拷贝，防止调用方误改内部状态）。 */
    list(): CronerEntry[];

    /** 按 id 获取条目；不存在返回 null。 */
    get(id: string): CronerEntry | null;

    /**
     * 新建条目；返回服务端生成 id 的完整条目。
     * cron 表达式语法非法时抛出；持久化失败时抛出（此时内存不变更）。
     */
    create(input: CronerEntryInput): Promise<CronerEntry>;

    /**
     * 整体替换已有条目；条目不存在返回 null。
     * cron 表达式语法非法时抛出；持久化失败时抛出（此时内存不变更）。
     */
    update(entry: CronerEntry): Promise<CronerEntry | null>;

    /** 删除条目；不存在返回 false（幂等）。 */
    remove(id: string): Promise<boolean>;
}