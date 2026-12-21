// packages/renderer/src/route/page/settings/channels/channelsApi.ts
//
// 通道设置客户端写接口的薄封装。
//
// 背景：
//   - 主进程侧 `ChannelManager` 只读配置，`agentDir` / `authenticated` 等
//     唯一写入口是 `configService.setChannel(...)` —— 该写入会触发 `cfg:set`
//     广播，渲染端 `configStore.channels` 自动同步；
//   - `authenticated` 不由 UI 直接写，由通道登录/注销事件驱动写入；
//   - 所有写操作统一走 `safeApi()`，本模块只做「集中化调用点」。

import { safeApi } from '$lib/utils/api';
import type { ChannelConfig, ChannelType } from '@app/main/types';
import log from 'electron-log/renderer';

/**
 * 保存单条通道配置（新增或整体替换）。
 *
 * 语义：
 *   - 传完整 `ChannelConfig`（`type` + `authenticated` + 可选 `agentDir`）；
 *   - 若 `agentDir` 为 undefined，表示「使用默认目录」；
 *   - 调用成功后主进程广播 `cfg:set`（`name = "channels"`），
 *     渲染端 `configStore.channels` 自动同步。
 *
 * 面板 UI 目前**不直接调用**本函数 —— `authenticated` 由登录事件驱动写入。
 * 保留供其它场景（迁移、批量修复）使用。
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
 * 请求二维码关联 URL —— 驱动通道进入关联态并返回二维码 URL。
 *
 * 语义：**重新关联也走此函数**。主进程 `channelsOrpc.qrLoginURL` 会先 stop
 * 掉已有实例（若有），再建新实例并发起新的扫码流程。
 *
 * 事件通道：
 *   - `channel:qr`            → 二维码已生成（url）
 *   - `channel:login state`   → scanned / expired / need-code / authenticated
 *   - `channel:error`         → 错误
 *
 * 返回的 Promise 与 `channel:qr` 事件互为冗余（双保险）；通道层 `pendingQrLogin`
 * 已并发合并。
 */
export async function qrLoginURL(type: ChannelType): Promise<string> {
    return await safeApi().channels.qrLoginURL({ type });
}

/**
 * 取消正在进行的关联尝试（用户 ESC / 遮罩 / X）。
 *
 * 语义：**回退**——主进程侧 `channelsOrpc.cancelLogin`：
 *   - 持久化 `authenticated === true`（重新关联场景）→ 恢复 start / 会话；
 *   - 持久化 `authenticated === false`（初次关联场景）→ 仅 stop。
 *
 * 前端**不感知**上述分支——由通道随即广播的事件驱动 UI（弹窗已关，
 * 但卡片显示 / 状态由 `configStore` + `cfg:set` 自动同步）。
 *
 * 返回值仅调试用；错误被记录但不抛出，避免阻断弹窗关闭流程。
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