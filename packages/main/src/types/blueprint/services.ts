/**
 * 会话级长连接服务的基础接口。
 *
 * 服务实例归属于 SessionServices 容器统一管理，生命周期与所属 RunnerContext 一致。
 */
export interface ISessionService {
    /**
     * 服务唯一类型标识，用于在容器中寻址。
     * 建议使用短小、稳定的字符串，例如 'vfs'、'browser'、'ssh'。
     */
    readonly type: string;

    /**
     * 释放服务持有的资源。
     *
     * 可选的——纯内存、无状态的服务可以省略该方法。
     * 实现应保证幂等；容器会并发调用所有服务的 close。
     */
    close?(): Promise<void>;
}

/**
 * 会话级服务容器的接口门面。
 *
 * 调用方通过它按类型获取具体服务，而无需依赖容器实现。
 */
export interface ISessionServices {
    /** 判断某类型服务是否已注册。 */
    has(type: string): boolean;

    /**
     * 按类型获取服务实例；不存在时返回 null。
     * 泛型参数必须是 ISessionService 的已知子类型，避免误用。
     */
    get<T extends ISessionService = ISessionService>(type: string): T | null;

    register(service: ISessionService): boolean;
}