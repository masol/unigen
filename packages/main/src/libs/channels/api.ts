// packages/main/src/libs/channels/api.ts
/**
 * 通道子系统的接口层（**纯类型**，运行时零依赖）。
 *
 * 目的：
 *   - 由 `applife.ts` 通过 `import type` 引用，避免循环依赖；
 *   - 由具体通道实现 `implements`，由管理器 `implements`；
 *   - 所有 `import` 必须是 `import type`。
 *
 * ── 设计调整（v3）───────────────────────────────────────────────────
 *
 * 1) **manager 只读 configService，不写**。
 *    启用 / 禁用 / 修改 `agentDir` 本质上是「写配置」，由客户端直接调用
 *    `configService.setChannel(...)` / `removeChannel(...)` 完成
 *    （统一走 `cfg:set` 广播）；manager 只在 `start()` / `stop()` /
 *    `restart()` 时**读取**配置。
 *
 *    好处：
 *      - 配置变更只有一个入口（configService），避免 manager 与客户端
 *        各写一遍导致状态漂移；
 *      - manager 的职责收窄为「生命周期编排 + 事件分发」，不再兼做
 *        "配置写入器"；
 *      - 客户端可以按自己的 UI 语义批量修改配置，然后一次性 start，
 *        而不是每次调 manager 都要同步落盘。
 *
 * 2) **不再提供聚合视图 `list()` / `get()`**。
 *    客户端已持有 meta（静态）+ config（用户配置）+ runtime（运行时），
 *    自行拼装即可；manager 只暴露 `getRuntime` / `listRuntimes`。
 *
 * 3) **元信息不再由 manager 提供**：客户端持有完整的 `ChannelMetadata`。
 *
 * 4) **消息回调改为单一「事件出口」**：通道不再提供 `onMessage(handler)`，
 *    通道接收到底层事件时通过 `ChannelEventSink.emit(...)` 推给 manager；
 *    manager 内部将消息转发到 `messages/channels/<type>` 下的处理器。
 *
 *    这样做的动机：
 *      - 打破「通道持有回调集合 → manager 持有通道集合 → 循环耦合」的困局；
 *      - 通道纯粹作为「翻译层」：把 SDK 事件翻译成 `ChannelEvent`。
 *
 * 5) **通道 = 事件接口**：通道负责将底层 SDK（如微信 bot）的
 *    push / poll 机制归一化为 `ChannelEvent` 序列。若底层 SDK 提供推送
 *    事件，则直接转发；若底层是轮询拉取（例如 outbox / 检查消息），
 *    则通道自行维护定时器 —— 但**只作为实现细节**，对外统一为事件。
 *
 * 6) **消息回写（出站）**通过 `IChannel.send(envelope)` 提供，语义不变。
 *    上层 Agent 通过写 `outbox/*.json` 与通道通信；此方法仅供调试 /
 *    客户端主动发送。
 */
import type {
    ChannelEvent,
    ChannelIncomingEnvelope,
    ChannelLoginMethod,
    ChannelMetadata,
    ChannelOutgoingEnvelope,
    ChannelRuntimeInfo,
    ChannelType,
} from '$types/shared/channels.js';

/**
 * 通道事件的注入口（依赖倒置）：由 manager 提供给通道。
 *
 * 通道只持有这个 `sink`，不持有 manager 实例，不持有任何回调集合；
 * 因此通道无法反向依赖 manager。
 *
 * `emit` 是同步、异常隔离（由 manager 实现侧保证）；通道无需 try/catch。
 */
export interface ChannelSink {
    emit(event: ChannelEvent): void;
}

/**
 * 单个通道实例的运行时契约。
 *
 * 实现方语义：
 *
 *   1. `start()` 启动通道；**必须幂等**；若登录需要等待（如扫码），
 *      应尽快返回，真实状态通过 `ChannelEvent` 事件（`channel:qr`,
 *      `channel:login`）异步推给 sink。
 *   2. `stop()` 停止并清理资源；**必须幂等**；实现方应先清内部定时器
 *      与挂起 promise，再做 SDK 清理。
 *   3. `getRuntimeInfo()` 返回当前快照（每次返回新对象，调用方只读）。
 *   4. `getLoginMethod()` 返回通道登录方式（写死）。
 *   5. `getLoginQr()` 返回登录二维码 URL；未启动 / 已认证时 reject。
 *   6. `send()` 直接通过底层 API 发送出站消息。
 *   7. `handleCommand()` 处理通道私有管理命令；未知名必须 reject。
 *
 * 注意：**不提供 `onMessage`** —— 入站消息由通道 `sink.emit(...)` 转发，
 * manager 统一派发到 `messages/channels/<type>` 处理器。详见设计调整 v2。
 */
export interface IChannel {
    readonly type: ChannelType;

    // ── 生命周期 ────────────────────────────────────────────
    start(): Promise<void>;
    stop(): Promise<void>;

    // ── 状态查询 ────────────────────────────────────────────
    getRuntimeInfo(): ChannelRuntimeInfo;

    // ── 登录 ────────────────────────────────────────────────
    getLoginMethod(): ChannelLoginMethod;
    /**
     * 获取登录二维码 URL。
     *
     * 行为约定：
     *   - 返回**当前有效**的二维码地址；
     *   - 若二维码尚未就绪则等待其就绪；
     *   - 已认证、或通道未启动时 **reject**；
     *   - 后续登录事件（扫码 / 过期 / 需 PIN）由通道通过
     *     `ChannelEvent` 异步广播，与 `getLoginQr()` 返回值无关。
     */
    getLoginQr(): Promise<string>;

    // ── 出站 ────────────────────────────────────────────────
    /** 直接发送一条出站消息（走底层 API，不经过 outbox）。 */
    send(envelope: ChannelOutgoingEnvelope): Promise<void>;

    // ── 通道私有命令 ────────────────────────────────────────
    handleCommand(command: string, payload?: unknown): Promise<unknown>;
}

/**
 * 通道类型的静态元信息（客户端持有）。
 *
 * 该信息客户端已缓存并维护，manager 不再直接返回它。此处仍保留类型，
 * 便于 `ChannelProvider.metadata` 与客户端缓存共用一份定义。
 */
export interface ChannelProvider {
    readonly type: ChannelType;
    readonly metadata: ChannelMetadata;
    create(bootstrap: BootstrapConfig, sink: ChannelSink): IChannel;
}

/**
 * `Provider.create()` 入参：由 Manager 在 merge 用户配置 + 默认值后得到。
 *
 * 通道实现不关心配置从何而来、是否为默认值；只认这里的绝对路径。
 */
export interface BootstrapConfig {
    type: ChannelType;
    /** 显示名（已落定：用户配置 > metadata.name）。 */
    name: string;
    /** Agent 通信目录（绝对路径；默认路径已填充）。 */
    agentDir: string;
    /**
     * 通道持久化存储目录（绝对路径），由 Manager 按 type 计算：
     * `<userData>/channels/<type>/storage`。
     * 用于放置凭据 / 会话 / 缓存等敏感数据。
     */
    storageDir: string;
}

/**
 * 通道子系统管理器对外接口。
 *
 * 实现类为 `ChannelManager`（`./manager.ts`）；全局唯一实例通过
 * `appLife.setChannels(...)` 注入，其它模块通过 `appLife.channels` 访问。
 * **不要**直接 import 实现或构造新实例。
 *
 * 职责边界（v3）：
 *   - **读**配置：内部 `resolveConfig()` 只 `get`，从不 `set`；
 *   - 运行状态查询：`getRuntime` / `listRuntimes`；
 *   - 生命周期控制：`start` / `stop` / `restart`；
 *   - 登录：`getLoginQr` / `submitVerifyCode`；
 *   - 出站：`send`；
 *   - 缓冲消息：`getRecentMessages`；
 *   - 通道实例：`getChannel`（供内部/调试使用）。
 *
 * **不再**提供：
 *   - `list()` / `get()`：客户端持有 meta + config + runtime，自行拼装；
 *   - `enable()` / `disable()` / `setAgentDir()`：这些是「写配置」，
 *     客户端直接调用 `configService.setChannel(...)` 后再调 `start()` /
 *     `stop()` / `restart()`。
 */
export interface ChannelManagerService {
    // ── 运行状态查询 ────────────────────────────────────────
    /** 单通道运行状态快照；未启动时返回 `undefined`。 */
    getRuntime(type: ChannelType): Promise<ChannelRuntimeInfo | undefined>;

    /** 所有已启动通道的运行状态快照（顺序无关）。 */
    listRuntimes(): Promise<ChannelRuntimeInfo[]>;
    // 只允许module调用，在系统初始化完毕之后进入，以允许操作项目。
    init(): Promise<void>;
    // ── 运行时控制 ──────────────────────────────────────────
    /**
     * 启动通道。要求 `config.enabled === true`，否则 no-op（仅 debug 日志）。
     *
     * 若客户端希望"启动即启用"，应**先**写配置
     * `configService.setChannel({ type, enabled: true })`，再调用本方法。
     */
    start(type: ChannelType): Promise<void>;

    /** 停止通道；幂等。 */
    stop(type: ChannelType): Promise<void>;

    /** 停止后重新启动；幂等。 */
    restart(type: ChannelType): Promise<void>;

    // ── 登录 ────────────────────────────────────────────────
    getLoginQr(type: ChannelType): Promise<string>;
    submitVerifyCode(type: ChannelType, code: string): Promise<void>;

    // ── 出站 ────────────────────────────────────────────────
    send(type: ChannelType, envelope: ChannelOutgoingEnvelope): Promise<void>;

    // ── 缓冲消息 ────────────────────────────────────────────
    getRecentMessages(type: ChannelType, limit?: number): ChannelIncomingEnvelope[];

    // ── 通道实例 ────────────────────────────────────────────
    getChannel(type: ChannelType): IChannel | undefined;
}