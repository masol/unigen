// packages/renderer/src/route/page/settings/channels/channelsApi.ts
//
// 通道设置客户端写接口的薄封装（v7）。
//
// 变更点：
//   - 语义名称统一到 `linked`：不再引用 `authenticated`。
//   - `cancelLogin` 的注释更新：主进程现在只 stop，不隐式 start。

import { safeApi } from '$lib/utils/api';
import type { ChannelConfig, ChannelType } from '@app/main/types';
import log from 'electron-log/renderer';

/**
 * 保存单条通道配置（新增或整体替换）。
 *
 * 语义：
 *   - 传完整 `ChannelConfig`（`type` + `linked` + 可选 `agentDir`）；
 *   - `linked` 通常由主进程事件驱动写入，**不建议** UI 直接置 false；
 *   - 调用成功后主进程广播 `cfg:set`，渲染端 `configStore.channels`
 *     自动同步。
 */
export async function saveChannelConfig(config: ChannelConfig): Promise<void> {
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
 * 请求二维码关联 URL。
 *
 * 语义（v7）：
 *   - 主进程 `qrLoginURL` **不**顺手 stop 正在运行的实例；
 *   - 若通道已在有效会话中，会 throw（前端 toast 展示即可）；
 *   - 重新关联的场景由用户在卡片上先手动停止 → 再点「重新关联」，
 *     或依赖 `stop` 后的新实例扫码。
 */
export async function qrLoginURL(type: ChannelType): Promise<string> {
    return await safeApi().channels.qrLoginURL({ type });
}

/**
 * 取消正在进行的关联尝试。
 *
 * 语义（v7 修正）：
 *   - 主进程 **只 stop**，不再依 `linked` 隐式 `start`；
 *   - 若用户此前 `linked=true` 但中途取消，通道保持停止，
 *     需要在卡片上手动启动（或下次启动应用时 `init()` 自动拉起）。
 */
export async function cancelLogin(type: ChannelType): Promise<void> {
    try {
        await safeApi().channels.cancelLogin({ type });
    } catch (err) {
        log.warn(
            `[channels] cancelLogin(${type}) 失败：${err instanceof Error ? err.message : String(err)
            }`,
        );
    }
}

/**
 * 打开系统「选择目录」对话框，返回所选目录的绝对路径；用户取消返回 null。
 */
export async function openProjectDirectory(): Promise<string | null> {
    const pick = await safeApi().system.selectDirectory({
        title: '选择项目目录',
        defaultPath: '::task_dir',
    });
    return pick?.path ?? null;
}