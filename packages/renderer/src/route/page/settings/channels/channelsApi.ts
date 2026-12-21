// packages/renderer/src/route/page/settings/channels/channelsApi.ts
//
// 通道设置客户端写接口的薄封装。
//
// 背景：
//   - 主进程侧 `ChannelManager` 只读配置（v3 设计），启用 / 禁用 / 改
//     `agentDir` 的**唯一写入口**是 `configService.setChannel(...)`
//     —— 该写入会触发 `cfg:set` 广播，渲染端 `configStore.channels`
//     自动同步。
//   - 所有写操作统一走 `safeApi()`，本模块只做「集中化调用点」，不再
//     自行声明/收窄 `ChannelClientApi` 形状；方法是否实现由调用点直接判定。
//
// 设计意图：把所有走 safeApi 的通道写操作集中在此，UI / store 不直接
// 触碰 safeApi 的形状；`safeApi().channels.*` 上线后，
// 本文件以外的任何代码都不需要修改。

import { safeApi } from '$lib/utils/api';
import type { ChannelConfig } from '@app/main/types';
import log from 'electron-log/renderer';

/**
 * 保存单条通道配置（新增或整体替换）。
 *
 * 语义：
 *   - 传完整 `ChannelConfig`（`type` + `enabled` + 可选 `agentDir`）；
 *   - 若 `agentDir` 为 undefined，表示「使用默认目录」，由 Manager 推导；
 *   - 调用成功后，主进程应广播 `cfg:set`（`name = "channels"`），
 *     渲染端 `configStore.channels` 将自动同步——UI 因此无需本地写回。
 *
 * 若 `safeApi().channels.setChannel` 尚未实现，本函数**静默 no-op**，
 * 仅记录一条 warn。这样 UI 在 API 未接线期间仍能稳定运行（不误报
 * 错误、不破坏渲染流程）。
 */
export async function saveChannelConfig(config: ChannelConfig): Promise<void> {
    // safeApi() 的运行时对象目前尚未声明 channels 字段，用一次窄化 cast 收口。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const channels = (safeApi() as any)?.channels as
        | { setChannel?: (config: ChannelConfig) => Promise<void> }
        | undefined;

    if (typeof channels?.setChannel !== 'function') {
        log.warn(
            `[channels] safeApi().channels.setChannel 尚未实现，忽略写入：${config.type}`,
        );
        return;
    }

    await channels.setChannel(config);
}

/**
 * 打开系统「选择目录」对话框，返回所选目录的绝对路径；
 * 用户取消时返回 null。
 */
export async function openProjectDirectory(): Promise<string | null> {
    const pick = await safeApi().system.selectDirectory({
        title: '选择项目目录',
        defaultPath: '::task_dir',
    });

    return pick?.path ?? null;
}