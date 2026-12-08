import { z } from "zod";

/**
 * 索引活动阶段。
 *
 * - `scheduling`：任务已排队，尚未开始实际计算（状态栏黄色/调度中）。
 * - `rebuilding`：正在重建向量或写入数据（状态栏红色/动画）。
 * - `optimizing`：后台合并小文件、更新 FTS 索引（状态栏蓝色/磁盘转动）。
 *   客户端可按需忽略该阶段，避免写入频繁时状态栏反复闪烁。
 */
export const IndexActivityPhaseSchema = z
    .enum(["scheduling", "rebuilding", "optimizing"])
    .describe("索引活动阶段");

export type IndexActivityPhase = z.infer<typeof IndexActivityPhaseSchema>;

export const IndexActivitySchema = z
    .object({
        /** 阶段，客户端据此决定图标 / 颜色。 */
        phase: IndexActivityPhaseSchema.describe("阶段，客户端据此决定图标 / 颜色。"),

        /** 人类可读消息，如"正在重建 Skill 索引"。 */
        message: z
            .string()
            .min(1)
            .describe('人类可读消息，如"正在重建 Skill 索引"。'),

        /** 可选进度 0 ~ 100；undefined 表示不确定。 */
        progress: z
            .number()
            .int()
            .min(0)
            .max(100)
            .optional()
            .describe("可选进度 0 ~ 100；undefined 表示不确定。"),

        /** 可选细节，鼠标移入时展示，如"检索可能暂时变慢"。 */
        detail: z
            .string()
            .min(1)
            .optional()
            .describe('可选细节，鼠标移入时展示，如"检索可能暂时变慢"。'),
    })
    .describe("单个索引活动");

export type IndexActivity = z.infer<typeof IndexActivitySchema>;

export const IndexStatusSnapshotSchema = z
    .object({
        /** 当前正在进行的活动；空数组表示索引就绪。 */
        activities: z
            .array(IndexActivitySchema)
            .describe("当前正在进行的活动；空数组表示索引就绪。"),

        /** 快照时间（毫秒）。 */
        updatedAt: z
            .number()
            .int()
            .nonnegative()
            .describe("快照时间（毫秒）。"),
    })
    .describe("索引状态快照");

export type IndexStatusSnapshot = z.infer<typeof IndexStatusSnapshotSchema>;