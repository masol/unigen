// packages/renderer/src/route/page/settings/channels/channelsApi.ts
//
// 通道设置客户端写接口的薄封装（v11）。
//
// 变更点：
//   - 语义名称统一到 `linked`：不再引用 `authenticated`。
//   - `qrLoginURL` 注释同步主进程 v9 行为：前置裸 stop，走扫码流程。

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
 * 语义（v9）：
 *   - 主进程 `qrLoginURL` 内部**前置裸 stop**（不 reconcile），随后
 *     `ensureChannel` + `getLoginQr()` 走扫码流程；客户端无需也无法
 *     手动停通道；
 *   - `getLoginQr()` 仍保留「当前会话运行中」防御（正常路径不会触发，
 *     因为前置 stop 已收敛）；
 *   - 扫码成功后主进程 `login.authenticated` 会写 `linked=true` 并
 *     `reconcile`：已绑定 `agentDir` → 恢复运行；未绑定 → 保持 stop。
 *   - 用户取消：`cancelLogin` → `stop`（自动恢复旧凭据）+ `reconcile`。
 */
export async function qrLoginURL(type: ChannelType): Promise<string> {
    return await safeApi().channels.qrLoginURL({ type });
}

/**
 * 取消正在进行的关联尝试。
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