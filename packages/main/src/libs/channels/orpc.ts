// packages/main/src/libs/channels/orpc.ts
/**
 * 通道 orpc 过程（agentDir 绑定 + 二维码关联 + 取消 + 批量运行态快照）。
 *
 * 语义（v8）—— 见 `types/shared/channels.ts` 文件头：
 *   - `linked`（持久化）= 曾经关联过（凭据落盘）；
 *   - `agentDir`（持久化）= 绑定的项目 / agent；
 *   - `loggedIn`（runtime）= 当前会话活着。
 *
 * 「是否启动通道」= `linked && agentDir`（`manager.isEligible`）。
 *
 * v8 变更：
 *   - `setAgentDir` 成功后调用 `manager.reconcile(type)`：
 *     - 设置/更新 agentDir 且 linked=true → 通道启动；
 *     - 清空 agentDir                    → 通道终止。
 *   - `cancelLogin` 结束后调用 `manager.reconcile(type)`：
 *     - 若配置仍满足启动条件（linked && agentDir），恢复运行；
 *     - 否则保持停止。
 *
 * v9 变更：
 *   - `qrLoginURL` 内部主动检测 `running/starting` 并 **前置 stop**。
 *     客户端没有手动启/停入口，重新关联必须走「扫码」路径，
 *     因此必须在这里保证进入 `getLoginQr` 时通道处于 stopped。
 *     ⚠ 这里的 stop 是**裸 stop**，不跟 `reconcile`——否则配置
 *     eligible 时会被立刻拉起来，重新触发「当前会话运行中」错误。
 *
 * v10 新增：
 *   - `getRunningSnapshot`：批量返回**当前处于 running / starting** 的
 *     通道 runtime 快照（只读）。用途：客户端 store 初始化晚于首轮
 *     `channel:status` 广播时，主动拉一次进行同步兜底。
 *     本接口**不触发** `reconcile` / `start` / `stop`，也不读写 `linked`。
 *
 * v11 变更：
 *   - `setAgentDir` 只负责写配置、广播、reconcile，**不再**打开项目窗口；
 *     项目窗口由入站消息处理（`messages/index.ts`）在收到消息后按需
 *     `projectManager.ensureProjectByPath` 打开。
 */

import { MetaDirname } from '$libs/const.js';
import { configService } from '$libs/store/index.js';
import { broadcast } from '$libs/utils/rpcevt.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import type {
    ChannelConfig,
    ChannelRuntimeInfo,
    ChannelType,
} from '$types/shared/channels.js';
import {
    channelRuntimeInfoSchema,
    channelTypeSchema,
} from '$types/shared/channels.js';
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
 * 前置：`linked === true`（有凭据才允许绑定 agentDir）。
 * 后置：调用 `manager.reconcile(type)` 收敛通道生命周期：
 *   - 绑定 → 满足条件 → start；
 *   - 清空 → 不满足条件 → stop。
 *
 * 注意：本方法**不**打开项目窗口。项目窗口只在收到入站消息后由
 * `messages/index.ts` 按需调用 `projectManager.ensureProjectByPath` 打开。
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

        // 生命周期收敛：agentDir 变更后立即同步运行状态。
        try {
            await appLife.channels.reconcile(type);
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels:orpc] setAgentDir(${type}) 后 reconcile 失败：${msg}`,
            );
            // 不 rethrow：配置已生效，生命周期收敛失败不影响后续，UI 会依据
            // 后续 status 广播看到实际状态。
        }

        return true;
    });

/**
 * 请求二维码关联 URL。
 *
 * **客户端不提供手动启/停入口** —— 通道生命周期完全由配置
 * （`linked && agentDir`）经 `manager.reconcile` 自动收敛。
 *
 * 语义（v9）：
 *   1. 若目标通道当前 `running / starting` → **先 stop**（裸 stop，
 *      不跟 `reconcile`）。客户端没有办法自己去 stop，且若这里跟
 *      `reconcile`，`eligible` 通道会被立刻拉起，重新构成「当前会话
 *      运行中」错误。
 *   2. `ensureChannel(type)` → 复用或新建实例（stop 会 `delete` 旧实例）。
 *   3. `getLoginQr()`：
 *        - `backupStorageBeforeRelogin()` 备份 + 清空 storageDir；
 *        - `start()` → `bot.run()` → 二维码事件 → resolve URL；
 *        - 内部仍保留 `running/starting` 保护作为防御，正常路径不会触发。
 *
 * 之后：
 *   - 用户取消 → `cancelLogin(type)`：stop（会自动恢复旧凭据）+ reconcile；
 *   - 用户扫码成功 → `login.authenticated` 写 `linked=true` + reconcile
 *     （若未绑定 `agentDir`，`reconcile` 会把刚启动的通道重新 stop）。
 */
const qrLoginURL = os
    .input(z.object({ type: channelTypeSchema }))
    .output(z.string())
    .handler(async ({ input }): Promise<string> => {
        const { type } = input;

        // 前置裸 stop（不 reconcile）：客户端没有手动 stop 的能力；
        // 重新关联必须走「扫码」路径，必须让通道先 `stopped`。
        // 注意：**禁止**在这里跟 `reconcile` —— 若配置仍 eligible，
        // `reconcile` 会把它立刻拉起来，`getLoginQr` 又会因「当前会
        // 话运行中」拒绝，构成死锁（v8 的 bug）。
        const existing = appLife.channels.getChannel(type);
        if (existing) {
            const rt = existing.getRuntimeInfo();
            if (rt.status === 'running' || rt.status === 'starting') {
                try {
                    await appLife.channels.stop(type);
                } catch (e) {
                    Logger.error(
                        `[channels:orpc] qrLoginURL(${type}) 前置 stop 失败：` +
                        `${e instanceof Error ? e.message : String(e)}`,
                    );
                }
            }
        }

        const ch = appLife.channels.ensureChannel(type);
        return ch.getLoginQr();
    });

/**
 * 取消正在进行的关联尝试。
 *
 * 语义（v8）：
 *   - 先 `stop()`（不隐式 start，避免下一轮扫码弹窗）；
 *   - 之后 `reconcile(type)`：
 *       - 若配置仍满足启动条件（`linked && agentDir`），恢复运行；
 *       - 否则保持停止。
 *   - 消除 v7 的「仅看 linked 就无条件 start」的缺陷——那会导致
 *     用户只关联未设 agentDir 的通道被强行拉起。
 */
const cancelLogin = os
    .input(z.object({ type: channelTypeSchema }))
    .output(z.boolean())
    .handler(async ({ input }): Promise<boolean> => {
        const { type } = input;

        try {
            await appLife.channels.stop(type);
        } catch (e) {
            Logger.error(
                `[channels:orpc] cancelLogin(${type}) stop 失败：${e instanceof Error ? e.message : String(e)
                }`,
            );
        }

        try {
            await appLife.channels.reconcile(type);
        } catch (e) {
            Logger.error(
                `[channels:orpc] cancelLogin(${type}) reconcile 失败：${e instanceof Error ? e.message : String(e)
                }`,
            );
        }

        const cfg = configService().getChannel(type);
        Logger.info(
            `[channels:orpc] cancelLogin(${type})：已 stop` +
            (cfg?.linked && cfg?.agentDir
                ? `；配置满足启动条件，已 reconcile 恢复运行`
                : `；配置不满足启动条件，保持停止`),
        );
        return true;
    });

/**
 * 批量返回**当前处于 `running` / `starting`** 的通道 runtime 快照。
 *
 * 用途：客户端 store 初始化时机常晚于主进程首轮 `channel:status` 广播，
 *   会漏掉 seq 为 1..N 的状态事件。本接口供 store 初始化后主动拉一次
 *   进行"基线同步"，后续靠 `channel:status` 事件做增量修补。
 *
 * 设计约束：
 *   - **纯只读**：不调用 `start` / `stop` / `reconcile`；
 *   - 只返回 `status ∈ {running, starting}` 的通道；未运行（stopped/error）
 *     的通道由客户端从自身 config 侧推导展示，不来自本接口；
 *   - 返回的 `ChannelRuntimeInfo` 与 `channel:status` 广播 payload 同构，
 *     客户端可以直接塞进 `runtimeByType` 做覆盖合并。
 */
const getRunningSnapshot = os
    .input(z.void().optional())
    .output(z.array(channelRuntimeInfoSchema))
    .handler(async (): Promise<ChannelRuntimeInfo[]> => {
        const out: ChannelRuntimeInfo[] = [];
        for (const ch of appLife.channels.listChannels()) {
            const rt = ch.getRuntimeInfo();
            if (rt.status === 'running' || rt.status === 'starting') {
                out.push(rt);
            }
        }
        return out;
    });

// ── 导出 ────────────────────────────────────────────────────────────────

export const channelsOrpc = {
    setAgentDir,
    qrLoginURL,
    cancelLogin,
    getRunningSnapshot,
} as const;

export default channelsOrpc;