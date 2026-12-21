// packages/main/src/libs/channels/orpc.ts
/**
 * 通道 orpc 过程（agentDir 绑定项目 + 二维码关联入口 + 取消）。
 *
 * 职责边界（v6）：
 *   - `setAgentDir` —— **纯业务配置**：写 `ChannelConfig.agentDir`；
 *       与 channel 生命周期**无关**；前置校验 `authenticated === true`；
 *   - `qrLoginURL` —— 通过 `ensureChannel` 拿到 IChannel 后调用其 `getLoginQr()`；
 *       支持「初次」与「重新」关联两场景（详见其 JSDoc）；
 *   - `cancelLogin` —— 取消登录尝试 + 依持久化 `authenticated` 决定是否恢复。
 *
 * 持久化 `authenticated` 的写入**只**发生在 `event/index.ts::dispatchEvent`，
 * 由事件驱动。本文件**不**直接修改它。
 */

import { MetaDirname } from '$libs/const.js';
import { projectManager } from '$libs/project/manager.js';
import { configService } from '$libs/store/index.js';
import { broadcast } from '$libs/utils/rpcevt.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import type {
    ChannelConfig,
    ChannelType,
} from '$types/shared/channels.js';
import { channelTypeSchema } from '$types/shared/channels.js';
import { os } from '@orpc/server';
import Logger from 'electron-log/main.js';
import fs from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';

// ── 工具函数 ────────────────────────────────────────────────────────────

async function isValidProjectDir(path: string): Promise<boolean> {
    if (!path || path.trim().length === 0) return false;
    try {
        const typeJsonPath = join(path, MetaDirname, 'type.json');
        await fs.access(typeJsonPath);
        return true;
    } catch {
        return false;
    }
}

function buildChannelConfig(
    type: ChannelType,
    authenticated: boolean,
    agentDir?: string,
): ChannelConfig {
    const cfg: ChannelConfig = { type, authenticated };
    if (agentDir && agentDir.length > 0) {
        cfg.agentDir = agentDir;
    }
    return cfg;
}

function resolveProjectPath(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) return '';
    return isAbsolute(trimmed)
        ? trimmed
        : resolve(configService().get('task_dir'), trimmed);
}

// ── orpc 过程 ───────────────────────────────────────────────────────────

/**
 * 更新指定通道的 `agentDir`（业务侧项目绑定），或清空之。
 *
 * 语义（v6）：
 *   - **前置校验**：`authenticated === true`；
 *   - `path` 为非空 → 校验是否为有效项目目录；
 *       有效则写入 `agentDir`，并调用 `ensureProjectByPath` 打开项目；
 *   - `path` 为 null / 空串 → 清空 `agentDir`；
 *   - 最后广播 `im:targetChanged`；
 *   - **不**影响 channel 的 start/stop。
 */
const setAgentDir = os
    .input(
        z.object({
            type: channelTypeSchema,
            path: z.string().nullable(),
        }),
    )
    .output(z.boolean())
    .handler(async ({ input }): Promise<boolean> => {
        const { type, path } = input;

        const prevConfig = configService().getChannel(type);
        if (!prevConfig || prevConfig.authenticated !== true) {
            throw new Error(
                `通道 ${type} 尚未关联（authenticated=false），` +
                `不允许设置 agentDir。请先完成关联。`,
            );
        }
        const prevAgentDir = prevConfig.agentDir;

        let validPath: string | null = null;
        if (path && path.trim().length > 0) {
            const absolute = resolveProjectPath(path);
            const ok = await isValidProjectDir(absolute);
            if (!ok) {
                throw new Error(
                    `路径不是有效的项目目录：${absolute}` +
                    `（缺少 ${MetaDirname}/type.json）`,
                );
            }
            validPath = absolute;
        }

        const nextConfig = buildChannelConfig(
            type,
            true,
            validPath ?? undefined,
        );

        try {
            configService().setChannel(nextConfig);
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels:orpc] setAgentDir 写入配置失败 (${type})：${msg}`,
            );
            throw e;
        }

        if (validPath) {
            try {
                await projectManager.ensureProjectByPath(validPath);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                Logger.error(
                    `[channels:orpc] ensureProjectByPath 失败：${msg}`,
                );
            }
        }

        broadcast({
            name: 'im:targetChanged',
            srcId: -1,
            payload: {
                project: validPath ?? null,
                channel: type,
            },
        });

        if (prevAgentDir !== (validPath ?? undefined)) {
            Logger.debug(
                `[channels:orpc] ${type} agentDir 变更：` +
                `${prevAgentDir ?? '(unset)'} → ${validPath ?? '(unset)'}`,
            );
        }

        return true;
    });

/**
 * 请求二维码关联 URL。
 *
 * 支持「初次关联」与「重新关联」两种场景，共用同一入口：
 *
 *   - **初次关联**（`channels` 池中无此 type 实例）：
 *     `ensureChannel` 建新实例 → `getLoginQr` → `IChannel.start` →
 *     `bot.run()` → SDK `onQrUrl` 回调 → 广播 `channel:qr` 拿到 url。
 *
 *   - **重新关联**（池中可能有 `authenticated=true` 内存态实例）：
 *     `IChannel.getLoginQr` 因 `this.authenticated` 拒绝（设计上要求上层
 *     先断开），因此此处**先 `stop()`**（清内存态 + 停 bot，保留
 *     `storageDir` 凭据、**不动** 持久化 `authenticated`）→ 重建新实例
 *     → `getLoginQr`。
 *
 * **持久化 `authenticated` 的写入只发生在 `event/index.ts::dispatchEvent`**，
 * 由 `channel:login authenticated` 事件驱动。本过程**不**直接改它——
 * 若用户在「重新关联」中途中止，则调用 `cancelLogin` 依持久化值决定回退。
 */
const qrLoginURL = os
    .input(z.object({ type: channelTypeSchema }))
    .output(z.string())
    .handler(async ({ input }): Promise<string> => {
        const { type } = input;

        // 若已有实例且非 stopped —— 先 stop 以便重建（重新关联 / 异常 stale）。
        // 说明：
        //   - stop() 会清 pendingQrLogin / bot / 内存态 authenticated；
        //   - storageDir 凭据文件**不动**（SDK 用于 session:restored 恢复）；
        //   - 持久化 authenticated **不动**（由 cancelLogin 依据此值决定是否
        //     恢复 start；由 dispatchEvent(login=authenticated) 覆盖为 true）。
        const existing = appLife.channels.getChannel(type);
        if (existing && existing.getRuntimeInfo().status !== 'stopped') {
            Logger.info(
                `[channels:orpc] qrLoginURL(${type}): 现有实例 status=` +
                `${existing.getRuntimeInfo().status}，先 stop 清理后再发起扫码`,
            );
            await appLife.channels.stop(type);
        }

        const ch = appLife.channels.ensureChannel(type);
        return ch.getLoginQr();
    });

/**
 * 取消正在进行的关联尝试（用户 ESC / 遮罩 / X）。
 *
 * 语义：**回退**——依据**持久化** `authenticated` 决定后续动作：
 *
 *   - `authenticated === true`（用户**重新关联**中途取消，此前是已关联态）：
 *     - 通道实例已 `stop()` 清掉内存态 + bot 已断；
 *     - 再次 `start(type)` → `bot.run()` → SDK 从 `storageDir` 恢复会话
 *       → `session:restored` 事件 → 广播 `channel:login authenticated`；
 *     - 若 SDK 无法恢复（凭据文件被外部清掉等），失败通过 `channel:error` 广播。
 *
 *   - `authenticated === false`（用户**初次关联**中途取消）：
 *     - 只 `stop()` 掉白占实例（无凭据可恢复）。
 *
 * **不写持久化 `authenticated`。** 全部由事件驱动。
 */
const cancelLogin = os
    .input(z.object({ type: channelTypeSchema }))
    .output(z.boolean())
    .handler(async ({ input }): Promise<boolean> => {
        const { type } = input;

        // 1) 清理当前（登录中）实例
        const ch = appLife.channels.getChannel(type);
        if (ch) {
            try {
                await appLife.channels.stop(type);
            } catch (e) {
                Logger.error(
                    `[channels:orpc] cancelLogin(${type}) stop 失败：${e instanceof Error ? e.message : String(e)
                    }`,
                );
            }
        }

        // 2) 依据持久化状态决定是否恢复运行
        const cfg = configService().getChannel(type);
        if (cfg?.authenticated === true) {
            try {
                await appLife.channels.start(type);
                Logger.info(
                    `[channels:orpc] cancelLogin(${type})：已关联场景，恢复 start`,
                );
            } catch (e) {
                Logger.error(
                    `[channels:orpc] cancelLogin(${type}) 恢复 start 失败：${e instanceof Error ? e.message : String(e)
                    }`,
                );
            }
        } else {
            Logger.info(
                `[channels:orpc] cancelLogin(${type})：初次关联取消，仅 stopped`,
            );
        }

        return true;
    });

// ── 导出 ────────────────────────────────────────────────────────────────

export const channelsOrpc = {
    setAgentDir,
    qrLoginURL,
    cancelLogin,
} as const;

export default channelsOrpc;