// packages/main/src/api/common/agent.ts
import { globalCmd, projectCmd } from '$libs/cmd/index.js';
import {
    exportCommandToZip,
    installCommandFromZip,
    uninstallCommand,
    updateCommand,
} from '$libs/cmd/install.js';
import { createArchive } from "$libs/loader/archive.js";
import { installKnowledgeBase as installKnowledgeBaseFromSource } from "$libs/loader/kb/install.js";
import {
    deleteKnowledgeBase as deleteKnowledgeBaseFromLoader,
    listKnowledgeBases as listKnowledgeBasesFromLoader,
    upsertKnowledgeBase as upsertKnowledgeBaseFromLoader,
} from "$libs/loader/kb/service.js";
import {
    exportMcpServerConfigToPath,
    getMcpExportDefaultBaseName,
    importMcpConfigFromPath,
} from '$libs/loader/mcp/config-io.js';
import { installSkill as installSkillFromSource } from "$libs/loader/skill/install.js";
import { uninstallSkill as uninstallSkillFromSource } from "$libs/loader/skill/uninstall.js";
import type { ProjectContainer } from '$libs/project/project.js';
import type { IProjectContext } from '$libs/project/type.js';
import {
    getGlobalSearchDB,
    openGlobalSearch,
    type SkillRow,
} from "$libs/searchsrv/index.js";
import { getBuiltinTools } from "$libs/tooldb/builtins.js";
import {
    builtinId,
    type ToolMeta,
} from "$libs/tooldb/index.js";
import {
    queryAllKnowledge,
    type ChunkOutput
} from "$libs/tooldb/tools/meta-tools/rag/index.js";
import { isMetaToolId } from "$libs/tooldb/tools/meta-tools/registry.js";
import { throwPrecondition } from "$libs/utils/err.js";
import { globalCmdsDir, globalSkillDir } from '$libs/utils/sys/dir.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import { WindowService } from '$libs/utils/window.js';
import {
    builtinToolsOutputSchema,
    toolSearchInputSchema,
    toolSearchOutputSchema,
    type BuiltinTool,
    type ToolSearchItem,
} from "$types/shared/api/agent.js";
import {
    cmdIdInputSchema,
    cmdPathOutputSchema,
    exportCmdInputSchema,
    getCmdsInputSchema,
    getCmdsOutputSchema,
    updateCmdInputSchema,
    type ChatCommand,
    type ChatCommandBase,
} from "$types/shared/api/cmds.js";
import {
    knowledgeBaseDeleteInputSchema,
    knowledgeBaseDeleteOutputSchema,
    knowledgeBaseInstallInputSchema,
    knowledgeBaseInstallOutputSchema,
    knowledgeBaseListOutputSchema,
    knowledgeBaseSearchInputSchema,
    knowledgeBaseSearchOutputSchema,
    knowledgeBaseUpsertInputSchema,
    knowledgeBaseUpsertOutputSchema,
    type KnowledgeBaseSearchItem,
} from "$types/shared/api/kb.js";
import {
    skillDeleteInputSchema,
    skillInstallInputSchema,
    skillInstallOutputSchema,
    skillSearchInputSchema,
    skillSearchOutputSchema,
    type SkillSearchItem,
} from "$types/shared/api/skill.js";
import { mcpServerConfigSchema } from '$types/shared/mcp.js';
import { os } from "@orpc/server";
import { dialog } from 'electron';
import Logger from "electron-log/main.js";
import { basename } from "node:path";
import { z } from "zod";
import type { RpcContext } from '../type.js';

const mcpCatalogItemSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
});

const mcpCatalogOutputSchema = z.object({
    items: z.array(mcpCatalogItemSchema),
});

function parseMetadata(raw: unknown): Record<string, unknown> {
    if (typeof raw === "string" && raw) {
        try {
            const parsed = JSON.parse(raw) as unknown;
            return parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : {};
        } catch {
            return {};
        }
    }

    return raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
}

function readRerankScore(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value)
        ? value
        : undefined;
}

function sanitizeExportFileName(name: string): string {
    const cleaned = name
        .replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
        .replace(/[. ]+$/g, "")
        .trim();

    return cleaned || "skill";
}

/**
 * ToolMeta -> API DTO。
 *
 * 只返回展示所需字段，避免把 schema、内部元数据等大字段跨进程传输。
 */
function toToolSearchItem(meta: ToolMeta): ToolSearchItem {
    const metadata: Record<string, unknown> = {
        source: meta.source,
    };

    if (meta.serverId) {
        metadata.serverId = meta.serverId;
    }

    const rerankScore = readRerankScore(meta.rerankScore);

    return {
        id: meta.id,
        name: meta.name,
        description: meta.description,
        metadata,
        ...(rerankScore !== undefined ? { rerankScore } : {}),
    };
}

/**
 * SkillRow -> API DTO。
 *
 * skill 正文不跨进程传输；只返回检索/展示所需字段。
 */
function toSkillSearchItem(row: SkillRow, userSkilldir: string): SkillSearchItem {
    const rerankScore = readRerankScore(row.rerankScore);

    return {
        id: row.id,
        name: row.name,
        description: row.description,
        path: row.path,
        userSkill: row.path.startsWith(userSkilldir),
        metadata: parseMetadata(row.metadata),
        ...(rerankScore !== undefined ? { rerankScore } : {}),
    };
}

/**
 * ChunkOutput -> API DTO。
 *
 * ChunkOutput 的 kbName 是可选的，用 catalog 兜底；
 * kbDescription 不在 ChunkOutput 中，从 catalog 映射补全。
 *
 * 注：当前 ChunkOutput 不携带 rerankScore，故该字段不会出现。
 * 如需在卡片上展示相关度分数，需先让 toChunkOutput 透传 score。
 */
function toKnowledgeBaseSearchItem(
    row: ChunkOutput,
    catalogById: Map<string, { name: string; description: string }>,
): KnowledgeBaseSearchItem {
    const entry = catalogById.get(row.kbId);
    Logger.debug("search metadata=", row.metadata)
    return {
        id: row.chunkId,
        kbId: row.kbId,
        kbName: row.kbName || entry?.name || row.kbId,
        kbDescription: entry?.description ?? "",
        text: row.text,
        title: row.title,
        source: row.source,
    };
}

/** ChatCommand 派生全类 -> 基类（跨进程 DTO）。 */
function toCommandBase(cmd: ChatCommand, userCmdDir: string): ChatCommandBase {
    return {
        id: cmd.id,
        label: cmd.label,
        icon: cmd.icon,
        desc: cmd.desc,
        userCmd: cmd.path.startsWith(userCmdDir),
        dev: cmd.dev
    };
}

/**
 * 从 RpcContext 解析当前窗口对应的项目容器。
 *
 * ⚠️ 这里做出一个**最小假设**：`RpcContext` 暴露 `prj` 字段（指向
 * `ProjectContainer`）。如果实际实现是通过 `wid` + `ProjectManager`
 * 查找项目容器，请把本函数体改为对应逻辑；若 ctx 完全不含项目信息，
 * 更合理的做法是把 `scope: 'project'` 下沉到项目级 RPC 路由。
 */
function resolveProjectFromContext(context: unknown): ProjectContainer | null {
    if (!context || typeof context !== "object") return null;
    const prj = (context as { prj?: ProjectContainer }).prj;
    return prj ?? null;
}

const searchTools = os
    .input(toolSearchInputSchema)
    .output(toolSearchOutputSchema)
    .handler(async ({ input }) => {
        const db = await openGlobalSearch();
        if (!db.opened) {
            throwPrecondition("[Agent] 全局检索库未就绪，无法检索工具。");
        }

        // 多取 1 条判断是否还有下一页，避免额外 count 查询。
        const fetchLimit = input.limit + 1;

        const metas = await appLife.globalToolDB.searchTools(input.query, {
            limit: fetchLimit,
            offset: input.offset,
        });

        const hasMore = metas.length > input.limit;
        const items = metas
            .slice(0, input.limit)
            .map((meta) => toToolSearchItem(meta));

        Logger.debug(
            `[Agent] 工具检索完成: query=${JSON.stringify(
                input.query,
            )}, offset=${input.offset}, items=${items.length}, hasMore=${hasMore}`,
        );
        return {
            items,
            hasMore,
        };
    });

/**
 * 加载全部内建工具（供输入栏展示与选择）。
 *
 * 数据源合并两个来源，保证"框架声明的内建工具"与"运行期可达的内建工具"
 * 都出现在结果里：
 *   1. `getBuiltinTools()`：模块级声明源。`init()` 成功注册后与 registry
 *      一致，但在注册逻辑异常（如 init 部分失败、未来新增 def 漏注册）时
 *      仍能反映框架声明的内建工具，避免"注册漏洞 = 工具在 UI 上凭空消失"。
 *   2. `globalToolDB.listBuiltinTools()`：registry 快照。除声明源外，还包含
 *      运行期通过 `globalToolDB.register()` 动态注册的 builtin，覆盖声明源
 *      未声明的场景。
 *
 * 两者按 id 去重：registry 优先（描述可能被运行期覆盖过），声明源补缺。
 *
 * 两类结果都过滤掉 meta tools（search_tools / invoke_tool / skill / knowledge
 * 系列）——它们由框架直接挂载、面向 LLM 内部发现能力，不应出现在用户可选
 * 工具列表中。
 */
const loadBuildin = os
    .input(z.void())
    .output(builtinToolsOutputSchema)
    .handler(async () => {
        const seen = new Set<string>();
        const tools: BuiltinTool[] = [];

        // 1) registry 快照（运行时真源，优先）
        for (const meta of appLife.globalToolDB.listBuiltinTools()) {
            if (meta.source !== "builtin") continue;
            if (isMetaToolId(meta.id)) continue;
            if (seen.has(meta.id)) continue;
            seen.add(meta.id);
            tools.push({
                id: meta.id,
                name: meta.name,
                description: meta.description,
            });
        }

        // 2) 声明源补缺（覆盖 registry 缺失或注册逻辑异常的极端场景）
        for (const def of getBuiltinTools()) {
            const id = builtinId(def.name);
            if (seen.has(id)) continue;
            seen.add(id);
            tools.push({
                id,
                name: def.name,
                description: def.description,
            });
        }

        Logger.debug(
            `[Agent] 内建工具加载完成: ${tools.length} 个`,
        );

        return { tools };
    });

/**
 * 列出内建 MCP 目录。
 *
 * 仅暴露 UI 选择器需要的字段（id/name/description），不携带 transport、
 * 安装信息或凭证需求；这些属于主进程内部职责，渲染进程无需感知。
 */
const listMcpCatalog = os
    .input(z.void())
    .output(mcpCatalogOutputSchema)
    .handler(async () => {
        const items = (await appLife.mcpRoute.listCatalog()).map((entry) => ({
            id: entry.id,
            name: entry.name,
            description: entry.description,
        }));

        Logger.debug(`[Agent] MCP 目录加载完成: ${items.length} 个`);

        return { items };
    });

const searchSkills = os
    .input(skillSearchInputSchema)
    .output(skillSearchOutputSchema)
    .handler(async ({ input }) => {
        const db = await openGlobalSearch();
        if (!db.opened) {
            throwPrecondition("[Agent] 全局检索库未就绪，无法检索 Skill。");
        }

        // 多取 1 条判断是否还有下一页，避免额外 count 查询。
        const fetchLimit = input.limit + 1;

        const rows = await db.skill.searchSkills(input.query, {
            limit: fetchLimit,
            offset: input.offset,
        });

        const userSkilldir = globalSkillDir();
        const hasMore = rows.length > input.limit;
        const items = rows
            .slice(0, input.limit)
            .map((row) => toSkillSearchItem(row, userSkilldir));

        Logger.debug(
            `[Agent] Skill 检索完成: query=${JSON.stringify(
                input.query,
            )}, offset=${input.offset}, items=${items.length}, hasMore=${hasMore}`,
        );

        return {
            items,
            hasMore,
        };
    });



const reloadSkill = os
    .input(z.string())
    .output(z.boolean())
    .handler(async ({ input }) => {
        const db = getGlobalSearchDB()
        if (!db.opened) {
            throwPrecondition("[Agent] 全局检索库未就绪，无法检索 Skill。");
        }

        await db.forceReloadSkill(input);
        return true;
    });


const reloadAllSkills = os
    .input(z.void())
    .output(z.boolean())
    .handler(async () => {
        const db = getGlobalSearchDB()
        if (!db.opened) {
            throwPrecondition("[Agent] 全局检索库未就绪，无法检索 Skill。");
        }

        await db.forceSyncAllSkills();
        return true;
    });


const searchKnowledgeBases = os
    .input(knowledgeBaseSearchInputSchema)
    .output(knowledgeBaseSearchOutputSchema)
    .handler(async ({ input }) => {
        const db = await openGlobalSearch();
        if (!db.opened) {
            throwPrecondition(
                "[Agent] 全局检索库未就绪，无法检索知识库片段。",
            );
        }

        const query = input.query.trim();
        if (!query) {
            return {
                items: [],
                hasMore: false,
            };
        }

        // 用 catalog 给 ChunkOutput 补齐 kbName / kbDescription：
        // ChunkOutput 的 kbName 可选，kbDescription 完全缺失。
        const catalog = await db.kb.listCatalogEntries();
        const catalogById = new Map(
            catalog.map(
                (entry) =>
                    [
                        entry.id,
                        { name: entry.name, description: entry.description },
                    ] as const,
            ),
        );

        // 多取 1 条判断 hasMore；offset 透传给 queryAllKnowledge，
        // 由其内部按 (offset + limit) 扩大每库候选并跨库统一 rerank。
        const rows = await queryAllKnowledge(
            query,
            input.limit + 1,
            input.offset,
        );

        const hasMore = rows.length > input.limit;
        const items = rows
            .slice(0, input.limit)
            .map((row) => toKnowledgeBaseSearchItem(row, catalogById));

        Logger.debug(
            `[Agent] 知识库片段检索完成: query=${JSON.stringify(
                query,
            )}, offset=${input.offset}, items=${items.length}, hasMore=${hasMore}`,
        );

        return {
            items,
            hasMore,
        };
    });

const listKnowledgeBases = os
    .input(z.void())
    .output(knowledgeBaseListOutputSchema)
    .handler(async () => {
        return listKnowledgeBasesFromLoader();
    });

const upsertKnowledgeBase = os
    .input(knowledgeBaseUpsertInputSchema)
    .output(knowledgeBaseUpsertOutputSchema)
    .handler(async ({ input }) => {
        return upsertKnowledgeBaseFromLoader(input);
    });

const deleteKnowledgeBase = os
    .input(knowledgeBaseDeleteInputSchema)
    .output(knowledgeBaseDeleteOutputSchema)
    .handler(async ({ input }) => {
        await deleteKnowledgeBaseFromLoader(input.id);
        return { success: true as const };
    });

/**
 * 安装技能。
 *
 * 主进程负责弹出 zip 选择框并完成解压安装，安装完成后直接返回；
 * 不查询检索库，列表刷新由渲染进程在安装成功后自行发起。
 */
const installSkill = os
    .input(skillInstallInputSchema)
    .output(skillInstallOutputSchema)
    .handler(async ({ context }) => {
        const { canceled, filePaths } =
            await WindowService.instance.withModalWindow(
                context as RpcContext,
                (parent) =>
                    dialog.showOpenDialog(parent, {
                        title: "安装技能",
                        properties: ["openFile", "dontAddToRecent"],
                        filters: [
                            {
                                name: "技能压缩包",
                                extensions: ["zip"],
                            },
                        ],
                    }),
            );

        if (canceled || filePaths.length === 0) {
            return { canceled: true as const };
        }

        const result = await installSkillFromSource(filePaths[0]);

        // loader 在目标技能已存在等场景下会返回 null；这里必须显式拦截，
        // 避免后续读取 result.source 抛 TypeError，并把可读错误返回给客户端。
        if (!result) {
            throwPrecondition("技能已存在，无需重复安装。");
        }

        Logger.debug(
            `[Agent] Skill 安装完成: source=${JSON.stringify(
                result.source,
            )}, targetDir=${JSON.stringify(result.targetDir)}`,
        );

        return {
            canceled: false as const,
            source: result.source,
            targetDir: result.targetDir,
        };
    });

const deleteSkill = os
    .input(skillDeleteInputSchema)
    .output(z.boolean())
    .handler(async ({ input }) => {
        await uninstallSkillFromSource(input.id);
        return true;
    });

const skillExportInputSchema = z.object({
    id: z.string().min(1),
});

const skillExportOutputSchema = z.union([
    z.object({
        canceled: z.literal(true),
    }),
    z.object({
        canceled: z.literal(false),
        filePath: z.string(),
    }),
]);

/**
 * 导出单个技能。
 *
 * 主进程按技能目录原结构打包为 zip，并保存到用户选择路径。
 * zip 内部保留技能目录内的相对结构，不把技能目录再额外包一层。
 */
const exportSkill = os
    .input(skillExportInputSchema)
    .output(skillExportOutputSchema)
    .handler(async ({ input, context }) => {
        const id = input.id.trim();
        if (!id) {
            throwPrecondition("Skill id 不能为空");
        }

        const db = await openGlobalSearch();
        if (!db.opened) {
            throwPrecondition("全局检索库未就绪，无法导出 Skill");
        }

        const row = await db.skill.getById(id);
        if (!row) {
            throwPrecondition(`Skill 不存在: ${id}`);
        }

        if (!row.path) {
            throwPrecondition(`Skill 缺少目录路径，无法导出: ${id}`);
        }

        const defaultBaseName = sanitizeExportFileName(
            basename(row.path) || row.name || "skill",
        );

        const { canceled, filePath } =
            await WindowService.instance.withModalWindow(
                context as RpcContext,
                (parent) =>
                    dialog.showSaveDialog(parent, {
                        title: "导出技能",
                        defaultPath: `${defaultBaseName}.zip`,
                        filters: [
                            {
                                name: "ZIP",
                                extensions: ["zip"],
                            },
                        ],
                        properties: ["showOverwriteConfirmation"],
                    }),
            );

        if (canceled || !filePath) {
            return { canceled: true as const };
        }

        const targetPath = filePath.toLowerCase().endsWith(".zip")
            ? filePath
            : `${filePath}.zip`;

        await createArchive({
            outputPath: targetPath,
            sourcePath: row.path,
        });

        Logger.debug(
            `[Agent] Skill 导出完成: id=${JSON.stringify(id)}, ` +
            `source=${JSON.stringify(row.path)}, target=${JSON.stringify(targetPath)}`,
        );

        return {
            canceled: false as const,
            filePath: targetPath,
        };
    });

const installKnowledgeBase = os
    .input(knowledgeBaseInstallInputSchema)
    .output(knowledgeBaseInstallOutputSchema)
    .handler(async ({ input }) => {
        return installKnowledgeBaseFromSource(input);
    });

const mcpImportResultSchema = z.union([
    z.object({
        canceled: z.literal(true),
    }),
    z.object({
        canceled: z.literal(false),
        servers: z.array(mcpServerConfigSchema),
        sourcePath: z.string(),
    }),
]);

const mcpExportResultSchema = z.object({
    success: z.boolean(),
    canceled: z.boolean().optional(),
    filePath: z.string().optional(),
});

/**
 * 导入 MCP 配置。
 *
 * API 层只负责弹出文件选择框并调用 loader；
 * JSON / ZIP 解析、ZIP 资源落盘、目录安全校验均在
 * $libs/loader/mcp/config-io.ts 中完成。
 */
const importMcpConfig = os
    .input(z.void())
    .output(mcpImportResultSchema)
    .handler(async ({ context }) => {
        const { canceled, filePaths } =
            await WindowService.instance.withModalWindow(
                context as RpcContext,
                (parent) =>
                    dialog.showOpenDialog(parent, {
                        title: '导入 MCP 配置',
                        properties: ['openFile', 'dontAddToRecent'],
                        filters: [
                            {
                                name: 'MCP 配置',
                                extensions: ['json', 'zip'],
                            },
                            {
                                name: 'JSON',
                                extensions: ['json'],
                            },
                            {
                                name: 'ZIP',
                                extensions: ['zip'],
                            },
                        ],
                    }),
            );

        if (canceled || filePaths.length === 0) {
            return { canceled: true as const };
        }

        const result = await importMcpConfigFromPath(filePaths[0]);

        return {
            canceled: false as const,
            ...result,
        };
    });

/**
 * 导出单个 MCP 配置为 JSON。
 *
 * API 层只负责弹出保存框并调用 loader；
 * 文件名兜底、.json 后缀补齐、JSON 序列化均在 loader 中完成。
 */
const exportMcpServerConfig = os
    .input(
        z.object({
            server: mcpServerConfigSchema,
        }),
    )
    .output(mcpExportResultSchema)
    .handler(async ({ input, context }) => {
        const { server } = input;

        const { canceled, filePath } =
            await WindowService.instance.withModalWindow(
                context as RpcContext,
                (parent) =>
                    dialog.showSaveDialog(parent, {
                        title: '导出 MCP 配置',
                        defaultPath: `${getMcpExportDefaultBaseName(server)}.json`,
                        filters: [
                            {
                                name: 'JSON',
                                extensions: ['json'],
                            },
                        ],
                        properties: ['showOverwriteConfirmation'],
                    }),
            );

        if (canceled || !filePath) {
            return { success: false, canceled: true };
        }

        const targetPath = await exportMcpServerConfigToPath(
            server,
            filePath,
        );

        return {
            success: true,
            canceled: false,
            filePath: targetPath,
        };
    });

/**
 * 获取命令清单。
 *
 * - `scope: 'global'`：系统/全局命令，来自 `<userData|resources>/data/cmds`；
 * - `scope: 'project'`：项目级命令，来自 `<project>/meta/cmds`；
 *   需要当前窗口已打开项目，否则返回空数组。
 *
 * 返回基类（不含 path / isGlobal）。
 */
const getCmds = os
    .input(getCmdsInputSchema)
    .output(getCmdsOutputSchema)
    .handler(async ({ input, context }) => {
        const userCmdDir: string = globalCmdsDir();
        const force = input.force === true;

        if (input.scope === 'global') {
            await globalCmd.init(force);
            const commands = await globalCmd.get().getCommands();
            const result = {
                items: commands.map((item) =>
                    toCommandBase(item, userCmdDir),
                ),
            };
            return result;
        }

        // scope === 'project'
        const prj = resolveProjectFromContext(context);
        if (!prj || !prj.path) {
            return { items: [] };
        }

        const pool = projectCmd(prj as unknown as IProjectContext);
        if (!pool) {
            return { items: [] };
        }

        const commands = await pool.getCommands(force);
        return {
            items: commands.map((item) =>
                toCommandBase(item, userCmdDir),
            ),
        };
    });

/**
 * 按命令 id 查询命令目录绝对路径。
 *
 * 查找顺序：项目命令 ≻ 全局命令。
 * 未命中时返回 `{ path: null }`，便于渲染进程区分“未找到”与 API 错误。
 */
const getCmdPath = os
    .input(cmdIdInputSchema)
    .output(cmdPathOutputSchema)
    .handler(async ({ input, context }) => {
        const id = input.id.trim();
        if (!id) {
            return { path: null };
        }

        const prj = resolveProjectFromContext(context);
        if (prj?.path) {
            const pool = projectCmd(prj as unknown as IProjectContext);
            const cmd = pool ? await pool.findById(id) : null;
            if (cmd) {
                return { path: cmd.path };
            }
        }

        await globalCmd.init();
        const cmd = await globalCmd.get().findById(id);
        return { path: cmd?.path ?? null };
    });

/**
 * 安装全局命令。
 *
 * 文件选择框由主进程负责；安装成功后强制重扫全局命令池。
 * 用户取消时返回 false。
 */
const installCmdFromZip = os
    .input(z.void())
    .output(z.boolean())
    .handler(async ({ context }) => {
        const { canceled, filePaths } =
            await WindowService.instance.withModalWindow(
                context as RpcContext,
                (parent) =>
                    dialog.showOpenDialog(parent, {
                        title: "安装命令",
                        properties: ["openFile", "dontAddToRecent"],
                        filters: [
                            {
                                name: "命令压缩包",
                                extensions: ["zip"],
                            },
                        ],
                    }),
            );

        if (canceled || filePaths.length === 0) {
            return false;
        }

        await installCommandFromZip(filePaths[0]);
        await globalCmd.init(true);
        return true;
    });

/**
 * 卸载全局命令。
 *
 * 成功后强制重扫全局命令池；命令不存在等情况由 safeApi 统一转为错误提示。
 */
const uninstallCmd = os
    .input(cmdIdInputSchema)
    .output(z.boolean())
    .handler(async ({ input }) => {
        await uninstallCommand(input.id);
        await globalCmd.init(true);
        return true;
    });

/**
 * 导出全局命令为 zip。
 *
 * 文件保存框由主进程负责；用户取消时返回 false。
 */
const exportCmd = os
    .input(exportCmdInputSchema)
    .output(z.boolean())
    .handler(async ({ input, context }) => {
        const id = input.id.trim();
        if (!id) {
            throwPrecondition("命令 id 不能为空");
        }

        const defaultBaseName = sanitizeExportFileName(
            input.name?.trim() || id,
        );

        const { canceled, filePath } =
            await WindowService.instance.withModalWindow(
                context as RpcContext,
                (parent) =>
                    dialog.showSaveDialog(parent, {
                        title: "导出命令",
                        defaultPath: `${defaultBaseName}.zip`,
                        filters: [
                            {
                                name: "ZIP",
                                extensions: ["zip"],
                            },
                        ],
                        properties: ["showOverwriteConfirmation"],
                    }),
            );

        if (canceled || !filePath) {
            return false;
        }

        const targetPath = filePath.toLowerCase().endsWith(".zip")
            ? filePath
            : `${filePath}.zip`;

        await exportCommandToZip(id, targetPath);
        return true;
    });

/**
 * 更新全局命令元信息。
 *
 * 仅允许编辑用户目录下的命令；内置命令只读。
 * 更新成功后强制重扫全局命令池，保证返回的 `getCmds` 是最新快照。
 *
 * 更新失败（前置检查不通过、文件写入失败等）会向上抛出，
 * `safeApi` 统一转 toast 提示，并返回 null 让调用方忽略成功逻辑。
 */
const updateCmd = os
    .input(updateCmdInputSchema)
    .output(z.boolean())
    .handler(async ({ input }) => {
        await updateCommand(input.id, input.patch);
        await globalCmd.init(true);
        return true;
    });

export default {
    searchTools,
    loadBuildin,
    listMcpCatalog,
    searchKnowledgeBases,
    listKnowledgeBases,
    upsertKnowledgeBase,
    deleteKnowledgeBase,
    installSkill,
    deleteSkill,
    exportSkill,
    searchSkills,
    reloadSkill,
    reloadAllSkills,
    installKnowledgeBase,
    importMcpConfig,
    exportMcpServerConfig,
    getCmds,
    getCmdPath,
    installCmdFromZip,
    uninstallCmd,
    exportCmd,
    updateCmd,
};