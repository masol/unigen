import { z } from 'zod';
import { projectTypeSchema } from './prjtype.js';
import { projectActivityDataSchema } from './project.js';
import { projectRequirementSchema } from './requirement.js';

/**
 * 项目类型元信息。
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
 * 编辑项目类型元信息的输入。
 *
 * - `id` 保存到 `meta/type.txt`；
 * - `name` / `description` 同步到 `type.json.header.title` / `header.detail`；
 * - `icon` 同步到 `type.json.icon`；
 * - `requirements` 不参与 UI 编辑，原样保留；若显式传入则覆盖。
 */
export const updateProjectTypeMetaInputSchema = z.object({
    id: z.string().min(1, '项目类型 id 不能为空'),
    name: z.string().min(1, '项目类型名称不能为空'),
    description: z.string(),
    icon: z.string().min(1, '项目类型图标不能为空'),
    requirements: z.array(projectRequirementSchema).optional(),
});

export type UpdateProjectTypeMetaInput = z.infer<
    typeof updateProjectTypeMetaInputSchema
>;

/**
 * 项目类型安装 / 发布的结果。
 *
 * 用户取消时 `canceled: true` 且无 `type`；成功时 `canceled: false` 并返回操作后的类型。
 */
export const projectTypeMutationResultSchema = z.discriminatedUnion('canceled', [
    z.object({ canceled: z.literal(true) }),
    z.object({ canceled: z.literal(false), type: projectTypeSchema }),
]);

export type ProjectTypeMutationResult = z.infer<
    typeof projectTypeMutationResultSchema
>;

export const installProjectTypeResultSchema = projectTypeMutationResultSchema;
export const publishProjectTypeResultSchema = projectTypeMutationResultSchema;

export type InstallProjectTypeResult = ProjectTypeMutationResult;
export type PublishProjectTypeResult = ProjectTypeMutationResult;