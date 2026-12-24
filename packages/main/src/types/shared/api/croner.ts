// packages/main/src/types/shared/api/croner.ts
import { z } from 'zod';

/**
 * Croner 配置条目（客户端视角）。
 *
 * 设计要点：
 *   - **客户端不直接操作 cron 字符串**：所有读写走本文件的**结构化**类型；
 *   - cron 字符串只在服务端内部使用（`libs/croner/index.ts` 的
 *     `patternToCronString` / `cron_string` 透传）——落盘内容也保存结构化数据，
 *     因此不需要做 "cron 字符串 → 结构化" 的反向解析；
 *   - 提供三种调度形态：**周期 cron（结构化 pattern）**、
 *     **周期 cron（原始字符串）** 与 **单次触发**；
 *     原始字符串形态（`cron_string`）仅供服务端 LLM 工具路径使用；
 *   - 通过 `startAt` / `stopAt` 表达有效期（Unix epoch 毫秒时间戳，闭区间）；
 *   - `name` 是**可选**的纯展示字段：不参与任何调度/触发计算，
 *     仅用于 UI 展示与用户侧查找（服务端会原样保存/返回）；
 *   - `session` 是服务端托管字段：普通客户端不可指定、不可修改；
 *     服务端内部创建路径（`CronerCreateInput`）可设置初始值，仅用于 UI 展示；
 *     省略 / 空字符串时表示使用触发时目标项目的当前 active 会话；
 *     字面量 `"new"` 表示新建会话后执行；其他字符串表示指定的会话 ID。
 *
 * 持久化：JSON 文件 `userDataDir('croner.json')`，顶层 `CronerEntry[]`。
 *
 * 说明：本文件中的 schema **只做形状校验**；
 * croner 对表达式语法的二次校验（`Cron.validate`）由服务端在 `CronerManager`
 * 侧完成，避免 shared 类型被 croner 包污染（客户端不一定需要该依赖）。
 */

/**
 * 单一 cron 字段表示：通配符 `*`，或明确值列表（非空、非负整数数组）。
 *
 * 说明：
 *   - 值列表允许乱序 / 有重复，服务端会去重 + 升序后序列化；
 *   - 允许空数组在 schema 层通过，但服务端会拒绝（见 `fieldToCronExpr`）；
 *     这里用 `.min(1)` 提前拒绝空数组，减少无效请求。
 */
export const cronerCronFieldSchema = z.union([
    z.literal('*'),
    z.array(z.number().int().min(0)).min(1),
]);

export type CronerCronField = z.infer<typeof cronerCronFieldSchema>;

/**
 * 结构化 cron pattern。
 *
 * 字段语义与 croner 的 6/7 段式对齐：
 *   - `second`（0-59）：可省略；省略时按 `[0]` 处理（等价于 5 段式语义：分 0 秒）；
 *   - `minute`（0-59）、`hour`（0-23）：必填；
 *   - `dayOfMonth`（1-31）、`month`（1-12）、`dayOfWeek`（0-7，0/7 表示 Sunday）：必填；
 *   - `year`（1-9999）：可省略；省略表示任意年（输出 6 段式）。
 *
 * 只支持「值列表 + 通配符」的组合，不暴露 L/W/#/+ 等 croner 高级修饰符。
 * 需要复杂语义请扩展本类型，不要在客户端侧拼装 cron 字符串。
 */
export const cronerCronPatternSchema = z.object({
    second: cronerCronFieldSchema.optional(),
    minute: cronerCronFieldSchema,
    hour: cronerCronFieldSchema,
    dayOfMonth: cronerCronFieldSchema,
    month: cronerCronFieldSchema,
    dayOfWeek: cronerCronFieldSchema,
    year: cronerCronFieldSchema.optional(),
});

export type CronerCronPattern = z.infer<typeof cronerCronPatternSchema>;

/**
 * 调度方式：`cron`（结构化周期）、`cron_string`（原始字符串周期）
 * 或 `once`（单次触发）。
 *
 * - `cron`：按结构化 pattern 周期触发（客户端 UI 编辑与持久化主路径）；
 * - `cron_string`：按原始 cron 字符串周期触发（服务端 LLM 工具路径，
 *   不经过结构化 pattern 的编解码）；
 * - `once`：在指定毫秒时间戳（Unix epoch ms）单次触发，之后 croner 的 job
 *   会自动停止。
 */
export const cronerScheduleSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('cron'),
        pattern: cronerCronPatternSchema,
    }),
    z.object({
        kind: z.literal('cron_string'),
        cron: z
            .string()
            .min(1)
            .describe(
                'cron 表达式（6/7 段式：秒 分 时 日 月 周 [年]）；' +
                '直接透传 croner，不做结构化 pattern 解码。',
            ),
    }),
    z.object({
        kind: z.literal('once'),
        at: z.number().int().positive(),
    }),
]);

export type CronerSchedule = z.infer<typeof cronerScheduleSchema>;

/**
 * Croner 配置条目。
 */
export const cronerEntrySchema = z.object({
    id: z
        .uuid()
        .describe('条目唯一 ID（服务端生成 uuid；客户端不要自行构造）'),
    name: z
        .string()
        .optional()
        .describe(
            '可选名称（如 "每日早报"）；仅用于展示与用户侧查找，不参与调度计算',
        ),
    enabled: z
        .boolean()
        .describe(
            '是否启用；仅 enabled=true 且 agentDir 非空时才会真正调度',
        ),
    schedule: cronerScheduleSchema.describe(
        '调度定义（结构化；客户端不传 cron 字符串）',
    ),
    agentDir: z
        .string()
        .describe('目标项目目录（绝对路径）；为空时该条目不会触发'),
    message: z
        .string()
        .min(1)
        .describe('触发时投递给目标项目的消息内容'),
    session: z
        .string()
        .optional()
        .describe(
            '目标会话 ID（服务端托管字段，普通客户端不可指定、不可修改；' +
            '服务端内部创建路径可设置初始值）。' +
            '触发时与 `SendMessagePayload.session` 语义一致：' +
            '省略或为空字符串 → 使用触发时目标项目当前的 active 会话；' +
            '字面量 "new" → 新建会话后执行；' +
            '其他字符串 → 显式指定会话 ID。' +
            '该字段仅供 UI 展示用，普通客户端不要在 create / update 时传入。',
        ),
    startAt: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('有效期开始（Unix epoch ms）；不填表示立即生效'),
    stopAt: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('有效期结束（Unix epoch ms）；不填表示永不过期'),
});

export type CronerEntry = z.infer<typeof cronerEntrySchema>;

/**
 * 服务端内部创建条目时的入参：在客户端入参基础上额外允许 `session`。
 *
 * 仅用于需要显式指定目标会话的服务端调用方（如 LLM 工具 `set_croner`）。
 * 普通客户端仍使用 `CronerEntryInput`（不含 `session`），保持“session 由
 * 服务端托管”的对外契约。
 */
export const cronerCreateInputSchema = cronerEntrySchema.omit({ id: true });
export type CronerCreateInput = z.infer<typeof cronerCreateInputSchema>;

/**
 * 创建条目时的客户端入参：
 *   - 不含 `id`：由服务端生成 uuid；
 *   - **不含 `session`**：`session` 由服务端托管（默认 undefined = 使用当前
 *     active 会话），普通客户端不可指定。
 *
 * 注：通过 `omit` 派生，因此 `name`（可选）也自动出现在入参里 —— 客户端创建时
 * 即可指定展示名称。
 */
export const cronerEntryInputSchema = cronerEntrySchema.omit({
    id: true,
    session: true,
});
export type CronerEntryInput = z.infer<typeof cronerEntryInputSchema>;