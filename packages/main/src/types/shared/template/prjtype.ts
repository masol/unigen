import { z } from 'zod';

export const projectTypeSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    icon: z.string(),
    author: z.string().optional(),
    version: z.string().optional()
});

export type ProjectType = z.infer<typeof projectTypeSchema>;


// 派生类型：在基础类型上新增两个必填字段 path、system-- 为客户端服务。
export const clientProjectTypeSchema = projectTypeSchema.extend({
    path: z.string(),
    system: z.boolean()
});

export type clientProjectType = z.infer<typeof clientProjectTypeSchema>;