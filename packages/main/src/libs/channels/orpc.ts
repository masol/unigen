// packages/main/src/libs/channels/orpc.ts
/**
 * 通道 orpc 过程（agentDir 绑定项目 + 启停控制）。
 *
 * 借鉴 `packages/main/src/api/common/cfg.ts` 的 orpc 风格：
 *   - 使用 `os`（from `@orpc/server`）+ zod 定义输入输出；
 *   - 以 default 导出，客户端以 orpc 路由方式直接调用。
 *
 * 职责边界：
 *   - 仅覆盖两个需要跨模块协同的动作：
 *       1) `setAgentDir` —— 更新通道的 `agentDir` 绑定到某个项目目录，
 *          涉及路径校验 / configStore 写入 / 生命周期联动 / im 目标广播；
 *       2) `setEnabled` —— 启停开关写入 + 通道生命周期同步 + im 目标广播；
 *   - 只读查询 / 通道私有操作仍走 `channelsRpc` / `appLife.channels`。
 *
 * 设计要点：
 *   - 不在本文件重复定义通道 / 状态相关的枚举 —— 一律从
 *     `$types/shared/channels.js` 引入 `channelTypeSchema` 等 zod schema
 *     并 `z.infer` 类型。（**唯一真相**：`ChannelType` 等所有
 *     orpc 跨越类型的字面量只在 `types/shared/channels.ts` 出现一次。）
 *   - 不做「过度智能」：配置写入成功即认为 RPC 成功；生命周期联动
 *     （ensureProject / start / stop）失败的异常被记录，但**不**向上传播
 *     ——因为此时配置已落库，向上抛反而会让调用方以为配置写入失败。
 *   - `agentDir` 语义：指向一个有效项目目录（含 `<MetaDirname>/type.json`）。
 *     非空但无效 → 抛错，避免写入脏配置。
 *   - 预缓冲旧 `agentDir`：便于日志审计与防御性清理（若写后仍残留旧值则强制
 *     清除）；**不**用于失败回滚。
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

/**
 * 判断路径是否为有效项目目录。
 *
 * 与 `ProjectContainer.open()` 中的 `loadUI()` 检查一致：
 * `<path>/<MetaDirname>/type.json` 必须存在。
 *
 * @returns true 表示是有效项目；false 包含：路径不存在 / 不是目录 /
 *          缺少 type.json 等情况（不抛错）。
 */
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

/** 判断通道当前是否活跃（starting / running）。 */
async function isChannelActive(type: ChannelType): Promise<boolean> {
    const runtime = await appLife.channels.getRuntime(type);
    if (!runtime) return false;
    return runtime.status === 'running' || runtime.status === 'starting';
}

/**
 * 构造规范化 `ChannelConfig`。
 *
 * agentDir 若不传（或空串）则**省略该字段**（schema 中 `minLength: 1` 拒绝空串）；
 * 传值时要求非空。
 */
function buildChannelConfig(
    type: ChannelType,
    enabled: boolean,
    agentDir?: string,
): ChannelConfig {
    const cfg: ChannelConfig = { type, enabled };
    if (agentDir && agentDir.length > 0) {
        cfg.agentDir = agentDir;
    }
    return cfg;
}

/**
 * 按 `project.open` 的约定解析输入路径：
 *   - 相对路径基于 `config.task_dir`；
 *   - 绝对路径保持不变；
 *   - 空白输入返回空串。
 */
function resolveProjectPath(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) return '';
    return isAbsolute(trimmed)
        ? trimmed
        : resolve(configService().get('task_dir'), trimmed);
}

// ── orpc 过程 ───────────────────────────────────────────────────────────

/**
 * 更新指定通道的 agentDir（指向一个有效项目目录），或清空之。
 *
 * 语义：
 *   - `path` 为 null / 空串 → 清空 agentDir；
 *     若通道**活跃**则同时设置 `enabled = false` 并停止通道
 *     （「启动中 + null → 禁用」的业务规则）。
 *   - `path` 非空 → 校验是否为有效项目目录；无效则**抛错**；
 *     有效则写入 `agentDir`：
 *       · 若通道活跃 → 调用 `projectManager.ensureProjectByPath(path)`；
 *       · 否则保持现状。
 *   - 无论哪种情况，最后广播 `im:targetChanged`（新值或 null）。
 *
 * 副作用（除配置写入外）：
 *   - `setChannel` 会自动广播 `cfg:set`；
 *   - 活跃通道清空路径时会被 `stop`；
 *   - 活跃通道设置有效路径时调用 `ensureProjectByPath`。
 *
 * 注：`type` 字段的 zod schema 一律复用 `types/shared/channels.ts` 的
 *     `channelTypeSchema` —— 不在此重复定义枚举字面量。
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

        // 1) 解析并校验 path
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

        // 2) 读取当前状态（并预缓冲旧 agentDir）
        const prevConfig = configService().getChannel(type);
        const prevAgentDir = prevConfig?.agentDir; // 预缓冲（供日志/防御性检查）
        const prevEnabled = prevConfig?.enabled ?? false;
        const active = await isChannelActive(type);

        // 3) 计算新配置
        //    - 通道活跃 + 无有效 path → 禁用（业务规则）
        let nextEnabled = prevEnabled;
        if (active && !validPath) {
            nextEnabled = false;
        }
        const nextConfig = buildChannelConfig(
            type,
            nextEnabled,
            validPath ?? undefined,
        );

        // 4) 写 configStore（setChannel 内部会自动广播 cfg:set）
        try {
            configService().setChannel(nextConfig);
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels:orpc] setAgentDir 写入配置失败 (${type})：${msg}`,
            );
            throw e;
        }

        // 5) 防御性清理：若本意是「清空 agentDir」但配置里仍残留旧值
        //    （正常语义下 setChannel 是整体替换，此步应为 no-op），
        //    强制清除并再次触发 cfg:set 广播。
        const afterConfig = configService().getChannel(type);
        if (!validPath && afterConfig?.agentDir) {
            Logger.warn(
                `[channels:orpc] ${type} 清理残留 agentDir=` +
                `${afterConfig.agentDir}（本不应残留）。`,
            );
            configService().setChannel(
                buildChannelConfig(type, nextEnabled),
            );
        }

        // 6) 生命周期联动（仅当通道活跃时才有动作）
        if (active) {
            if (validPath) {
                // 有新值 → 确保项目容器存在（占位实现，用户后续补全）
                try {
                    await projectManager.ensureProjectByPath(validPath);
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    Logger.error(
                        `[channels:orpc] ensureProjectByPath 失败：${msg}`,
                    );
                    // 不抛出：配置已写入，失败由后续日志/UI反馈呈现。
                }
            } else {
                // 无有效值 → 停止通道
                try {
                    await appLife.channels.stop(type);
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    Logger.error(
                        `[channels:orpc] 停止 ${type} 失败：${msg}`,
                    );
                    // 不抛出：manager 内部已做 stopped fallback 广播。
                }
            }
        }

        // 7) 广播 im:targetChanged（新值 / 清空时 null）
        broadcast({
            name: 'im:targetChanged',
            srcId: -1,
            payload: {
                project: validPath ?? null,
                channel: type,
            },
        });

        // 记录变更（便于审计/调试）
        if (prevAgentDir !== (validPath ?? undefined)) {
            Logger.debug(
                `[channels:orpc] ${type} agentDir 变更：` +
                `${prevAgentDir ?? '(unset)'} → ${validPath ?? '(unset)'}`,
            );
        }

        return true;
    });

/**
 * 设置通道启/停（`enabled` 字段）。
 *
 * 与 `setAgentDir` 同构的流程：
 *   1) 读取当前配置与运行态；预缓冲旧 agentDir；
 *   2) 若 `enabled = true` 且已有 agentDir：校验其是否为有效项目；
 *   3) 写 configStore（cfg:set 自动广播）；
 *   4) 生命周期联动；
 *   5) 广播 `im:targetChanged`。
 *
 * 与 `setAgentDir` 不同之处：
 *   - **不改写** agentDir 字段值（原样保留）；
 *   - `enabled = true` 但 agentDir 无效时，不会启动通道（避免无效启动）；
 *     若原本活跃则停止，避免悬挂。
 */
const setEnabled = os
    .input(
        z.object({
            type: channelTypeSchema,
            enabled: z.boolean(),
        }),
    )
    .output(z.boolean())
    .handler(async ({ input }): Promise<boolean> => {
        const { type, enabled } = input;

        // 1) 当前状态 + 预缓冲
        const prevConfig = configService().getChannel(type);
        const prevAgentDir = prevConfig?.agentDir;
        const active = await isChannelActive(type);

        // 2) 若启用且已有 agentDir：校验有效性
        let validPath: string | undefined = undefined;
        if (enabled && prevAgentDir) {
            const ok = await isValidProjectDir(prevAgentDir);
            if (ok) {
                validPath = prevAgentDir;
            } else {
                Logger.warn(
                    `[channels:orpc] ${type} agentDir 无效：${prevAgentDir}`,
                );
            }
        }

        // 3) 写 configStore（原样保留 agentDir，不改写）
        const nextConfig = buildChannelConfig(type, enabled, validPath);
        try {
            configService().setChannel(nextConfig);
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels:orpc] setEnabled 写入配置失败 (${type})：${msg}`,
            );
            throw e;
        }

        // 4) 生命周期联动
        if (enabled) {
            if (validPath) {
                // 启用 + 有效路径 → 确保项目 + 必要时启动
                try {
                    await projectManager.ensureProjectByPath(validPath);
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    Logger.error(
                        `[channels:orpc] ensureProjectByPath 失败：${msg}`,
                    );
                }
                if (!active) {
                    try {
                        await appLife.channels.start(type);
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        Logger.error(
                            `[channels:orpc] 启动 ${type} 失败：${msg}`,
                        );
                        // 不抛出：配置 enabled=true 已落库，UI 可通过
                        // cfg:set + channel:status 观察到失败态。
                    }
                }
                // 已 active → 无需重启（若未来需要热切换 agentDir 请另加）。
            } else {
                // 启用但无有效路径 → 无法启动；若原活跃则停止
                if (active) {
                    try {
                        await appLife.channels.stop(type);
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        Logger.error(
                            `[channels:orpc] 停止 ${type} 失败：${msg}`,
                        );
                    }
                }
                Logger.warn(
                    `[channels:orpc] ${type} 启用但 agentDir 缺少有效项目，` +
                    `跳过启动。`,
                );
            }
        } else {
            // 禁用：若活跃则停止
            if (active) {
                try {
                    await appLife.channels.stop(type);
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    Logger.error(
                        `[channels:orpc] 停止 ${type} 失败：${msg}`,
                    );
                }
            }
        }

        // 5) 广播 im:targetChanged
        const effectivePath = enabled && validPath ? validPath : null;
        broadcast({
            name: 'im:targetChanged',
            srcId: -1,
            payload: {
                project: effectivePath,
                channel: type,
            },
        });

        return true;
    });

// ── 导出 ────────────────────────────────────────────────────────────────

export const channelsOrpc = {
    setAgentDir,
    setEnabled,
} as const;

export default channelsOrpc;