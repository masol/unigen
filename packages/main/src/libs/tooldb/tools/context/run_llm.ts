// packages/main/src/libs/tooldb/tools/context/run_llm.ts
//
// 运行一个“临时子 LLM”：由 LLM 直接提供系统提示词（instructions）、工具列表
// （tools）与可选配置；内部把这些参数拼成一份临时 PAC 文件写到
//   <projectBase>/meta/tmp_agents/<uuid>.md
// 随后走常规 PAC 编译 / 执行管线（PACFunctor + CapaRunInput）。
// 编译完成 / 运行结束（含失败）后立即清理该临时文件。
//
// 定位：一次性、单任务的临时 LLM 调用。需要多步工具编排、复杂规划或
// PAC 工作流时，应使用 run_pac_agent。
//
// user_message 语义：
// - 通过 CapaRunInput.input 传给目标 functor；由 resolveRunEnv →
//   parseCommandWithBody 解析为 CommandInfo，覆盖到作用域内 ctx.cmd。
// - 固定 isRoot:false（不写 message 表、不发 message.* 事件、读快照内存历史），
//   同时 allowBodyFallback:true（作用域 ctx.cmd.body = user_message，可进入
//   {{input}} 直通路径）。
// - 纯文本 user_message → 作用域 ctx.cmd.body 即为该文本；/cmd 前缀时，
//   args 进入 inputs，body 进入 ctx.cmd.body。
//
// traceCtx / returnFullInfo 语义：
// - tool.execute 第二参数 opts（AI SDK ToolCallOptions）携带 toolCallId；
// - 从 trace-context 注册表按 toolCallId 查得父 tool trace 上下文；
// - 塞进 CapaRunInput 后随 PACFunctor.run 传到 PacAgent.run，使被调起的
//   PAC agent 节点挂到父 tool 节点下，形成 "tool → agent" 层级；
// - 若 AI SDK 未把 opts 送入 execute，traceCtx 为 undefined，PacAgent.run
//   会屏蔽 trace.* IPC，避免孤立 messageId 的 node not found 噪音；
// - return_full_trace=true 时，通过改写 report 拦截本次运行全部 trace 事件，
//   返回 transcript 格式文本；不依赖持久化，persist=false 也可用。

import { PACFunctor } from "$libs/blueprint/capability/local/index.js";
import type { CapaRunInput } from "$libs/blueprint/capability/type.js";
import {
    lookupActiveToolTrace,
    type TraceContext,
} from "$libs/blueprint/trace-context.js";
import { MetaDirname } from "$libs/const.js";
import { getRunnerContext } from "$libs/project/controllers/tls.js";
import Logger from "electron-log/main.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const TEMP_AGENTS_DIR = "tmp_agents";
const DISPLAY_NAME_MAX_CHARS = 30;

const inputSchema = z.object({
    instructions: z
        .string()
        .optional()
        .describe("可选。系统提示词（角色、职责、约束）。"),
    user_message: z
        .string()
        .describe("本次任务/输入；可为空字符串。"),
    files: z
        .array(z.string())
        .optional()
        .describe("可选。附件路径列表。"),
    tools: z
        .array(z.string())
        .optional()
        .describe("可选。可用工具 id 列表；省略时不加载任何工具。"),
    steps: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("可选。LLM 最大调用轮次（含工具循环）。"),
    temperature: z
        .number()
        .optional()
        .describe("可选。采样温度。"),
    return_full_trace: z
        .boolean()
        .optional()
        .describe(
            "可选。true 返回完整 transcript（思考、工具调用等）供审查；默认 false 只返回最终文本。内容可能较长。",
        ),
});

export type RunAgentInput = z.infer<typeof inputSchema>;

export interface RunAgentOutput {
    result: string;
}

/**
 * 从 instructions / user_message 的第一行派生短展示名，用于 trace 树中的
 * agent 节点 title 与日志可读性。信息不足时回退到 "run_llm"。
 */
function deriveDisplayName(
    instructions: string | undefined,
    userMessage: string,
): string {
    const candidates = [instructions, userMessage]
        .map((s) => (typeof s === "string" ? s : ""))
        .map((s) =>
            (s.split(/\r?\n/, 1)[0] ?? "")
                .replace(/^\s*#+\s*/, "")
                .replace(/\s+/g, " ")
                .trim(),
        )
        .filter((s) => s.length > 0);

    const first = candidates[0];
    if (!first) return "run_llm";
    if (first.length <= DISPLAY_NAME_MAX_CHARS) return first;
    return `${first.slice(0, DISPLAY_NAME_MAX_CHARS)}…`;
}

/**
 * 把 run_llm 的入参映射成一份临时 PAC 文件正文。
 *
 * 映射规则：
 *   instructions  → 系统提示词（正文），配合 useTemplate:false 直通 LLM；
 *   tools         → tools: [{type: builtin, id}]；
 *   steps         → maxSteps；省略时不写，走 PAC settings 默认值；
 *   temperature   → temperature；省略时不写，走 provider 默认；
 *   其它          → 缺失即按 PAC 默认运行。
 */
function buildTempPacContent(
    input: RunAgentInput,
    displayName: string,
): string {
    const fmLines: string[] = [];

    // JSON 字符串是合法 YAML 双引号标量，可安全处理冒号、引号、非 ASCII。
    fmLines.push(`name: ${JSON.stringify(displayName)}`);

    // 显式表达 instructions 不经过 Handlebars，避免未来默认值漂移。
    fmLines.push("useTemplate: false");

    if (typeof input.steps === "number") {
        fmLines.push(`maxSteps: ${input.steps}`);
    }
    if (typeof input.temperature === "number") {
        fmLines.push(`temperature: ${input.temperature}`);
    }

    const tools = Array.from(
        new Set(
            (input.tools ?? [])
                .map((s) => (typeof s === "string" ? s.trim() : ""))
                .filter((s) => s.length > 0),
        ),
    );
    if (tools.length > 0) {
        fmLines.push("tools:");
        for (const t of tools) {
            fmLines.push("  - type: builtin");
            fmLines.push(`    id: ${JSON.stringify(t)}`);
        }
    }

    const frontmatter = fmLines.join("\n");
    const body = (input.instructions ?? "").trim();

    // body 两侧用空行分隔，避免 instructions 首字符是 "---" 与 front matter 边界混淆。
    return `---\n${frontmatter}\n---\n\n${body}\n`;
}

export const runLLMTool: ToolDefinition<RunAgentInput, RunAgentOutput> = {
    name: "run_llm",
    description:
        "临时启动一个 LLM 子 agent 执行单次任务并返回结果。无需准备文件，直接提供 instructions 与 user_message。" +
        "适用于单一任务或独立调用；需要多步工具编排、复杂规划或工作流时改用 run_pac_agent。" +
        "本次参数仅影响本次运行。",
    inputSchema,
    execute: async (
        input,
        opts,
    ) => {
        const ctx = getRunnerContext();

        // 临时文件名用 UUID，避免并发冲突；同时作为 PACFunctor 的 type 与日志标识。
        const runUuid = randomUUID();
        const tmpFileName = `run-llm-${runUuid}.md`;
        const entrySegments: string[] = [MetaDirname, TEMP_AGENTS_DIR, tmpFileName];
        const displayName = deriveDisplayName(
            input.instructions,
            input.user_message,
        );

        const tmpAbsPath = ctx.prj.getPath(entrySegments);
        if (!tmpAbsPath) {
            throw new Error(
                `[run_llm] 无法解析临时文件路径: ${entrySegments.join("/")}`,
            );
        }

        const fileContent = buildTempPacContent(input, displayName);

        // 本次 tool 调用是否处于某个 message 的 trace 树中：
        // opts.toolCallId 命中 onToolExecutionStart 注册的 trace 上下文；
        // 否则为 undefined，PACFunctor → PacAgent.run 回落为独立执行并屏蔽 trace.* IPC。
        const traceCtx: TraceContext | undefined = lookupActiveToolTrace(
            opts?.toolCallId,
        );

        // isRoot:false —— 以 sub-agent 语义运行：不写会话历史、不发 message.* 事件。
        // allowBodyFallback:true —— 作用域 ctx.cmd 已指向本轮 user_message，
        //   {{input}} 可直接读它。
        // files ?? [] —— 省略 files 即空附件，而非回退到外层 ctx.files。
        // traceCtx —— 存在时携带父 tool 节点上下文，使子 agent 挂到 tool 下。
        // returnFullInfo —— 是否返回 transcript 格式的全过程信息；默认 false。
        const runInput: CapaRunInput & { traceCtx?: TraceContext } = {
            input: input.user_message,
            files: input.files ?? [],
            isRoot: false,
            allowBodyFallback: true,
            traceCtx,
            returnFullInfo: input.return_full_trace === true,
        };

        try {
            // 目录可能尚不存在（首次使用 / 被用户删除）；mkdir -p 后再写。
            await fs.mkdir(path.dirname(tmpAbsPath), { recursive: true });
            await fs.writeFile(tmpAbsPath, fileContent, "utf-8");

            // 编译 / 运行逻辑与既有 PAC 路径一致。
            const functor = new PACFunctor("run_llm", entrySegments);
            const result = await functor.run(ctx, runInput);
            return { result };
        } finally {
            // 无论编译失败、运行失败还是被中断，都清理临时文件。
            try {
                await fs.rm(tmpAbsPath, { force: true });
            } catch (e) {
                Logger.warn(
                    `[run_llm] 清理临时文件失败: ${tmpAbsPath}`,
                    e,
                );
            }
        }
    },
};