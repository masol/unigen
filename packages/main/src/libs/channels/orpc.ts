// packages/main/src/libs/channels/orpc.ts
/**
 * 通道 orpc 过程（agentDir 绑定 + 二维码关联 + 取消）。
 *
 * 语义（v7）—— 见 `types/shared/channels.ts` 文件头：
 *   - `linked`（持久化）= 曾经关联过（凭据落盘）；
 *   - `loggedIn`（runtime）= 当前会话活着。
 *
 * 本文件所有「是否允许」判断一律走 `linked`，**不**走 `loggedIn`；
 * 只有在需要「当前能不能发 / 该不该停 bot」时才看 runtime。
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
        await fs.access(join(path, MetaDirname, 'type.json'));
        return true;
    } catch {
        return false;
    }
}

function buildChannelConfig(
    type: ChannelType,
    linked: boolean,
    agentDir?: string,
): ChannelConfig {
    const cfg: ChannelConfig = { type, linked };
    if (agentDir && agentDir.length > 0) cfg.agentDir = agentDir;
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
 * 更新 agentDir（业务侧项目绑定）或清空。
 *
 * 前置：`linked === true`（曾经关联过才允许设 agentDir，
 * 关联里没有凭据时设置的 agentDir 会成孤儿）。
 * 语义：与通道生命周期无关，不联动 start/stop。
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
        if (!prevConfig || prevConfig.linked !== true) {
            throw new Error(
                `通道 ${type} 尚未关联（linked=false），不允许设置 agentDir。请先完成关联。`,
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
 * ⚠ **不**在入口处顺手 `stop` 现有实例（v6 的老行为）——
 *   若实例正在 running，stop 会中断正在跑的会话（这是巨大的
 *   副作用，也是此前「关联完 bot 被杀」的帮凶之一）。
 *
 * 正确做法：
 *   1. 若池里有实例 —— 直接调 `getLoginQr()`。
 *      由 IChannel 自己决定语义：
 *        - 首次进入（stopped）：`getLoginQr` 会 `start()` 并走扫码；
 *        - 已关联但 stopped（linked=true, status=stopped）：
 *          `getLoginQr` 应重新 ── 见 WeChatChannel 实现，它会清空
 *          storageDir 备份后强走扫码；
 *        - 已关联且 running：**拒绝**（正在跑，不让打断）。
 *          这种场景是「用户想看二维码」但 bot 本跑着的误操作 ——
 *          应该由 UI 显式提供「先停再关联」的动作。
 *   2. 池里没实例 —— `ensureChannel` 建一个，调 `getLoginQr()`。
 */
const qrLoginURL = os
    .input(z.object({ type: channelTypeSchema }))
    .output(z.string())
    .handler(async ({ input }): Promise<string> => {
        const { type } = input;
        const ch = appLife.channels.ensureChannel(type);
        return ch.getLoginQr();
    });

/**
 * 取消正在进行的关联尝试。
 *
 * 语义（v7 修正）：
 *   - **只 `stop()`**。不隐式 `start()`！
 *   - v6 里「`linked === true` → 恢复 start」是 bug：
 *       用户在「重新关联」中按 ESC，`linked` 还是 true，
 *       `cancelLogin` 就会立刻用旧凭据把 bot 拉起来 → 用户看到
 *       诡异的重连事件 + 又进入下一轮扫码 → 状态机混乱。
 *   - 用户已有关联凭据但主动取消这次重扫：**通道保持停止**。
 *     要恢复会话：让用户自己在卡片上点「启动」，或下次启动
 *     `init()` 自动拉起。这是最不乱、可预期行为。
 *   - 初次关联中途取消：同理，只 stop，清白收尾。
 */
const cancelLogin = os
    .input(z.object({ type: channelTypeSchema }))
    .output(z.boolean())
    .handler(async ({ input }): Promise<boolean> => {
        const { type } = input;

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

        const linked = configService().getChannel(type)?.linked === true;
        Logger.info(
            `[channels:orpc] cancelLogin(${type})：已 stop` +
            (linked
                ? `；linked=true（已有凭据），保持停止 —— 需恢复请在卡片上手动启动`
                : `；linked=false（初次关联），收尾完成`),
        );
        return true;
    });

// ── 导出 ────────────────────────────────────────────────────────────────

export const channelsOrpc = {
    setAgentDir,
    qrLoginURL,
    cancelLogin,
} as const;

export default channelsOrpc;