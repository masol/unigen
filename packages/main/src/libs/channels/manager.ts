// packages/main/src/libs/channels/manager.ts
/**
 * 通道子系统管理器（v3）。
 *
 * 职责（进一步收窄）：
 *   1) 维护 `type → ChannelProvider` 静态映射；
 *   2) 维护 `type → IChannel` 活跃实例；
 *   3) 从 configService **只读** `channels[]`，按需 start/stop；
 *   4) 构造 `ChannelSink` 给每个通道，接收通道 `emit` 的事件，
 *      转发到 messages/channels/<type>（占位实现，本版本先做最小处理：
 *      状态/登录事件 → broadcast；消息事件 → 转发至 messages 通道）；
 *   5) 通过 `init()` 注册 beforeQuit 并批量启动。
 *
 * **不写配置**：
 *   - 启用 / 禁用 / 改 `agentDir` 由客户端直接
 *     `configService.setChannel(...)`（统一走 `cfg:set` 广播）；
 *   - manager 的 `start()` 会读取配置并检查 `enabled`，客户端需要
 *     先写配置再调用 `start()`（典型流程：`setChannel({ enabled: true })`
 *     → `start()`）；
 *   - 这样配置只有一个写入入口，避免状态漂移。
 *
 * 对外职责：
 *   - 不再返回「客户端应有的聚合信息」——客户端已有 meta + config；
 *   - `getRuntime` / `listRuntimes` 是**唯一推荐**的查询接口。
 */
import { configService } from '$libs/store/index.js';
import { broadcast } from '$libs/utils/rpcevt.js';
import { channelAgentDir, channelStorageDir } from '$libs/utils/sys/dir.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import type {
    ChannelConfig,
    ChannelErrorEvent,
    ChannelEvent,
    ChannelIncomingEnvelope,
    ChannelLoginEvent,
    ChannelOutgoingEnvelope,
    ChannelQrEvent,
    ChannelRuntimeInfo,
    ChannelType,
} from '$types/shared/channels.js';
import Logger from 'electron-log/main.js';
import pMap from 'p-map';
import type {
    BootstrapConfig,
    ChannelManagerService,
    ChannelProvider,
    ChannelSink,
    IChannel,
} from './api.js';
import { dispatchChannelEvent } from './messages/index.js';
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

        await this.startAllEnabled();
    }

    // ── 运行状态查询 ────────────────────────────────────────

    async getRuntime(type: ChannelType): Promise<ChannelRuntimeInfo | undefined> {
        const ch = this.channels.get(type);
        if (!ch) return undefined;
        return ch.getRuntimeInfo();
    }

    async listRuntimes(): Promise<ChannelRuntimeInfo[]> {
        const out: ChannelRuntimeInfo[] = [];
        for (const ch of this.channels.values()) {
            out.push(ch.getRuntimeInfo());
        }
        return out;
    }

    // ── 运行时控制 ──────────────────────────────────────────

    async start(type: ChannelType): Promise<void> {
        const existing = this.channels.get(type);
        if (existing) {
            const rt = existing.getRuntimeInfo();
            if (rt.status === 'running' || rt.status === 'starting') {
                return;
            }
            await this.stop(type);
        }

        const provider = this.requireProvider(type);
        const cfg = this.resolveConfig(type);
        if (!cfg || !cfg.enabled) {
            Logger.debug(`[channels] ${type} 未启用，忽略 start()`);
            return;
        }

        const bootstrap = this.buildBootstrap(provider, cfg);
        const sink = this.createSink(type);
        const ch = provider.create(bootstrap, sink);
        this.channels.set(type, ch);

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
            this.broadcastStoppedFallback(type);
        }
    }

    async restart(type: ChannelType): Promise<void> {
        await this.stop(type);
        await this.start(type);
    }

    // ── 登录 ────────────────────────────────────────────────

    async getLoginQr(type: ChannelType): Promise<string> {
        const ch = this.requireChannel(type);
        return ch.getLoginQr();
    }

    async submitVerifyCode(type: ChannelType, code: string): Promise<void> {
        const ch = this.requireChannel(type);
        await ch.handleCommand('submit-verify-code', { code });
    }

    // ── 出站 ────────────────────────────────────────────────

    async send(
        type: ChannelType,
        envelope: ChannelOutgoingEnvelope,
    ): Promise<void> {
        const ch = this.requireChannel(type);
        await ch.send(envelope);
    }

    // ── 缓冲消息 ────────────────────────────────────────────

    getRecentMessages(
        type: ChannelType,
        limit?: number,
    ): ChannelIncomingEnvelope[] {
        const ch = this.channels.get(type);
        if (!ch) return [];
        // 可选能力：不假设具体通道，用鸭子类型探测（通道内部自行实现）。
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const fn = (ch as any).getRecentMessages;
        if (typeof fn !== 'function') return [];
        try {
            const out = fn.call(ch) as ChannelIncomingEnvelope[];
            if (!Array.isArray(out)) return [];
            return limit && limit > 0 ? out.slice(-limit) : out;
        } catch (e) {
            Logger.error(
                `[channels] 读取 ${type} 最近消息失败：${e instanceof Error ? e.message : String(e)
                }`,
            );
            return [];
        }
    }

    // ── 通道实例 ────────────────────────────────────────────

    getChannel(type: ChannelType): IChannel | undefined {
        return this.channels.get(type);
    }

    // ── 内部：配置读取（只读） ──────────────────────────────

    private resolveConfig(type: ChannelType): ChannelConfig | undefined {
        const list = configService().get('channels') ?? [];
        return list.find((c) => c.type === type);
    }

    private effectiveAgentDir(type: ChannelType, configured?: string): string {
        return configured && configured.length > 0
            ? configured
            : channelAgentDir(type);
    }

    private buildBootstrap(
        provider: ChannelProvider,
        cfg: ChannelConfig,
    ): BootstrapConfig {
        const type = provider.type;
        return {
            type,
            name: provider.metadata.name,
            agentDir: this.effectiveAgentDir(type, cfg.agentDir),
            storageDir: channelStorageDir(type),
        };
    }

    private requireProvider(type: ChannelType): ChannelProvider {
        const p = this.providers.get(type);
        if (!p) {
            throw new Error(`[channels] 不支持的通道类型：${type}`);
        }
        return p;
    }

    private requireChannel(type: ChannelType): IChannel {
        const ch = this.channels.get(type);
        if (!ch) {
            throw new Error(`[channels] 通道 ${type} 未运行`);
        }
        return ch;
    }

    // ── 内部：事件接收与分发 ────────────────────────────────

    /**
     * 创建 `ChannelSink`：闭包持有 `type`，`emit` 时固定归属该通道。
     *
     * 之所以用闭包而非 `{ type }` 传参：
     *   - 使每条 event 都隐式携带来源 channel；
     *   - 通道无需关心转发目标，仅"emit"。
     */
    private createSink(type: ChannelType): ChannelSink {
        return {
            emit: (event: ChannelEvent) => {
                try {
                    this.handleEvent(type, event);
                } catch (e) {
                    Logger.error(
                        `[channels] 处理 ${type} 事件出错：${e instanceof Error ? e.message : String(e)
                        }`,
                        event,
                    );
                }
            },
        };
    }

    /** 事件唯一入口。此处是事件 -> broadcast / messages 的分流点。 */
    private handleEvent(type: ChannelType, event: ChannelEvent): void {
        switch (event.kind) {
            case 'status': {
                const payload: ChannelRuntimeInfo = event.runtime;
                broadcast({ name: 'channel:status', srcId: -1, payload });
                break;
            }
            case 'qr': {
                const payload: ChannelQrEvent = { type, url: event.url };
                broadcast({ name: 'channel:qr', srcId: -1, payload });
                break;
            }
            case 'login': {
                const payload: ChannelLoginEvent = {
                    type,
                    state: event.state,
                    retry: event.retry,
                };
                broadcast({ name: 'channel:login', srcId: -1, payload });
                break;
            }
            case 'message': {
                // 消息入站：交给 messages/channels/<type> 的处理器。
                // 该函数暂为占位（console 打印 + 空操作），由使用者后续实现。
                void dispatchChannelEvent(type, event);
                break;
            }
            case 'error': {
                const payload: ChannelErrorEvent = {
                    type,
                    error: event.error,
                };
                broadcast({ name: 'channel:error', srcId: -1, payload });
                break;
            }
            default: {
                // exhaustive check（编译期校验）
                const _never: never = event;
                void _never;
            }
        }
    }

    /**
     * 当通道停止（不论从何处发起）时，兜底广播一次 `stopped` 状态，
     * 避免客户端因为没收到通道内部 `emit` 而残留 running 状态。
     */
    private broadcastStoppedFallback(type: ChannelType): void {
        const provider = this.providers.get(type);
        if (!provider) return;
        const cfg = this.resolveConfig(type);
        const payload: ChannelRuntimeInfo = {
            type,
            status: 'stopped',
            authenticated: false,
            agentDir: this.effectiveAgentDir(type, cfg?.agentDir),
        };
        broadcast({ name: 'channel:status', srcId: -1, payload });
    }

    // ── 内部：批量启动 / 停止 ───────────────────────────────

    private async startAllEnabled(): Promise<void> {
        const list = configService().get('channels') ?? [];
        const enabledTypes = list
            .filter((c) => c.enabled === true)
            .map((c) => c.type);

        await pMap(
            enabledTypes,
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