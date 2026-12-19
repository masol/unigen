// packages/main/src/libs/tooldb/tools/meta-tools/compact.ts
//
// PAC Agent 专用的上下文压缩工具。
//
// ── 这个 tool 做什么 ────────────────────────────────────────────
//
//   AI 在长时间运行 / 长上下文累积后主动要求“压缩”：
//     - 替换 instruction（system prompt）；
//     - 替换 userMessage（把整个对话重置为一条新 user 消息）。
//
//   真正的应用发生在**下一个 step** 之前——由 AI SDK 的 `prepareStep` 钩子
//   完成。本 tool 本身不修改 LLM 上下文，只负责：
//     1. 校验入参；
//     2. 把压缩请求登记到本次 run 的 `PacToolContext.compact.pending`。
//
// ── 写入通道 ───────────────────────────────────────────────────
//
//   AI SDK 的 `ToolLoopAgent` 不允许 tool 直接改 messages / system；
//   唯一的合法入口是 `prepareStep` 返回值。因此需要“登记 → 消费”两步：
//     - tool.execute(input, options)：写入 `options.context.compact.pending`
//     - prepareStep：读取 pending 并返回给 AI SDK
//
//   `PacToolContext` 由 `ToolLoopAgent({ toolContext })` 注入，并通过
//   `tool.execute(input, options)` 的第二参数 `options.context` 暴露给
//   本次 run 里的每一个工具。该对象是 per-agent 的，父子 agent 天然隔离。
//
// ── 健壮性约定（重要）──────────────────────────────────────────
//
//   `options.context` 由宿主（executeAgent）通过 toolContext 注入。正常情况下
//   它一定存在，但工具这一侧仍应做防御：
//     - context 缺失 / compact slot 不可写时，返回 `applied:false` + 原因；
//     - 写入抛错时被 try/catch 捕获，**绝不**让异常冒泡到 AI SDK；
//     - 让模型看到真实失败结果，避免“表面成功、实际失效”的假信号。
//
//   同理：`compact_context` 若被放进全局 builtins、并由 `invoke_tool` 间接
//   调用，`options.context` 可能不是当前 executeAgent 的 PacToolContext。
//   本工具无法感知“登记是否会被 prepareStep 查到”，也不需要感知：只要
//   写入成功，就如实返回 applied:true；是否真正生效由 prepareStep 读取
//   pending 后判定。
//
// ── 命名 ─────────────────────────────────────────────────────
//
//   compact_context —— 直接点出意图。不用 update_context 是因为后者暗示
//   可以“更新任意字段”，容易让 AI 误以为可以改 tool 参数、改模型等。
//
// ── 关于文件位置 ─────────────────────────────────────────────
//
//   本 tool 由 PAC 的 executeAgent 在每次 run 内**动态注入**，不通过 tooldb
//   注册（更不进入全局工具集）。如果仍需把它放进 `builtins`（手工集成），
//   请确认：`executeAgent` 里的动态注入代码会覆盖 / 跳过用户显式声明，
//   不产生同名冲突（当前实现已处理：`if (tools[COMPACT]) warn else inject`）。
//   **推荐**：从 builtins 移除，只保留 executeAgent 的动态注入路径，避免
//   `invoke_tool` 走 registry 时拿到不属于当前 run 的 context。
//
// ── 导出形态 ─────────────────────────────────────────────────
//
//   对外以 `ToolDefinition<CompactInput, CompactOutput>` 全局常量导出（与
//   `SearchMcpToolDef` 等其他 meta-tool 保持一致），供 executeAgent 直接
//   注入与 registry 复用。由于不再依赖闭包注入（PacToolContext 走 execute
//   第二参数），无需再导出工厂函数；`createCompactContextTool` 已移除。

import type {
    PacToolContext,
    PendingCompactData,
} from "$types/blueprint/compact.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { compactContextToolName } from "./names.js";

// 兼容旧入口：类型唯一来源已迁移到 `$types/blueprint/compact.js`。
// 新代码应直接从共享类型层导入；此 re-export 仅用于避免破坏既有 import。
export type { PendingCompactData };

const compactInputSchema = z.object({
    instruction: z
        .string()
        .nullish()
        .describe(
            "通常不需要传。仅在确定替换系统提示词后，后续步骤仍能自洽时才提供。" +
            "系统提示词承载安全约束和任务规则，替换它可能衰减这些约束。" +
            "传空字符串表示清空；不传或传 null 则保持不变。",
        ),
    userMessage: z
        .string()
        .nullish()
        .describe(
            "首选的压缩方式。提供后会将本次 executeAgent 的 messages 重置为这一条" +
            "user 消息，全部对话历史被丢弃。新消息必须自包含——旧历史不会再被模型看到。" +
            "不传或传 null 则保持当前 messages 不变。",
        ),
});

const compactOutputSchema = z.object({
    ok: z
        .boolean()
        .describe("本次请求是否已在宿主侧登记；不代表必然会被应用。"),
    applied: z
        .boolean()
        .describe(
            "登记是否成功。false 表示宿主侧登记失败（见 reason），本次压缩**不会**生效。",
        ),
    reason: z
        .string()
        .optional()
        .describe("失败原因；applied=false 时给出。"),
    note: z
        .string()
        .optional()
        .describe("成功时的确认信息，供模型理解下一次 step 会发生什么。"),
});

type CompactInput = z.infer<typeof compactInputSchema>;
type CompactOutput = z.infer<typeof compactOutputSchema>;

const compactToolDescription = [
    "压缩当前上下文，释放上下文预算后继续任务。",
    "",
    "**首选做法**：只传 `userMessage`。这会丢弃全部对话历史，用一条自包含的新消息",
    "重置上下文。新消息必须包含后续步骤所需的全部信息——旧历史不会再被模型看到。",
    "",
    "**通常不要传 `instruction`**。系统提示词在压缩中应保持不动：生产级压缩系统",
    "一致保护 system prompt，替换它会显著衰减安全约束和任务规则。仅在你能确定",
    "新指令能让后续步骤完全自洽时才传此值。",
    "",
    "两个字段可以同时传；至少传一个，否则本次调用不生效。",
    "压缩在**下一个 step** 之前应用——本 step 内已发起的 tool calls 仍会完成，",
    "其结果仍会进入上下文。",
].join("\n");

/**
 * compaction 工具定义。
 *
 * 由 PAC 的 `executeAgent` 在每次 run 内部注入。**推荐不要**通过 tooldb
 * 全局注册：本工具只在 PAC 内部有效（语义依赖本次 run 的 PacToolContext），
 * 一旦进入全局 registry，`invoke_tool` 拿到的 context 可能不是当前 run 的，
 * 不会崩，但也不会真正生效（详见文件头说明）。
 *
 * 压缩请求写入 `execute(input, options)` 第二参数的
 * `options.context.compact.pending`。`prepareStep` 读取并清空该 slot。
 *
 * 健壮性约定：
 *   - `options.context` 缺失或不可写时，工具以 `applied:false` 返回；
 *   - 写入抛错时被 try/catch 捕获，**绝不**让异常冒泡到 AI SDK；
 *   - `inputSchema` 校验失败由 AI SDK 自行处理（本工具不重复校验）。
 */
export const compactContextToolDef: ToolDefinition<
    CompactInput,
    CompactOutput
> = {
    name: compactContextToolName,
    description: compactToolDescription,
    inputSchema: compactInputSchema,
    outputSchema: compactOutputSchema,
    execute: async (input, options) => {
        const raw = input as {
            instruction?: string | null;
            userMessage?: string | null;
        };

        // Logger.error("compact options=", options, options?.runtimeContext)

        // 与共享类型语义对齐：只有字符串（含空串）才表示替换；
        // undefined / null / 非字符串一律视为“不动”。
        const hasInstruction = typeof raw.instruction === "string";
        const hasUserMessage = typeof raw.userMessage === "string";

        if (!hasInstruction && !hasUserMessage) {
            return {
                ok: true,
                applied: false,
                reason:
                    "至少需要提供 instruction 或 userMessage 之一（且为非 null 字符串）；" +
                    "本次调用未生效。",
            };
        }

        const data: PendingCompactData = {};
        if (hasInstruction) data.instruction = raw.instruction;
        if (hasUserMessage) data.userMessage = raw.userMessage;

        // 登记：必须包 try/catch。
        // - context 由宿主注入，正常情况下只做一次属性赋值；
        // - 但若未来 context 变为 frozen / proxy / 带校验的 setter，
        //   写入可能抛错；一次失败的“可选”操作不应炸掉整次 run；
        // - 失败时显式返回 applied:false，让模型看到真实结果。
        try {
            // 第二参数携带 PacToolContext；从 options.context 读取。
            // 这里做类型收窄 + 兜底，避免不同封装层对 options 形状处理不一致。
            const context = (
                options as { context?: PacToolContext } | undefined
            )?.context;

            if (!context || typeof context !== "object") {
                return {
                    ok: false,
                    applied: false,
                    reason:
                        "宿主未提供 PacToolContext（execute 第二参数 " +
                        "options.context），无法登记压缩请求。",
                };
            }

            if (context.compact == null) {
                context.compact = {};
            } else if (typeof context.compact !== "object") {
                return {
                    ok: false,
                    applied: false,
                    reason:
                        "PacToolContext.compact 不是可写对象，无法登记压缩请求。",
                };
            }

            context.compact.pending = data;
        } catch (error) {
            const reason =
                error instanceof Error
                    ? `${error.name}: ${error.message}`
                    : String(error);
            return {
                ok: false,
                applied: false,
                reason: `宿主登记失败：${reason}`,
            };
        }

        return {
            ok: true,
            applied: true,
            note:
                "已登记压缩请求到 PacToolContext.compact.pending。" +
                "它会在下一个 step 之前由 prepareStep 消费并应用——届时你会以新的 " +
                "instruction 和/或 userMessage 继续。",
        };
    },
};