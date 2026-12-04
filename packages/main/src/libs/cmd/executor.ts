// packages/main/src/libs/cmd/executor.ts

import { PACFunctor } from '$libs/blueprint/capability/local/index.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import type { IRunnerContext } from '$types/blueprint/context.js';
import type { ChatCommand } from '$types/shared/api/cmds.js';
import Logger from 'electron-log/main.js';
import { isAbsolute, relative } from 'node:path';
import { getErrorMessage } from 'radashi';
import { CMD_INDEX_SEGMENTS, type Cmd } from './loader.js';
import { globalCmd, onProjectCmdDrop, projectCmd } from './pool.js';

/**
 * 命令执行器。
 *
 * 职责：把命令目录（cmd.json + pac/index.md）当作一个"本地 PAC Agent"来运行。
 *   - type ：直接取命令 id（命令名）；
 *   - entry：遵循 PACFunctor 的入口约定，分两种情况（项目命令 / 全局命令），
 *            配合 pacRoot 使用（细节见 ensureCmdAgent 与 toProjectRelativeEntry）；
 *   - 缓存：按 `${prjPath}\u0000${cmd.path}` 缓存 PACFunctor，命中即免编译；
 *   - 失效：项目关闭（pool 钩子）/ 池重建 / 项目切换 时自动重建。
 *
 * 单独成文件的原因：这是 libs/cmd 中**唯一**引入 PACFunctor（进而引入整条
 * blueprint/capability 编译链）的地方，把它与"扫描/池化"隔离，可以最大程度
 * 缩小循环引用与启动期初始化的影响面。
 */

interface CachedCmdAgent {
    /**
     * PACFunctor 自带 idle/compiling/ready/failed 状态机：
     *   - ready：直接复用；
     *   - failed：每次 run 时内部会自动 compile 重试（读取最新文件）；
     *   - compiling：await 同一 inflight Promise。
     */
    functor: PACFunctor;
    /** 命令来源池的身份：池被重建（项目关闭后重开）说明目录内容可能已变，缓存失效。 */
    pool: Cmd;
}

/** NUL 分隔，避免 `${prjPath}\0${cmd.path}` 出现歧义前缀碰撞。 */
function cacheKey(cmdPath: string, prjPath: string): string {
    return `${prjPath}\u0000${cmdPath}`;
}

/**
 * 编译产物缓存。
 *
 * 必须是跨 bundle 单例：若本模块在某两个 chunk 中被各自求值一次，
 * 会出现两份 Map，导致 (a) 同一命令被重复编译；(b) dropProjectCmd 只通过
 * 某一份 hook 清掉其中一份，另一份仍持有陈旧 Agent。
 *
 * 使用 `export const` + `??=` 形态保证 tree-shake 安全。
 */
const AGENT_CACHE_KEY = Symbol.for('unigen.singleton.cmd.agentCache');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const agentCache: Map<string, CachedCmdAgent> = ((globalThis as any)[AGENT_CACHE_KEY] ??= new Map<string, CachedCmdAgent>());

/**
 * 清理编译产物缓存。
 *
 * @param prjPath 指定项目根时只清理绑定到该项目的条目；省略时清理全部。
 */
export function clearCmdAgentCache(prjPath?: string): void {
    if (!prjPath) {
        agentCache.clear();
        return;
    }
    const prefix = `${prjPath}\u0000`;
    for (const key of agentCache.keys()) {
        if (key.startsWith(prefix)) {
            agentCache.delete(key);
        }
    }
}

/**
 * 懒注册"项目命令池被丢弃 → 清理编译产物"的钩子。
 *
 * 为什么不在模块顶层注册：
 *   1. 顶层无绑定的副作用（`if (...) { ... }`）在打包器声明
 *      `"sideEffects": false` 时可被合法丢弃，导致 hook 静默消失；
 *   2. 跨 chunk 重复求值会重复注册 hook。
 * 放进函数体后：只要 runExternalCmd 被使用，一定执行到；配合 Symbol.for
 * 守卫，跨 chunk / 重复求值也只注册一次（agentCache 与 dropHooks 都是全局
 * 单例，多余注册也只是无谓调用，但守卫能让意图明确）。
 */
function ensureCacheHookRegistered(): void {
    const KEY = Symbol.for('unigen.singleton.cmd.agentCacheHookRegistered');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((globalThis as any)[KEY]) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any)[KEY] = true;
    onProjectCmdDrop((prjPath) => clearCmdAgentCache(prjPath));
}

/**
 * 把命令目录换算为相对**项目根**的分段路径（仅用于项目命令）。
 *
 * PACFunctor 的 entry 约定是"相对项目根的分段路径"，最终由 prj.getPath 拼接回
 * 绝对路径——它内部是 `path.join(prjPath, ...parts)`，会正确折叠 `..`。
 *
 * ⚠️ 该函数**不适用于全局命令**：全局命令位于 userData / resource 下，可能与
 * 项目跨盘符，此时 `relative()` 返回绝对路径，无法表达为项目内相对路径。
 * 全局命令应改用 pacRoot = cmd.path 的编译方式（见 ensureCmdAgent）。
 *
 * 仅在以下两种情况下返回 null（无法表达为项目相对路径）：
 *   1. 换算结果为空串：命令目录恰好是项目根（几乎不可能，但拒绝更安全）；
 *   2. 换算结果为绝对路径：Windows 跨盘符时 relative() 返回绝对路径。
 */
export function toProjectRelativeEntry(cmd: ChatCommand, prjPath: string): string[] | null {
    if (!prjPath) return null;

    const rel = relative(prjPath, cmd.path);
    if (!rel) return null;
    if (isAbsolute(rel)) return null;

    const parts = rel.split(/[\\/]+/).filter(Boolean);
    return parts.length > 0 ? parts : null;
}

/** 全局命令池；未初始化时尝试惰性初始化（init 幂等）。 */
async function globalPool(): Promise<Cmd | null> {
    if (!globalCmd.ready) {
        Logger.warn('[Cmd] 全局命令池尚未初始化，尝试惰性初始化。');
        try {
            await globalCmd.init();
        } catch (e) {
            Logger.error('[Cmd] 全局命令池初始化失败，本次跳过全局匹配。', e);
            return null;
        }
    }
    return globalCmd.ready ? globalCmd.get() : null;
}

/**
 * 确保命令对应的 PACFunctor 已编译就绪（懒创建 + 缓存 + 失效判定）。
 *
 * 编译策略按命令来源分工，核心是决定 (entry, pacRoot) 组合：
 *
 *   ┌────────────┬─────────────────────────────────────┬─────────────────────┐
 *   │ 命令来源    │ entry                                │ pacRoot             │
 *   ├────────────┼─────────────────────────────────────┼─────────────────────┤
 *   │ 项目命令    │ 相对**项目根**的分段路径（保持原行为） │ 不传（undefined）    │
 *   │ 全局命令    │ 固定为 CMD_INDEX_SEGMENTS            │ cmd.path（绝对路径） │
 *   └────────────┴─────────────────────────────────────┴─────────────────────┘
 *
 * 为什么全局命令必须传 pacRoot：
 *   - 全局命令位于 userData / resource 下，可能与项目跨盘符（Windows）；
 *   - 此时 `relative(prj.path, cmd.path)` 返回绝对路径，无法表达为项目内
 *     相对路径，路径折叠必然失败；
 *   - 用 pacRoot = cmd.path 走绝对定位，彻底绕开"项目相对路径"换算。
 *
 * 为什么项目命令绝不传 pacRoot：
 *   - 现有行为已稳定，entry 相对项目根，prj.getPath 直接消费；
 *   - 保持与项目 Agent（entry 相对项目根）路径语义的一致性；
 *   - 减少非必要的行为分支与回归面。
 *
 * 前置条件不满足（项目未打开 / 项目命令无法换算相对路径）时抛 throwUnprocessable——
 * 这类问题明确"影响执行"，且上层无法继续兜底（继续走下去只会产生更模糊的失败）。
 * 抛之前先写日志并调用 ctx.error，让用户在 UI 上也能看到原因。
 *
 * 编译失败（compiled 报错）**不抛**：functor 会被缓存，其内部每次 run 都会
 * 尝试重新 compile（读最新文件），并通过 PACFunctor.run 的失败分支
 * `ctx.error + return ""` 通知用户——这样修复文件后无需重启即可重试。
 * 若此处也 throwUnprocessable，functor.run 不会执行，PACFunctor 的 ctx.error
 * 分支将失效，用户就看不到具体错误；因此编译失败走"缓存 + 返回"路径。
 */
async function ensureCmdAgent(
    cmd: ChatCommand,
    ctx: IRunnerContext,
    pool: Cmd,
): Promise<PACFunctor> {
    const prjPath = ctx.prj.path;
    if (!prjPath) {
        const msg = `[Cmd] 无法执行命令 "${cmd.id}"：项目尚未打开。`;
        Logger.error(msg);
        ctx.error(msg);
        throwUnprocessable(msg);
    }

    const key = cacheKey(cmd.path, prjPath);
    const hit = agentCache.get(key);
    if (hit && hit.pool === pool) {
        return hit.functor;
    }

    let entry: string[];
    let pacRoot: string | undefined;

    if (cmd.isGlobal) {
        // 全局命令：pacRoot 取命令目录绝对路径，entry 相对 pacRoot。
        // 这样完全不依赖"项目相对路径"的换算，Windows 跨磁盘也能正常工作。
        // 使用 loader 导出的 CMD_INDEX_SEGMENTS，保证与"命令存在性检查"是
        // 同一份定义，不会因手写字符串导致两侧漂移。
        entry = [...CMD_INDEX_SEGMENTS];
        pacRoot = cmd.path;
    } else {
        // 项目命令：保持原行为——entry 相对项目根，不传 pacRoot。
        const rel = toProjectRelativeEntry(cmd, prjPath);
        if (!rel) {
            const msg =
                `[Cmd] 无法执行命令 "${cmd.id}"：命令目录无法换算为项目相对路径 ` +
                `(cmd.path=${cmd.path}, prj=${prjPath})。`;
            Logger.error(msg);
            ctx.error(msg);
            throwUnprocessable(msg);
        }
        entry = rel;
    }

    // 失效的旧条目直接丢弃，避免跨池 / 跨项目复用陈旧的编译产物
    agentCache.delete(key);

    // type 直接取命令名（id）；entry 语义见上方策略表。
    const functor = new PACFunctor(cmd.id, entry);
    agentCache.set(key, { functor, pool });

    try {
        await functor.compile(ctx.prj, pacRoot);
    } catch (e) {
        // PACFunctor.compile 内部已 try/catch，理论上不会抛；此处防御，
        // 并清掉缓存，让下次调用重新构造 functor（避免拿着坏状态不放）。
        agentCache.delete(key);
        const msg = `[Cmd] 命令 "${cmd.id}" 编译异常：${getErrorMessage(e)}`;
        Logger.error(msg, e);
        ctx.error(msg);
        throwUnprocessable(msg);
    }

    if (!functor.hasAgent) {
        // 编译失败：日志由 PACFunctor 内部（doCompile catch）已记录；
        // 这里再记一条归因日志，然后返回 functor，让 agent.run 走失败分支
        // 通过 ctx.error 通知用户。持有缓存以便下次自动重试。
        Logger.error(`[Cmd] 命令 "${cmd.id}" 编译失败（详见前置日志），本次执行将返回空结果。`);
    }

    return functor;
}

/** 在指定池里按名称查找；扫描阶段的异常统一转成 throwUnprocessable 并记日志。 */
async function findInPool(pool: Cmd, name: string, scope: 'project' | 'global'): Promise<ChatCommand | null> {
    try {
        return await pool.find(name);
    } catch (e) {
        const msg = `[Cmd] 扫描${scope === 'project' ? '项目级' : '全局'}命令池失败：${getErrorMessage(e)}`;
        Logger.error(msg, e);
        throwUnprocessable(msg);
    }
}

/**
 * 按名称在外部命令池中查找并执行命令。
 *
 * 顺序：项目级命令池 ≻ 全局命令池。
 *
 * @returns
 *   - `null`  ：两个池都未命中，调用方应继续回退（entry_xxx → 默认 Agent）；
 *   - `string`：命中并执行完成，值为该命令 Agent 的最终 message（可能为空串）。
 *
 * 说明：命中即执行——即便执行结果为空串也**不再回落**到默认对话。
 * "用户明确调用了一个命令"与"闲聊兜底"是两种语义，混在一起会造成误导。
 *
 * 前置失败（项目未打开 / 项目命令相对路径换算失败 / 池扫描失败 / 编译异常）
 * 直接抛 throwUnprocessable，由上层 CmdRunner.execute 的 catch 兜底返回 ""；
 * 日志与 ctx.error 都已覆盖。
 */
export async function runExternalCmd(name: string, ctx: IRunnerContext): Promise<string | null> {
    // 首次调用时注册缓存失效钩子——懒注册以规避 tree-shake 与 chunk 重复求值。
    ensureCacheHookRegistered();

    const key = name?.trim();
    if (!key) return null;

    const sources: Array<{ scope: 'project' | 'global'; pool: Cmd | null }> = [
        { scope: 'project', pool: projectCmd(ctx.prj) },
        { scope: 'global', pool: await globalPool() },
    ];

    for (const { scope, pool } of sources) {
        if (!pool) continue;

        const cmd = await findInPool(pool, key, scope);
        if (!cmd) continue;

        Logger.debug(
            `[Cmd] 命中${scope === 'project' ? '项目级' : '全局'}命令: ${cmd.id}（输入 "${key}"，path=${cmd.path}）`,
        );

        const agent = await ensureCmdAgent(cmd, ctx, pool);
        return await agent.run(ctx, {
            isRoot: true,
            allowBodyFallback: true,
        });
    }

    return null;
}

/**
 * 仅查找、不执行（供 UI 补全 / 校验等场景使用）。
 * 未命中返回 null。
 */
export async function findExternalCmd(name: string, ctx: IRunnerContext): Promise<ChatCommand | null> {
    const project = projectCmd(ctx.prj);
    if (project) {
        const hit = await findInPool(project, name, 'project');
        if (hit) return hit;
    }
    const global = await globalPool();
    if (global) {
        const hit = await findInPool(global, name, 'global');
        if (hit) return hit;
    }
    return null;
}