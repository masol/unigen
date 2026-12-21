// packages/main/src/libs/channels/api.ts
/**
 * 通道子系统接口层（纯类型，运行时零依赖）。
 *
 * v7 语义 —— 见 `types/shared/channels.ts` 文件头：
 *   - 持久化 `ChannelConfig.linked` 决定「应用启动时是否尝试拉起」；
 *   - 运行时 `ChannelRuntimeInfo.loggedIn` 决定「当前能不能收发」；
 *   - 两个字段语义**完全独立**。
 */
import type {
    ChannelEvent,
    ChannelIncomingEnvelope,
    ChannelMetadata,
    ChannelOutgoingEnvelope,
    ChannelRuntimeInfo,
    ChannelType,
} from '$types/shared/channels.js';

export interface IChannel {
    readonly type: ChannelType;
    start(): Promise<void>;
    stop(): Promise<void>;
    getRuntimeInfo(): ChannelRuntimeInfo;
    getLoginQr(): Promise<string>;
    send(envelope: ChannelOutgoingEnvelope): Promise<void>;
    handleCommand(command: string, payload?: unknown): Promise<unknown>;
    getRecentMessages?(): ChannelIncomingEnvelope[];
}

export interface ChannelProvider {
    readonly type: ChannelType;
    readonly metadata: ChannelMetadata;
    create(bootstrap: BootstrapConfig): IChannel;
}

export interface BootstrapConfig {
    type: ChannelType;
    name: string;
    storageDir: string;
}

export interface ChannelManagerService {
    init(): Promise<void>;
    getChannel(type: ChannelType): IChannel | undefined;
    listChannels(): IChannel[];
    ensureChannel(type: ChannelType): IChannel;
    start(type: ChannelType): Promise<void>;
    stop(type: ChannelType): Promise<void>;
    restart(type: ChannelType): Promise<void>;
}

export type { ChannelEvent };
