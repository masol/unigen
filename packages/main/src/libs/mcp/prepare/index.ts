// packages/main/src/libs/mcp/prepare/index.ts
//
// 前置操作注册表 + 统一执行入口。
//
// ── 为什么用全局去重锁 ──────────────────────────────────────
//   与 sync.ts 同因：多实例打包下模块级 Map 可能分裂成两份，
//   用 `Symbol.for + globalThis` 保证同一 serverId 的 prepare
//   在任意打包形态下都只跑一次。
//
// ── 本次改动 ───────────────────────────────────────────────
//   1. `prepareMcpServer(serverId, opts?)` 新增可选 opts（prj / cwd），
//      供上层（ensureMcpServer）透传当前项目上下文。旧单参调用仍兼容。
//   2. `ctx.prj` 优先采用 opts.prj；否则沿用 acquireProjectWithNull()。
//   3. `ctx.cwd` 优先采用 opts.cwd；否则 resolveMcpProjectCwd()。
//      这样 weixin-login 可以被调用方显式指定工作目录。

import { acquireProjectWithNull } from "$libs/project/acquire.js";
import type { IProjectContext } from "$libs/project/type.js";
import Logger from "electron-log/main.js";
import { resolveMcpProjectCwd } from "../project-cwd.js";
import type { McpPrepareStrategy } from "./types.js";
import { weixinPrepareStrategy } from "./weixin.js";

const STRATEGIES: McpPrepareStrategy[] = [
    // 新增策略在此登记。顺序无关（match 互斥）。
    weixinPrepareStrategy,
];

const INFLIGHT_SYMBOL = Symbol.for("unigen.mcp.prepare.inflight");

function getInflight(): Map<string, Promise<void>> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    return (g[INFLIGHT_SYMBOL] ??= new Map<string, Promise<void>>()) as Map<
        string,
        Promise<void>
    >;
}

/** 查找命中的策略；无命中返回 undefined。 */
export function findPrepareStrategy(
    serverId: string,
): McpPrepareStrategy | undefined {
    return STRATEGIES.find((s) => s.match(serverId));
}

export interface PrepareMcpServerOptions {
    /** 当前项目上下文；用于弹窗确认。不传则回落到 acquireProjectWithNull()。 */
    prj?: IProjectContext;
    /** 执行前置操作所用的 cwd；不传则回落到 resolveMcpProjectCwd()。 */
    cwd?: string;
}

/**
 * 对某个 serverId 执行前置操作（若有命中策略）。
 *
 * - 无命中策略：直接返回（no-op）；
 * - 同一 serverId 并发调用：合并为一次（inflight 去重）；
 * - 失败：抛出，由调用方终止 ensure。
 */
export async function prepareMcpServer(
    serverId: string,
    opts: PrepareMcpServerOptions = {},
): Promise<void> {
    const strategy = findPrepareStrategy(serverId);
    if (!strategy) return;

    const inflight = getInflight();
    const existing = inflight.get(serverId);
    if (existing) {
        await existing;
        return;
    }

    const promise = (async () => {
        try {
            const cwd =
                opts.cwd ?? (await resolveMcpProjectCwd()).cwd;
            const prj = opts.prj ?? acquireProjectWithNull() ?? undefined;
            Logger.debug(
                `[MCP-Prepare] 执行前置策略 "${strategy.id}"（serverId=${serverId}）。`,
            );
            await strategy.prepare({
                serverId,
                runId: `${serverId}:${Date.now()}`,
                prj,
                cwd,
            });
        } finally {
            inflight.delete(serverId);
        }
    })();

    inflight.set(serverId, promise);
    await promise;
}