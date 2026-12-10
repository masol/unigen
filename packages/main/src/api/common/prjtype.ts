// packages/main/src/api/common/prjtype.ts
import {
    exportProjectType,
    installProjectType,
    publishProjectTypeFromMeta,
    readProjectTypeMeta,
    uninstallProjectType,
    updateProjectTypeMeta,
} from '$libs/loader/project-type/index.js';
import { configService } from '$libs/store/index.js';
import { truncate } from '$libs/utils/str.js';
import { dataCenter } from '$libs/utils/sys/data.js';
import { nextIncrementalName } from '$libs/utils/sys/fs.js';
import { WindowService } from '$libs/utils/window.js';
import { clientProjectTypeSchema } from '$types/shared/template/prjtype.js';
import {
    exportProjectTypeResultSchema,
    installProjectTypeResultSchema,
    projectTypeMetaSchema,
    publishProjectTypeResultSchema,
    uninstallProjectTypeResultSchema,
    updateProjectTypeMetaInputSchema,
} from '$types/shared/template/project-type-meta.js';
import { os } from '@orpc/server';
import { app, dialog } from 'electron';
import { join } from 'node:path';
import { z } from 'zod';
import type { RpcContext } from '../type.js';

const installInputSchema = z.object({
    zipPath: z.string().min(1, '请选择 zip 文件'),
});

const uninstallInputSchema = z.object({
    id: z.string().min(1, '团队模板 id 不能为空'),
});

const exportZipInputSchema = z.object({
    id: z.string().min(1, '团队模板 id 不能为空'),
    name: z.string(), // 团队模板的可读名称。 
});

const install = os
    .input(installInputSchema)
    .output(installProjectTypeResultSchema)
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return await installProjectType(ctx.project, input.zipPath);
    });

const uninstall = os
    .input(uninstallInputSchema)
    .output(uninstallProjectTypeResultSchema)
    .handler(async ({ input }) => {
        return await uninstallProjectType(input.id);
    });

/**
 * 把本机已安装的团队模板 **导出**（写入）为用户指定的 zip。
 *
 * 保存路径由主进程 `showSaveDialog` 决定（Electron 中 `<input type="file">`
 * 无法实现 save dialog，`webUtils.getPathForFile` 也只能读、不能写）。默认位置
 * 为系统「下载」目录下的 `<id>.zip`，用户可以改目录、改文件名，系统对话框
 * 自带覆盖确认。用户在对话框中取消时返回 `canceled: true`，不触发压缩。
 */
const exportZip = os
    .input(exportZipInputSchema)
    .output(exportProjectTypeResultSchema)
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const defaultPath = join(app.getPath('downloads'), `${input.id}.zip`);

        const { canceled, filePath } = await WindowService.instance.withModalWindow(
            ctx,
            (parent) =>
                dialog.showSaveDialog(parent, {
                    title: `导出团队模板“${truncate(input.name, 9)}”`,
                    message: `导出团队模板:${input.name}`,
                    defaultPath,
                    filters: [{ name: 'Zip', extensions: ['zip'] }],
                    properties: [
                        'showOverwriteConfirmation',
                        'createDirectory',
                        'dontAddToRecent',
                    ],
                }),
        );

        if (canceled || !filePath) {
            return { success: false, canceled: true };
        }

        await exportProjectType(input.id, filePath);
        return { success: true, canceled: false, filePath };
    });

// 获取系统当前安装的所有团队模板。
const list = os
    .input(z.boolean().optional())
    .output(z.array(clientProjectTypeSchema))
    .handler(async ({ input }) => {
        return dataCenter.loadTplMetas(input);
    });

const validTaskName = os
    .input(z.void())
    .output(z.string())
    .handler(async () => {
        return await nextIncrementalName(
            configService().get('task_dir'),
            'untitled',
        );
    });

// 读取当前项目 meta 下的 entry.json / type.json。
const readProjectMeta = os
    .input(z.void())
    .output(projectTypeMetaSchema)
    .handler(async ({ context }) => {
        const ctx = context as RpcContext;
        return await readProjectTypeMeta(ctx.project);
    });

// 编辑当前项目 meta 下的 entry.json / type.json。
const updateProjectMeta = os
    .input(updateProjectTypeMetaInputSchema)
    .output(projectTypeMetaSchema)
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return await updateProjectTypeMeta(ctx.project, input);
    });

// 将当前项目 meta 发布为全局团队模板。
const publishProjectMeta = os
    .input(z.void())
    .output(publishProjectTypeResultSchema)
    .handler(async ({ context }) => {
        const ctx = context as RpcContext;
        return await publishProjectTypeFromMeta(ctx.project);
    });

export default {
    install,
    uninstall,
    exportZip,
    list,
    validTaskName,
    readProjectMeta,
    updateProjectMeta,
    publishProjectMeta,
};