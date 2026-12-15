// packages/main/src/api/common/mcp.ts
import {
    exportMcpServerConfigToPath,
    getMcpExportDefaultBaseName,
    importMcpConfigFromPath,
} from '$libs/loader/mcp/config-io.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import { WindowService } from '$libs/utils/window.js';
import {
    mcpProcessPoolStatsSchema,
    mcpServerConfigSchema,
    mcpServiceStatsSchema,
} from '$types/shared/mcp.js';
import { os } from '@orpc/server';
import { dialog } from 'electron';
import Logger from 'electron-log/main.js';
import { z } from 'zod';
import type { RpcContext } from '../type.js';

const mcpCatalogItemSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
});

const mcpCatalogOutputSchema = z.object({
    items: z.array(mcpCatalogItemSchema),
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

        Logger.debug(`[MCP] MCP 目录加载完成: ${items.length} 个`);

        return { items };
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
 * 获取连接维度统计。
 *
 * 用途：renderer 首次挂载 / 重新挂载时同步初始基线。
 * 广播 `mcp-service` 覆盖「增量变化」；本方法覆盖「全量基线」。
 */
const getServiceStats = os
    .input(z.void())
    .output(mcpServiceStatsSchema)
    .handler(async () => {
        return appLife.mcpRoute.getServiceStats();
    });

/**
 * 获取前置进程维度统计。
 *
 * 与 `getServiceStats` 互补：连接池只反映「谁在用」，本方法
 * 反映「本机实际跑了几个前置进程 / 每个进程的 PID 与引用计数」。
 */
const getProcessStats = os
    .input(z.void())
    .output(mcpProcessPoolStatsSchema)
    .handler(async () => {
        return appLife.mcpRoute.getProcessStats();
    });

export default {
    listMcpCatalog,
    importMcpConfig,
    exportMcpServerConfig,
    getServiceStats,
    getProcessStats,
};