// packages/main/src/types/shared/api/cmds.ts
import { z } from "zod";

/**
 * ChatCommand 基类。
 *
 * - 内容的权威来源是每个命令目录下的 cmd.json；
 * - 同时也是跨进程返回给客户端的 DTO（不含 path / isGlobal 等内部字段）。
 */
export const chatCommandBaseSchema = z.object({
    /** 命令唯一标识；同名 id 时，后扫描的来源覆盖前者（约定：项目覆盖全局）。 */
    id: z.string().min(1),
    /** 插入到输入框的文本前缀，例如 "/translate"。 */
    label: z.string().min(1),
    icon: z.string().optional(), // 命令图标。
    userCmd: z.boolean().optional(), // 是否为用户安装的命令。
    /** 命令说明文本（允许为空，缺省为 ""）。 */
    desc: z.string().default(""),
    //是否为开发专用命令。
    dev: z.boolean().default(false).optional()
});

export type ChatCommandBase = z.infer<typeof chatCommandBaseSchema>;

/**
 * ChatCommand 派生全类。
 *
 * 仅在主进程内部持有，描述命令的物理位置与来源；不跨进程传输。
 * 独立于基类进行注册，避免客户端因为类型共用而误用内部字段。
 */
export const chatCommandSchema = chatCommandBaseSchema.extend({
    /** 命令目录绝对路径（包含 cmd.json 与 pac/index.md）。 */
    path: z.string(),
    /** true：全局命令；false：项目命令。 */
    isGlobal: z.boolean(),
});

export type ChatCommand = z.infer<typeof chatCommandSchema>;

/** 命令作用域：全局 / 项目。 */
export const cmdScopeSchema = z.enum(["global", "project"]);
export type CmdScope = z.infer<typeof cmdScopeSchema>;

/** getCmds 接口入参。 */
export const getCmdsInputSchema = z.object({
    scope: cmdScopeSchema,
    /**
     * 是否强制重新扫描磁盘。
     *
     * 缺省为 false；为 true 时主进程会重建对应 scope 的命令池并返回最新结果。
     */
    force: z.boolean().optional(),
});
export type GetCmdsInput = z.infer<typeof getCmdsInputSchema>;

/** getCmds 接口出参：仅基类字段。 */
export const getCmdsOutputSchema = z.object({
    items: z.array(chatCommandBaseSchema),
});
export type GetCmdsOutput = z.infer<typeof getCmdsOutputSchema>;

/** 按命令 id 操作时的通用入参。 */
export const cmdIdInputSchema = z.object({
    id: z.string().min(1),
});
export type CmdIdInput = z.infer<typeof cmdIdInputSchema>;

/** 查询命令目录路径的出参；未命中时 path 为 null。 */
export const cmdPathOutputSchema = z.object({
    path: z.string().nullable(),
});
export type CmdPathOutput = z.infer<typeof cmdPathOutputSchema>;

/** 导出命令入参。 */
export const exportCmdInputSchema = z.object({
    id: z.string().min(1),
    name: z.string().optional(),
});
export type ExportCmdInput = z.infer<typeof exportCmdInputSchema>;

/**
 * 更新命令入参。
 *
 * 用户仅可修改 `id / label / icon / desc` 四个字段：
 *   - `id`     ：命令唯一标识（同时决定命令目录名）；
 *   - `label`  ：插入到输入框的文本前缀（用户视角的“命令名”）；
 *   - `icon`   ：图标；
 *   - `desc`   ：简介。
 *
 * 其它字段（`userCmd` / `dev`）由系统维护，不在此 schema 中暴露，
 * 避免外部误改造成"用户在 UI 侧执行了越权操作"。
 */
export const updateCmdInputSchema = z.object({
    id: z.string().min(1),
    patch: chatCommandBaseSchema
        .pick({
            id: true,
            label: true,
            icon: true,
            desc: true,
        })
        .partial(),
});
export type UpdateCmdInput = z.infer<typeof updateCmdInputSchema>;