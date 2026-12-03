import {
    installProjectType,
    publishProjectTypeFromMeta,
    readProjectTypeMeta,
    uninstallProjectType,
    updateProjectTypeMeta,
} from '$libs/loader/project-type/index.js';
import { configService } from '$libs/store/index.js';
import { dataCenter } from '$libs/utils/sys/data.js';
import { nextIncrementalName } from '$libs/utils/sys/fs.js';
import { projectTypeSchema } from '$types/shared/template/prjtype.js';
import {
    installProjectTypeResultSchema,
    projectTypeMetaSchema,
    publishProjectTypeResultSchema,
    updateProjectTypeMetaInputSchema,
} from '$types/shared/template/project-type-meta.js';
import { os } from '@orpc/server';
import { z } from 'zod';
import type { RpcContext } from '../type.js';

const installInputSchema = z.object({
    zipPath: z.string().min(1, '请选择 zip 文件'),
});

const uninstallInputSchema = z.object({
    id: z.string().min(1, '项目类型 id 不能为空'),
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
    .output(z.boolean())
    .handler(async ({ input }) => {
        await uninstallProjectType(input.id);
        return true;
    });

// 获取系统当前安装的所有项目类型。
const list = os
    .input(z.boolean().optional())
    .output(z.array(projectTypeSchema))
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

// 将当前项目 meta 发布为全局项目类型。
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
    list,
    validTaskName,
    readProjectMeta,
    updateProjectMeta,
    publishProjectMeta,
};