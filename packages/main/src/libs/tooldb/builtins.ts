// packages/main/src/libs/tooldb/builtins.ts
import Logger from "electron-log/main.js";
import { builtinId } from "./naming.js";
import { createArchiveTool } from "./tools/archive/create_archive.js";
import { extractArchiveTool } from "./tools/archive/extract_archive.js";
import { installAgentTool } from "./tools/context/index.js";
import { selfContextTool } from "./tools/context/info.js";
import { reloadAgentTool } from "./tools/context/reload.js";
import { runAgentTool } from "./tools/context/run.js";
import { listCronerTool } from "./tools/croner/list.js";
import { queryMessageQueueTool } from "./tools/croner/query-message-queue.js";
import { rmCronerTool } from "./tools/croner/rm.js";
import { sendMessageTool } from "./tools/croner/send-message.js";
import { setCronerTool } from "./tools/croner/set.js";
import { applyPatchTool } from "./tools/fs/apply_patch.js";
import { copyTool } from "./tools/fs/copy.js";
import { diffTool } from "./tools/fs/diff.js";
import { editFileTool } from "./tools/fs/edit_file.js";
import { grepTool } from "./tools/fs/grep.js";
import { packCodebaseToolDef } from "./tools/fs/pack_codebase.js";
import { readDirTool } from "./tools/fs/read_dir.js";
import { fileMarkdownToolDef } from "./tools/fs/read_file.js";
import { readFileRangeTool } from "./tools/fs/read_file_range.js";
import { removeTool } from "./tools/fs/remove.js";
import { statTool } from "./tools/fs/stat.js";
import { writeFileTool } from "./tools/fs/write_file.js";
import { clarifyTool } from "./tools/interaction/clarify.js";
import { notifyTool } from "./tools/interaction/notify_user.js";
import { confirmTool } from "./tools/interaction/user_confirm.js";
import { renderImageTool } from "./tools/media/renderimage.js";
import { selfHistoryTool } from "./tools/memory/data.js";
import { kvStoreTool } from "./tools/memory/kv.js";
import { compactContextToolDef } from "./tools/meta-tools/compact.js";
import { createEnsureMcpToolDef } from "./tools/meta-tools/ensure-mcp.js";
import { createInvokeToolDef } from "./tools/meta-tools/invoke.js";
import {
    loadSkillToolDef,
    manageProjectKnowledgeBaseToolDef,
    queryAllKnowledgeToolDef,
    queryKnowledgeToolDef,
    searchKnowledgeBasesToolDef,
    searchSkillsToolDef
} from "./tools/meta-tools/rag/index.js";
import { SearchMcpToolDef } from "./tools/meta-tools/search-mcp.js";
import { createSearchToolDef } from "./tools/meta-tools/search.js";
import { downloadTool } from "./tools/net/download.js";
import { fetchTool } from "./tools/net/fetch.js";
import { webFetchTool } from "./tools/net/web_fetch.js";
import { webSearchTool } from "./tools/net/web_search.js";
import { execTool } from "./tools/proc/exec.js";
import { buildBuiltinProcTools } from "./tools/proc/index.js";
import { prologAssertTool } from "./tools/prolog/assert.js";
import { prologFetchTool } from "./tools/prolog/fetch.js";
import { prologQueryTool } from "./tools/prolog/query.js";
import { prologRetractTool } from "./tools/prolog/retract.js";
import { prologSearchTool } from "./tools/prolog/search.js";
import { gpuInfoTool } from "./tools/system/gpu.js";
import { systemLiveTool } from "./tools/system/live.js";
import { systemOverviewTool } from "./tools/system/overview.js";
import { systemStorageProcessesTool } from "./tools/system/storage-processes.js";
import { delayTool } from "./tools/time/delay.js";
import type { ToolDBFacade, ToolDefinition } from "./type.js";

/**
 * 框架 meta 工具（search_tools / invoke_tool / skills / knowledge 系列）。
 *
 * 由 globalToolDB 在 init 时兜底注册，不进入 searchsrv 的 tool 检索表。
 *
 * **必须以函数形式导出，不要在模块顶层构造常量数组**：
 * globaltooldb ↔ meta-tools/invoke|search 之间存在循环依赖，
 * 模块级常量数组会在 invoke.ts / search.ts 模块体执行前求值，
 * 导致其中某些 def 为 undefined。函数在运行时（init 异步任务内）调用，
 * 此时所有模块体均已完成，live binding 已就绪。
 */
export function getMetaTools(
    toolDB: ToolDBFacade,
): ToolDefinition<unknown, unknown>[] {
    return [
        createSearchToolDef(toolDB),
        createInvokeToolDef(toolDB),
        createEnsureMcpToolDef(toolDB),
        compactContextToolDef,
        SearchMcpToolDef,
        searchSkillsToolDef,
        loadSkillToolDef,
        manageProjectKnowledgeBaseToolDef,
        searchKnowledgeBasesToolDef,
        queryKnowledgeToolDef,
        queryAllKnowledgeToolDef,
        // 以下几个工具，暂不进入搜索。
        selfHistoryTool,
        // createCodeCapTool,
        // 上下文（新增）
        selfContextTool,
        runAgentTool,
        installAgentTool,
        reloadAgentTool,
    ] as ToolDefinition<unknown, unknown>[];
}

/**
 * 注册框架 meta 工具。
 *
 * 由 GlobalToolDB.init() 在串行队列内部调用，并传入 this（ToolDBFacade）。
 * 该函数保持同步：init 已持有串行队列，若这里再走异步 register() 会自锁。
 */
export function ensureMetaTools(toolDB: ToolDBFacade): void {
    for (const def of getMetaTools(toolDB)) {
        if (!def || typeof def.name !== "string" || def.name.length === 0) {
            Logger.error(
                "[ToolDB] meta 工具定义无效（缺少 name），已跳过。",
                { def },
            );
            continue;
        }
        try {
            const id = builtinId(def.name);
            if (!toolDB.hasTool(id)) {
                toolDB.registerMetaTool(def);
            }
        } catch (error) {
            // 单个 meta 工具失败不应阻断其余注册。
            Logger.error(
                `[ToolDB] meta 工具注册失败：${def.name}`,
                error,
            );
        }
    }
}

/**
 * 内置工具注册处。
 *
 * 返回 ToolDefinition 数组，会在 globalToolDB.init() 中逐个注入 Registry。
 * description 面向意图写清楚（“这个工具能做什么”），供检索自然语言命中；
 * 任何在此添加的工具无需改动其他代码。
 *
 * `toolDB` 可选：
 * - 传入时返回值包含 meta 工具，便于需要完整列表的调用方直接使用；
 * - 不传时只返回业务内置工具，meta 工具仍会由 GlobalToolDB.init()
 *   通过 ensureMetaTools(this) 幂等注册，因此现有
 *   `globalToolDB.init({ builtins: getBuiltinTools() })` 调用方式不受影响。
 */
export function getBuiltinTools(
    toolDB?: ToolDBFacade,
): ToolDefinition<unknown, unknown>[] {
    return [
        ...(toolDB ? getMetaTools(toolDB) : []),
        // 文件系统
        fileMarkdownToolDef,
        readDirTool,
        readFileRangeTool,
        writeFileTool,
        editFileTool,
        copyTool,
        removeTool,
        statTool,
        grepTool,
        diffTool,
        applyPatchTool,
        packCodebaseToolDef,
        // 归档
        createArchiveTool,
        extractArchiveTool,
        // 网络
        webFetchTool,
        webSearchTool,
        fetchTool,
        downloadTool,
        // 进程
        execTool,
        ...buildBuiltinProcTools(),
        // 媒体
        renderImageTool,
        // 交互
        clarifyTool,
        notifyTool,
        confirmTool,
        // 项目记忆 / 数据（新增）
        kvStoreTool,
        // 时间
        delayTool,
        // 系统
        systemLiveTool,
        systemOverviewTool,
        gpuInfoTool,
        systemStorageProcessesTool,
        // croner:
        rmCronerTool,
        listCronerTool,
        setCronerTool,
        sendMessageTool,
        queryMessageQueueTool,
        // prolog:
        prologAssertTool,
        prologFetchTool,
        prologQueryTool,
        prologRetractTool,
        prologSearchTool,
    ] as ToolDefinition<unknown, unknown>[];
}