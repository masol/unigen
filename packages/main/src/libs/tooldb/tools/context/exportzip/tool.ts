// packages/main/src/libs/tooldb/tools/context/exportzip/tool.ts
import { installProjectType } from '$libs/loader/project-type/index.js';
import { getRunnerContext } from '$libs/project/controllers/runner.js';
import Logger from 'electron-log/main.js';
import { promises as fs } from 'node:fs';
import type { ToolDefinition } from '../../../type.js';
import { requirePermission } from '../../permit-util.js';
import {
    installAgentInputSchema,
    type InstallAgentInput,
    type InstallAgentOutput,
} from './input.js';
import { buildAgentPackage } from './package.js';

export const installAgentTool: ToolDefinition<
    InstallAgentInput,
    InstallAgentOutput
> = {
    name: 'install_agent',
    description:
        '将项目中由 agent 生成的标准 agent 定义打包为项目模板 zip，并安装到当前系统。\n' +
        '默认源目录为项目根目录下的 `agent-system`；该目录内容会作为项目模板的 `pac/` 打入安装包。\n' +
        '仅打包项目模板本身（pac、type.json、entry.json）。\n' +
        '每次安装都会生成新的随机类型 id。',
    inputSchema: installAgentInputSchema,
    execute: async ({ source_dir }) => {
        const ctx = getRunnerContext();

        const allowed = await requirePermission(
            'config',
            `打包并安装 agent 项目模板（源目录: ${source_dir ?? 'agent-system'}）`,
        );
        if (!allowed) {
            throw new Error(
                '用户拒绝授予「配置权限」，已取消安装 agent 项目模板的安装。',
            );
        }

        const built = await buildAgentPackage(ctx.prj.path, source_dir);

        try {
            const result = await installProjectType(ctx.prj, built.zipPath);

            if (result.canceled) {
                return {
                    installed: false,
                    canceled: true,
                    id: built.packageId,
                    name: built.title,
                    sourceDir: built.sourceDir,
                };
            }

            Logger.info(
                `[install_agent] 已安装 agent 项目模板 ${built.packageId} (${built.title}) <- ${built.sourceDir}`,
            );

            return {
                installed: true,
                canceled: false,
                id: built.packageId,
                name: built.title,
                sourceDir: built.sourceDir,
            };
        } finally {
            await fs
                .rm(built.tmpRoot, { recursive: true, force: true })
                .catch(() => undefined);
        }
    },
};