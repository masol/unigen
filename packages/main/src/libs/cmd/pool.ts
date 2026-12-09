// packages/main/src/libs/cmd/pool.ts

import { CmdsDirName, MetaDirname } from '$libs/const.js';
// 纯类型引用：使用 `import type` 确保运行期被完全擦除，
// 从而不会在 libs/cmd 与 libs/project 之间建立任何运行时依赖边（规避循环引用）。
import type { IProjectContext } from '$libs/project/type.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import { dataCenter } from '$libs/utils/sys/data.js';
import { globalCmdsDir } from '$libs/utils/sys/dir.js';
import Logger from 'electron-log/main.js';
import { Cmd } from './loader.js';

/* ─────────────────────── 全局命令池单例 ─────────────────────── */

/**
 * 全局命令池单例。
 *
 * 采用 `globalThis[Symbol.for(...)] ??= new X()` 形态：
 *   - Symbol.for 使 key 在 realm 内唯一，规避 tree-shake 造成的多实例；
 *   - ??= 使热更新 / 多入口打包下仍是同一份实例；
 *   - 包裹在 `export const` 初始化中，即使打包器开启激进 tree-shake 也不会丢弃
 *     （const 的初始化是导出值的一部分，导入方一旦使用就必须执行）。
 *
 * 采用 lazy 单例，避免顶层 ESM 的初始化顺序问题。
 */
class GlobalCmdHolder {
    #cmd: Cmd | null = null;

    /** 初始化（幂等）：未初始化则构建；幂等调用 && force 时重新扫描磁盘。 */
    async init(force = false): Promise<void> {
        if (!this.#cmd) {
            this.#cmd = new Cmd({
                roots: [
                    // 顺序即优先级：resource 低，data 高
                    dataCenter.pathInRes(CmdsDirName),
                    globalCmdsDir(),
                ],
                isGlobal: true,
            });
        }
        await this.#cmd.getCommands(force);
        // Logger.debug("load cmds:", cmds)
    }

    /** 获取全局 Cmd 实例；未初始化时抛错。 */
    get(): Cmd {
        if (!this.#cmd) {
            throwUnprocessable('[Cmd] 全局命令子系统尚未初始化。');
        }
        return this.#cmd;
    }

    /** 是否已初始化。 */
    get ready(): boolean {
        return this.#cmd !== null;
    }
}

const GLOBAL_CMD_KEY = Symbol.for('unigen.singleton.globalCmd');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const globalCmd: GlobalCmdHolder = ((globalThis as any)[GLOBAL_CMD_KEY] ??= new GlobalCmdHolder());

/* ─────────────────────── 项目级命令池注册表 ─────────────────────── */

/**
 * 项目级命令池注册表：以项目根路径为 key。
 *
 * 为什么放在这里而不是 PrjRunner 内部字段？
 *   PrjRunner 位于 project/controllers，被 blueprint/runner/index 反向依赖；
 *   若命令执行器（executor.ts）去 import PrjRunner，就会形成
 *   blueprint/runner/cmd → libs/cmd/executor → project/controllers/runner
 *   → blueprint/runner/index → blueprint/runner/cmd 的静态循环。
 *   把"池"下沉到 libs/cmd 内部（仅依赖 IProjectContext 的**类型**），
 *   两侧都能拿到同一个 Cmd 实例（同一份扫描缓存），且不构成运行时依赖边。
 *
 * 必须是跨 bundle 单例：若本模块在两个 chunk 中各自求值一份，projectPools
 * 会出现两份 Map，导致 (a) 同一项目被重复扫描；(b) dropProjectCmd 只清掉
 * 其中一份，另一份仍返回陈旧 Cmd。
 */
const PROJECT_POOLS_KEY = Symbol.for('unigen.singleton.cmd.projectPools');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const projectPools: Map<string, Cmd> = ((globalThis as any)[PROJECT_POOLS_KEY] ??= new Map<string, Cmd>());

/** 项目命令池被丢弃时的回调。用于让下游（如编译产物缓存）同步失效。 */
export type ProjectCmdDropHook = (prjPath: string) => void;

/**
 * 丢弃钩子集合。与 projectPools 同理由，必须跨 bundle 单例：
 * 若每个 chunk 各持一个 Set，chunk A 的 dropProjectCmd 只会触发 A 的钩子，
 * 导致 chunk B（executor 的另一份）注册的缓存清理永远不会被调用。
 */
const DROP_HOOKS_KEY = Symbol.for('unigen.singleton.cmd.dropHooks');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dropHooks: Set<ProjectCmdDropHook> = ((globalThis as any)[DROP_HOOKS_KEY] ??= new Set<ProjectCmdDropHook>());

/**
 * 获取（并按需创建）指定项目的命令池。
 *
 * 项目未打开（path 为空）时返回 null，调用方需自行处理。
 */
export function projectCmd(prj: IProjectContext): Cmd | null {
    const path = prj.path;
    if (!path) return null;

    const cached = projectPools.get(path);
    if (cached) return cached;

    const cmd = new Cmd({
        roots: [prj.getPath([MetaDirname, CmdsDirName])],
        isGlobal: false,
    });
    projectPools.set(path, cmd);
    return cmd;
}

/**
 * 注册"项目命令池被丢弃"的钩子，返回注销函数。
 *
 * 依赖倒置：pool 不认识 executor，executor 在**函数内**（而非模块顶层）
 * 注册钩子，避免顶层副作用被 tree-shake 或跨 chunk 重复执行。
 */
export function onProjectCmdDrop(hook: ProjectCmdDropHook): () => void {
    dropHooks.add(hook);
    return () => {
        dropHooks.delete(hook);
    };
}

/**
 * 丢弃指定项目的命令池（清空其扫描缓存并从注册表移除）。
 *
 * 只丢弃内存状态，不触碰磁盘；下次 projectCmd() 会重建新实例。
 * 钩子异常不会中断主流程，但必须记录——否则下游（executor 的编译产物缓存）
 * 若清理失败，会导致跨项目复用陈旧 Agent。
 */
export function dropProjectCmd(prjPath: string | null | undefined): void {
    if (!prjPath) return;

    const cmd = projectPools.get(prjPath);
    if (cmd) {
        cmd.clear();
        projectPools.delete(prjPath);
    }

    for (const hook of dropHooks) {
        try {
            hook(prjPath);
        } catch (e) {
            Logger.error(`[Cmd] 项目命令池丢弃钩子执行失败: prjPath=${prjPath}`, e);
        }
    }
}