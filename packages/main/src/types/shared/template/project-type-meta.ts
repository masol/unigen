// packages/main/src/types/shared/template/project-type-meta.ts
import { z } from 'zod';
import { clientProjectTypeSchema, projectTypeSchema } from './prjtype.js';
import { projectActivityDataSchema } from './project.js';
import { projectRequirementSchema } from './requirement.js';

/**
 * 项目模板元信息。
 *
 * - `entry`：由项目级 `meta/type.txt` + `meta/type.json` 动态合成的 ProjectType；
 * - `type`：项目级 `meta/type.json` 的完整内容。
 */
export const projectTypeMetaSchema = z.object({
    entry: projectTypeSchema,
    type: projectActivityDataSchema,
});

export type ProjectTypeMeta = z.infer<typeof projectTypeMetaSchema>;

/**
 * 编辑项目模板元信息的输入。
 *
 * - `id` 保存到 `meta/type.txt`；
 * - `name` / `description` 同步到 `type.json.header.title` / `header.detail`；
 * - `icon` 同步到 `type.json.icon`；
 * - `requirements` 不参与 UI 编辑，原样保留；若显式传入则覆盖。
 */
export const updateProjectTypeMetaInputSchema = z.object({
    id: z.string().min(1, '项目模板 id 不能为空'),
    name: z.string().min(1, '项目模板名称不能为空'),
    description: z.string(),
    icon: z.string().min(1, '项目模板图标不能为空'),
    requirements: z.array(projectRequirementSchema).optional(),
});

export type UpdateProjectTypeMetaInput = z.infer<
    typeof updateProjectTypeMetaInputSchema
>;

/**
 * 项目模板安装 / 发布的结果。
 *
 * 用户取消时 `canceled: true` 且无 `type`；成功时 `canceled: false` 并返回操作后的类型。
 *
 * `shadowedBuiltin` 为 true 表示本次写入的自定义版本覆盖了 resourcePath 下同 id
 * 的内置版本：内置版本暂时不可见，卸载该自定义版本后会恢复。调用方应以 warning
 * 方式提示用户，而不是普通成功提示。
 */
export const projectTypeMutationResultSchema = z.discriminatedUnion('canceled', [
    z.object({ canceled: z.literal(true) }),
    z.object({
        canceled: z.literal(false),
        type: clientProjectTypeSchema,
        shadowedBuiltin: z.boolean().optional(),
    }),
]);

export type ProjectTypeMutationResult = z.infer<
    typeof projectTypeMutationResultSchema
>;

export const installProjectTypeResultSchema = projectTypeMutationResultSchema;
export const publishProjectTypeResultSchema = projectTypeMutationResultSchema;

export type InstallProjectTypeResult = ProjectTypeMutationResult;
export type PublishProjectTypeResult = ProjectTypeMutationResult;

/**
 * 卸载项目模板的结果。
 *
 * 语义：返回**删除后重新可见**的项目模板。
 *
 * - 删除的是 kcPath 下的用户安装版本且 resourcePath 无同 id ⇒ 空数组；
 * - 删除的是 kcPath 下的用户安装版本且 resourcePath 有同 id ⇒ 返回内置版本，
 *   客户端应把“重新显示的”内置类型补回列表；
 * - 删除的是 resourcePath 内置版本 ⇒ 空数组。
 *
 * 返回非空数组表示内置版本重新可见；调用方应以 warning 方式提示
 * “自定义版本已卸载，内置版本已恢复”。
 */
export const uninstallProjectTypeResultSchema = z.array(clientProjectTypeSchema);

export type UninstallProjectTypeResult = z.infer<
    typeof uninstallProjectTypeResultSchema
>;

/**
 * 导出项目模板为 zip 的结果。
 *
 * - 用户在系统 **保存** 对话框中取消 ⇒ `{ success: false, canceled: true }`；
 * - 保存并压缩成功 ⇒ `{ success: true, canceled: false, filePath }`；
 * - 压缩失败（磁盘写入错误、目录缺失等）⇒ 抛异常，由调用方 toast 处理。
 */
export const exportProjectTypeResultSchema = z.object({
    success: z.boolean(),
    canceled: z.boolean(),
    filePath: z.string().optional(),
});

export type ExportProjectTypeResult = z.infer<
    typeof exportProjectTypeResultSchema
>;