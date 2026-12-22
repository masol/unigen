// packages/main/src/libs/channels/manager.ts
/**
 * 通道子系统管理器（v8）。
 *
 * 名称被修正：**唯一**持久化「是否关联过」的字段叫 `linked`。
 *
 * 「可启动」判定（v8 与 v7 的差异）：
 *   通道必须**同时**满足两个条件才允许运行：
 *     (a) `linked === true`   —— 有凭据，曾经关联过；
 *     (b) `agentDir` 非空且为有效项目目录 —— 知道该和哪个项目 / agent 对话。
 *
 *   背景：这是多 agent 体系。通道是「某项目 ↔ 某外部用户」的通信桥。
 *   没有 `agentDir`，通道收到消息也不知道派发给哪个 Agent。
 *
 *   `isEligible(cfg)` 是唯一判断依据；`startAllEligible` / `start` /
 *   `reconcile` 三处共用。
 *
 * `reconcile(type)`（v8 新增）：
 *   - 由外部（如 `orpc.setAgentDir` / `orpc.cancelLogin`）在配置变更后调用；
 *   - 内部复核 `isEligible`：满足则 `start()`，不满足则 `stop()`；
 *   - 保证「配置真值 → 通道生命周期」始终一致；
 *   - 幂等：无论当前是否在跑，调用结果收敛到期望状态。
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

/**
 * 通道是否满足「可启动」条件。
 *
 * `linked` 必须有；`agentDir` 必须非空。
 *
 * 注意：此处**不做** `isValidProjectDir` 磁盘校验——那是 `orpc.setAgentDir`
 * 写入时的一次性校验职责。此处只判断"字段层面已配置"，避免每次 reconcile
 * 都打一次 fs。若 `agentDir` 指向的目录后来被用户删除，`projectManager`
 * 的失败会被通道消息分发层捕获，不影响通道生命周期收敛。
 */
function isEligible(cfg: ChannelConfig | undefined | null): boolean {
    if (!cfg) return false;
    if (cfg.linked !== true) return false;
    if (typeof cfg.agentDir !== 'string') return false;
    if (cfg.agentDir.trim().length === 0) return false;
    return true;
}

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

    /**
     * 启动通道（幂等）。
     *
     * v8：条件从 `linked===true` 收紧为 `isEligible(cfg)`，
     * 即 `linked && agentDir`。不满足直接 return（不 throw，不报错），
     * 保持静默——上层 `reconcile` 负责收敛。
     */
    async start(type: ChannelType): Promise<void> {
        const cfg = this.resolveConfig(type);
        if (!isEligible(cfg)) {
            Logger.debug(
                `[channels] ${type} 不满足启动条件（linked=${cfg?.linked ?? false}, ` +
                `agentDir=${cfg?.agentDir ? 'set' : 'unset'}），忽略 start()`,
            );
            return;
        }

        // 幂等：若已在运行（或启动中），无需重复触发。WeChatChannel.start()
        // 内部本身也做 running/starting 保护，但在此处短路更清晰地避免
        // 无谓地重建实例。
        const existing = this.channels.get(type);
        if (existing) {
            const rt = existing.getRuntimeInfo();
            if (rt.status === 'running' || rt.status === 'starting') {
                return;
            }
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

    /**
     * 根据当前配置收敛通道状态（幂等）。
     *
     * - `isEligible(cfg)` 为真：
     *     - 若当前无实例 / 已停止 → `start()`；
     *     - 若已在运行（`running` / `starting`）→ no-op；
     *     - 若处于错误态（`error`）→ 先 `stop()` 再 `start()`（重新拉起）。
     * - `isEligible(cfg)` 为假：
     *     - 若当前有实例 → `stop()`；
     *     - 若无实例 → no-op。
     *
     * 调用时机：
     *   - `orpc.setAgentDir` 更新 `agentDir` 之后；
     *   - `orpc.cancelLogin` 结束之后；
     *   - 未来任何"通道配置"变更之后。
     *
     * **不**在 `event.dispatchEvent(login.authenticated)` 内调用：
     * `authenticated` 意味着通道内部 bot 已经跑起来（`getLoginQr → start`），
     * 此时 `agentDir` 是否已存在由用户自行配置——若已配置则 `status=running`
     * 自然收敛；若未配置则用户暂时不想要业务收发，等下次 `setAgentDir` 时
     * `reconcile` 再拉起。避免"扫码必启动业务通道"这种越权副作用。
     */
    async reconcile(type: ChannelType): Promise<void> {
        const cfg = this.resolveConfig(type);
        const ch = this.channels.get(type);
        const eligible = isEligible(cfg);

        if (eligible) {
            if (!ch) {
                await this.start(type);
                return;
            }
            const rt = ch.getRuntimeInfo();
            if (rt.status === 'running' || rt.status === 'starting') return;
            if (rt.status === 'error') {
                // 失败重试：清掉重建
                await this.stop(type);
                await this.start(type);
                return;
            }
            // stopped：直接 start
            await this.start(type);
            return;
        }

        // 不可启动：确保已停
        if (ch) {
            await this.stop(type);
        }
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
     * 启动所有满足 `isEligible` 的通道。
     *
     * v8：条件从 `linked===true` 收紧为 `linked && agentDir`。
     */
    private async startAllEligible(): Promise<void> {
        const list = configService().get('channels') ?? [];
        const eligible = list
            .filter((c) => isEligible(c))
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