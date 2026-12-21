// packages/main/src/libs/channels/rpc.ts
/**
 * 通道 RPC 入口（客户端 → 主进程）—— v3。
 *
 * 变化：
 *   - 移除 `list()` / `get()` / `enable()` / `disable()` / `setAgentDir()`：
 *     - 聚合视图由客户端自行拼装（meta + config + runtime）；
 *     - 启用 / 禁用 / 改 `agentDir` 属于「写配置」，客户端直接调用
 *       `configService.setChannel(...)` / `removeChannel(...)`，
 *       再调用 `start()` / `stop()` / `restart()` 控制生命周期。
 *   - 保留 `getRuntime` / `listRuntimes` 作为唯一推荐查询接口。
 */
import { appLife } from '$libs/utils/tapable/applife.js';
import type {
    ChannelOutgoingEnvelope,
    ChannelType,
} from '$types/shared/channels.js';

export const channelsRpc = {
    // ── 运行状态查询 ────────────────────────────────────────
    getRuntime: (type: ChannelType) => appLife.channels.getRuntime(type),
    listRuntimes: () => appLife.channels.listRuntimes(),

    // ── 运行时控制 ──────────────────────────────────────────
    start: (type: ChannelType) => appLife.channels.start(type),
    stop: (type: ChannelType) => appLife.channels.stop(type),
    restart: (type: ChannelType) => appLife.channels.restart(type),

    // ── 登录 ────────────────────────────────────────────────
    getLoginQr: (type: ChannelType) => appLife.channels.getLoginQr(type),
    submitVerifyCode: (type: ChannelType, code: string) =>
        appLife.channels.submitVerifyCode(type, code),

    // ── 出站 ────────────────────────────────────────────────
    send: (type: ChannelType, envelope: ChannelOutgoingEnvelope) =>
        appLife.channels.send(type, envelope),

    // ── 缓冲消息 ────────────────────────────────────────────
    getRecentMessages: (type: ChannelType, limit?: number) =>
        appLife.channels.getRecentMessages(type, limit),
} as const;