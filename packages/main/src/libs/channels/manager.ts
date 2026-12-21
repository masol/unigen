// packages/main/src/libs/channels/manager.ts
/**
 * 通道子系统管理器（v7）。
 *
 * 名称被修正：**唯一**持久化「是否关联过」的字段叫 `linked`。
 *
 * `startAllEligible` 语义：
 *   - `linked === true` 就尝试 start；
 *   - start 失败 → 记 error 但不删 linked（下次仍会尝试，直到 `unlinked` 事件）；
 *   - 不再将 authenticated 用作判断依据。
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

    // ── 启动编排 ────────────────────────────────────────────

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

    // ── 生命周期 ────────────────────────────────────────────

    async start(type: ChannelType): Promise<void> {
        const cfg = this.resolveConfig(type);
        if (!cfg || cfg.linked !== true) {
            Logger.debug(
                `[channels] ${type} 未关联（linked!=true），忽略 start()`,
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
        if (!p) throw new Error(`[channels] 不支持的通道类型：${type}`);
        return p;
    }

    /**
     * 启动所有 `linked === true` 的通道。
     * 语义：不是「authenticated=true」（这个名字已废弃）；
     *      `linked` 表示「有凭据，曾经关联过」，本地启动时都该试着拉起。
     */
    private async startAllEligible(): Promise<void> {
        const list = configService().get('channels') ?? [];
        const eligible = list
            .filter((c) => c.linked === true)
            .map((c) => c.type);

        await pMap(
            eligible,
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