// packages/main/src/libs/channels/api.ts
/**
 * 通道子系统的接口层（**纯类型**，运行时零依赖）。
 *
 * 目的：
 *   - 由 `applife.ts` 通过 `import type` 引用，避免循环依赖；
 *   - 由具体通道实现 `implements`，由管理器 `implements`；
 *   - 所有 `import` 必须是 `import type`。
 *
 * ── 设计（v6）────────────────────────────────────────────────────────
 *
 * 整体分层：
 *
 *   ┌──────────────┐  业务动作（send / getLoginQr / handleCommand）
 *   │   rpc / orpc │ ──────────────────────────────────┐
 *   └──────┬───────┘                                   │
 *          │ ensureChannel / getChannel                │
 *          ▼                                           ▼
 *   ┌──────────────┐  池化 + 生命周期       ┌──────────────────────┐
 *   │   Manager    │ ──────────────────────▶ │    IChannel 实例     │
 *   └──────┬───────┘                        └──────────┬───────────┘
 *          │ init / start / stop / restart            │
 *          │                                          │ dispatchMessage
 *          │                                          │ dispatchEvent
 *          ▼                                          ▼
 *   业务事件处理: messages/index.ts + event/index.ts
 *
 * 关键点：
 *   1) **Manager 只做池子**（getChannel/listChannels/ensureChannel + 生命周期）。
 *      `getLoginQr/submitVerifyCode/send/getRecentMessages/getRuntime/listRuntimes`
 *      全部移到调用方直接通过 IChannel 调用。
 *   2) **事件上报不走 Manager**：IChannel 内部直接调用两个 dispatch 入口：
 *        - `dispatchMessage(type, envelope)` —— 入站消息业务（`messages/index.ts`）；
 *        - `dispatchEvent(type, event)`       —— status/qr/login/error（`event/index.ts`）。
 *   3) **`agentDir` 与 channel 无关**：`BootstrapConfig` 不含 `agentDir`；
 *      channel 只操作 `<userData>/channels/<type>/` 下的目录
 *      （`channelAgentDir(type)` / `channelStorageDir(type)`）。
 *
 * ── 配置语义（承接 v4）────────────────────────────────────────────────
 *
 *   - `ChannelConfig` 无 `enabled`、有 `authenticated`；
 *   - 启动判定 = `authenticated === true`；
 *   - `setAgentDir` 前置校验 `authenticated === true`，但**不再**联动 channel
 *     start/stop（agentDir 与 channel 生命周期无关）。
 */
import type {
    ChannelEvent,
    ChannelIncomingEnvelope,
    ChannelMetadata,
    ChannelOutgoingEnvelope,
    ChannelRuntimeInfo,
    ChannelType,
} from '$types/shared/channels.js';

/**
 * 单个通道实例的运行时契约。
 *
 * 实现方语义：
 *   1. `start()`：**必须幂等**；若登录需要等待（如扫码），应尽快返回，
 *      真实状态通过 `dispatchEvent(type, { kind: 'status', ... })` 等异步上报。
 *   2. `stop()`：**必须幂等**；先清内部定时器与挂起 promise，再做 SDK 清理；
 *      同时应清空 `pendingQrLogin`（若有）。
 *   3. `getRuntimeInfo()`：返回当前快照（每次返回新对象，调用方只读）。
 *   4. `getLoginQr()`：返回登录二维码 URL。
 *      - 未启动时**先 `start()`**；
 *      - 已登录场景：由通道决定语义（微信实现会 reject）；
 *      - 内部使用 `pendingQrLogin` 合并并发；resolve 后立即置空。
 *   5. `send()`：直接通过底层 API 发送出站消息。
 *   6. `handleCommand()`：处理通道私有管理命令；未知名必须 reject。
 */
export interface IChannel {
    readonly type: ChannelType;

    // ── 生命周期 ────────────────────────────────────────────
    start(): Promise<void>;
    stop(): Promise<void>;

    // ── 状态查询 ────────────────────────────────────────────
    getRuntimeInfo(): ChannelRuntimeInfo;

    // ── 登录 ────────────────────────────────────────────────
    getLoginQr(): Promise<string>;

    // ── 出站 ────────────────────────────────────────────────
    send(envelope: ChannelOutgoingEnvelope): Promise<void>;

    // ── 通道私有命令 ────────────────────────────────────────
    handleCommand(command: string, payload?: unknown): Promise<unknown>;

    // ── 可选扩展能力 ────────────────────────────────────────
    /**
     * 最近缓存消息（旧→新）。
     * 不强制所有通道实现；调用方应通过可选链 `?.()` 访问。
     */
    getRecentMessages?(): ChannelIncomingEnvelope[];
}

/**
 * 通道类型的静态元信息（客户端持有）。
 */
export interface ChannelProvider {
    readonly type: ChannelType;
    readonly metadata: ChannelMetadata;
    create(bootstrap: BootstrapConfig): IChannel;
}

/**
 * `Provider.create()` 入参：由 Manager 组装。
 *
 * ⚠ `agentDir` **不属于** BootstrapConfig —— 它只是业务侧配置，
 *   通道不感知也不使用它。通道自己的 message 交换目录由
 *   `channelAgentDir(this.type, ...)` 推导得到。
 */
export interface BootstrapConfig {
    type: ChannelType;
    /** 显示名（metadata.name）。 */
    name: string;
    /**
     * 通道自身持久化存储目录（绝对路径）：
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
 *
 * 职责边界（v6）：
 *   - **池化**：`channels` 表，按 type 维护 IChannel 实例；
 *   - **生命周期**：`start/stop/restart` + `init()`（应用启动批量启动）；
 *   - **获取**：`getChannel/listChannels/ensureChannel`，供调用方直接操作 IChannel。
 *
 * **不再**提供：
 *   - `getLoginQr / submitVerifyCode / send / getRecentMessages` 等业务转发；
 *   - `getRuntime / listRuntimes`（通过 `getChannel(type)?.getRuntimeInfo()` 得到）；
 *   - `notifyXxx` 事件接收（事件由 IChannel 通过 `dispatchMessage` /
 *     `dispatchEvent` 直接送到业务层，不经 Manager）。
 */
export interface ChannelManagerService {
    /**
     * 系统启动编排入口：注册 beforeQuit、批量启动 eligible channels
     * （`authenticated === true`）。
     */
    init(): Promise<void>;

    // ── 通道实例获取 ────────────────────────────────────────
    /** 已创建的通道实例（未创建/未启动 → `undefined`）。 */
    getChannel(type: ChannelType): IChannel | undefined;

    /** 所有已创建通道实例（顺序无关）。 */
    listChannels(): IChannel[];

    /**
     * 保证返回一个通道实例（不存在则创建）。
     * 用于**首次登录旁路**：登录前无 authenticated=true，无法走 start()，
     * 但仍需先创建实例以让 SDK 推送二维码事件。
     */
    ensureChannel(type: ChannelType): IChannel;

    // ── 生命周期控制 ────────────────────────────────────────
    /**
     * 启动通道。
     * 前置条件：`authenticated === true`（不满足则 no-op，debug 日志）。
     */
    start(type: ChannelType): Promise<void>;

    /** 停止通道并从池中移除；幂等。 */
    stop(type: ChannelType): Promise<void>;

    /** 停止后重新启动；幂等。 */
    restart(type: ChannelType): Promise<void>;
}

/**
 * 通道事件 union 的**类型别名**（与 `ChannelEvent` 等义，仅作契约文档）。
 */
export type { ChannelEvent };
