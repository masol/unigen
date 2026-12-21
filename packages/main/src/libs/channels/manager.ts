// packages/main/src/libs/channels/manager.ts
/**
 * 通道子系统管理器（v6）。
 *
 * 职责（极简）：
 *   1) 维护 `type → ChannelProvider` 静态映射；
 *   2) 维护 `type → IChannel` 活跃实例池；
 *   3) 生命周期控制：`start / stop / restart`；
 *   4) `init()`：注册 beforeQuit 并批量启动「`authenticated === true`」的通道。
 *
 * **不再负责**（对比 v5）：
 *   - 不再提供 `getLoginQr / submitVerifyCode / send / getRecentMessages`：
 *     调用方（rpc / orpc）先 `getChannel`（或 `ensureChannel`）拿到 IChannel，
 *     再直接调用；
 *   - 不再提供 `notifyXxx` 事件接收：IChannel 内部直接调用
 *     `dispatchMessage(type, envelope)` / `dispatchEvent(type, event)`，
 *     由业务层（messages/index.ts / event/index.ts）处理广播与持久化；
 *   - 不再校验 `agentDir`：agentDir 是业务配置，与通道生命周期无关。
 */
import { configService } from '$libs/store/index.js';
import { channelStorageDir } from '$libs/utils/sys/dir.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import type {
    ChannelConfig,
    ChannelType,
} from '$types/shared/channels.js';
import Logger from 'electron-log/main.js';
import pMap from 'p-map';
import type {
    BootstrapConfig,
    ChannelManagerService,
    ChannelProvider,
    IChannel,
} from './api.js';
import { defaultProviders } from './providers/index.js';

const P_MAP_CONCURRENCY = 4;

export class ChannelManager implements ChannelManagerService {
    private readonly providers = new Map<ChannelType, ChannelProvider>();
    private readonly channels = new Map<ChannelType, IChannel>();
    private inited = false;

    constructor(providers: ChannelProvider[] = defaultProviders()) {
        for (const p of providers) this.providers.set(p.type, p);
    }

    // ── 启动编排入口 ────────────────────────────────────────

    async init(): Promise<void> {
        if (this.inited) return;
        this.inited = true;

        appLife.beforeQuit.tapPromise('channels', async () => {
            await this.stopAll();
        });

        await this.startAllEligible();
    }

    // ── 通道实例获取 ────────────────────────────────────────

    getChannel(type: ChannelType): IChannel | undefined {
        return this.channels.get(type);
    }

    listChannels(): IChannel[] {
        return Array.from(this.channels.values());
    }

    ensureChannel(type: ChannelType): IChannel {
        const existing = this.channels.get(type);
        if (existing) return existing;

        const provider = this.requireProvider(type);
        const bootstrap: BootstrapConfig = {
            type,
            name: provider.metadata.name,
            storageDir: channelStorageDir(type),
        };
        const ch = provider.create(bootstrap);
        this.channels.set(type, ch);
        return ch;
    }

    // ── 生命周期控制 ────────────────────────────────────────

    async start(type: ChannelType): Promise<void> {
        const cfg = this.resolveConfig(type);
        if (!cfg || cfg.authenticated !== true) {
            Logger.debug(
                `[channels] ${type} 未登录 (authenticated!=true)，忽略 start()`,
            );
            return;
        }

        const ch = this.ensureChannel(type);
        try {
            await ch.start();
        } catch (e) {
            Logger.error(
                `[channels] 启动 ${type} 失败：${e instanceof Error ? e.message : String(e)
                }`,
            );
            this.channels.delete(type);
            throw e;
        }
    }

    async stop(type: ChannelType): Promise<void> {
        const ch = this.channels.get(type);
        if (!ch) return;
        try {
            await ch.stop();
        } catch (e) {
            Logger.error(
                `[channels] 停止 ${type} 抛出：${e instanceof Error ? e.message : String(e)
                }`,
            );
        } finally {
            this.channels.delete(type);
        }
    }

    async restart(type: ChannelType): Promise<void> {
        await this.stop(type);
        await this.start(type);
    }

    // ── 内部 ────────────────────────────────────────────────

    private resolveConfig(type: ChannelType): ChannelConfig | undefined {
        const list = configService().get('channels') ?? [];
        return list.find((c) => c.type === type);
    }

    private requireProvider(type: ChannelType): ChannelProvider {
        const p = this.providers.get(type);
        if (!p) {
            throw new Error(`[channels] 不支持的通道类型：${type}`);
        }
        return p;
    }

    /**
     * 批量启动 eligible channels：`authenticated === true`。
     */
    private async startAllEligible(): Promise<void> {
        const list = configService().get('channels') ?? [];
        const eligibleTypes: ChannelType[] = [];
        for (const c of list) {
            if (c.authenticated === true) {
                eligibleTypes.push(c.type);
            }
        }

        await pMap(
            eligibleTypes,
            async (type) => {
                try {
                    await this.start(type);
                } catch (e) {
                    Logger.error(
                        `[channels] 启动 ${type} 失败：${e instanceof Error ? e.message : String(e)
                        }`,
                    );
                }
            },
            { concurrency: P_MAP_CONCURRENCY },
        );
    }

    private async stopAll(): Promise<void> {
        const types = Array.from(this.channels.keys());
        await pMap(types, (t) => this.stop(t), {
            concurrency: P_MAP_CONCURRENCY,
        });
    }
}