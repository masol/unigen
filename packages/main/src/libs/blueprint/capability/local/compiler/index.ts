import type { IProjectContext } from "$libs/project/type.js";
import { throwPrecondition } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { pathExists } from "fs-extra";
import type { CompileCache, CompiledPacAgent } from "../type.js";
import { compileFile } from "./agent.js";
import { buildPassthroughAgent } from "./passthrough.js";
import { createCompileCache, getPacFile } from "./paths.js";

/**
 * 递归编译 PAC Agent。
 *
 * 顶层调用通过 entry 显式定位入口文件；入口不存在时返回直通 agent(不抛错);
 * 子级编译文件必须存在。
 *
 * pacRoot 可选：
 * - 未提供：entry 相对项目根，沿用原有 prj.getPath 行为；
 * - 提供：entry / userTemplatePath / 子 agent 等 PAC 定义文件统一以 pacRoot 为根解析，
 *   用于全局命令、项目外 PAC 目录、Windows 跨磁盘等场景。
 *
 * pacRoot 只影响编译期如何定位 PAC 定义文件。
 *
 * 注意：若复用外部传入的 cache，pacRoot 应通过
 * createCompileCache(..., pacRoot) 固化到 cache 中；本函数只在创建新 cache 时
 * 使用 pacRoot 参数。
 *
 * CompileCache.rootEntry 记录入口文件分段路径,用于识别根 agent:
 * 根 agent 不允许声明 inputs/outputs(其输入是用户原始录入,输出是对用户的回复)。
 */
export async function compilePacAgent(
    prjType: string,
    entry: string[],
    cache?: CompileCache,
    prj?: IProjectContext,
    pacRoot?: string,
): Promise<CompiledPacAgent> {
    if (entry.length === 0) {
        throwPrecondition(`[PAC] 编译入口为空`);
    }

    let cc = cache;

    if (!cc) {
        if (!prj) {
            throwPrecondition(`[PAC] 顶层编译缺少 prj，无法定位入口`);
        }

        const entryAbs = getPacFile(prj, entry, pacRoot);
        if (!entryAbs || !(await pathExists(entryAbs))) {
            return buildPassthroughAgent(prjType, entry.slice(0, -1));
        }

        cc = createCompileCache(entry.slice(0, -1), entry, pacRoot);
    }

    if (!prj) {
        // 有 cache 但仍需 prj 才能完成缺失文件的编译;缓存命中由 compileFile 内部短路,
        // 未命中时必须提供 prj。
        throwPrecondition(`[PAC] 编译需要 prj（运行期上下文或编译期参数）`);
    }

    try {
        return await compileFile(cc, entry, prj);
    } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        Logger.warn(`[PAC] 编译入口失败，降级为直通 agent: ${detail}`);
        prj?.notify("toast", {
            type: "warning",
            msg: "Agent 编译失败，已降级为直通模式",
        });
        return buildPassthroughAgent(prjType, entry.slice(0, -1));
    }
}

export {
    buildAgentId,
    createCompileCache,
    getPacFile,
    resolveProjectPath
} from "./paths.js";
