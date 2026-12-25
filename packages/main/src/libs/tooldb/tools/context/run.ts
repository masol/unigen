// packages/main/src/libs/tooldb/tools/context/run.ts
//
// 运行一个"临时子 agent"：由 LLM 直接提供系统提示词（instructions）、工具列表
// （tools）与可选配置；内部把这些参数拼成一份临时 PAC 文件写到
//   <projectBase>/meta/tmp_agents/<uuid>.md
// 随后走常规 PAC 编译 / 执行管线（PACFunctor + CapaRunInput），与既有行为
// 完全一致。编译完成 / 运行结束（含失败）后立即清理该临时文件。
//
// 【为什么不直接暴露 PAC 格式】
//   PAC Markdown（front matter + Handlebars 模板）是自定义格式，要求 LLM
//   掌握大量细节（front matter 字段、模板语法、路径语义）才能使用 run_agent，
//   这让该工具的实际可用性被严重压低。本版本把 LLM 已熟知的成熟概念
//   （system prompt / user message / tool id 列表 / max steps / temperature）
//   直接映射到 PAC 的对应字段，LLM 无需挂载任何 skill 就能使用。
//
// 【为什么落地为临时文件而不是内存编译】
//   PACFunctor 的编译 / 缓存 / 运行逻辑全部围绕"入口文件路径"设计；复用
//   现有编译管线（toolRef / settings / template 的完整语义、相对路径解析、
//   循环引用检测）比把文件系统不变量复制一份到内存更可靠。
//
// 【user_message 语义】
//   - 通过 CapaRunInput.input 传给目标 functor；由 resolveRunEnv →
//     parseCommandWithBody 解析为 CommandInfo，覆盖到作用域内 ctx.cmd。
//   - run-agent 固定传 isRoot: false（不写 message 表、不发 message.* 事件、
//     读快照内存历史），同时 allowBodyFallback: true（作用域 ctx.cmd.body =
//     user_message，可以进入 {{input}} 直通路径）。
//   - 纯文本 user_message → 作用域 ctx.cmd.body 即为该文本；/cmd 前缀时，
//     args 进入 inputs，body 进入 ctx.cmd.body。两条路径都可用。
//
// 【traceCtx / returnFullInfo 语义】
//   - tool.execute 的第二参数 opts（AI SDK ToolCallOptions）携带 toolCallId；
//   - 从 trace-context 注册表按 toolCallId 查得本次调用对应的父 tool trace 上下文；
//   - 塞进 CapaRunInput 后随 PACFunctor.run 一路传到 PacAgent.run，使被调起的
//     PAC agent 节点挂到父 tool 节点下，形成 "tool → agent" 的层级；
//   - 若 AI SDK 未把 opts 送入 execute（老版本 / builder.ts 未透传），
//     traceCtx 为 undefined，PACFunctor.run 走原路径：PacAgent.run 会用
//     withoutTraceReport 屏蔽 trace.* IPC，客户端不再刷 node not found。
//   - return_full_trace=true 时，额外通过改写 report 拦截本次运行的全部 trace
//     事件，返回 transcript 格式的文本（不依赖持久化，persist=false 也能用）。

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
        .describe("可选，系统提示词（子 agent 的角色、职责与约束）。"),
    user_message: z
        .string()
        .describe("本次任务/输入（可为空字符串）。"),
    files: z
        .array(z.string())
        .optional()
        .describe("可选，附件路径列表。"),
    tools: z
        .array(z.string())
        .optional()
        .describe("可选，可用工具 id 列表；省略时不加载任何工具。"),
    steps: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("可选，LLM 最大调用轮次（含工具循环）。"),
    temperature: z
        .number()
        .optional()
        .describe("可选，采样温度。"),
    return_full_trace: z
        .boolean()
        .optional()
        .describe(
            "设为 true 返回完整执行过程（transcript 格式）供审查；默认只返回最终文本。",
        ),
});

export type RunAgentInput = z.infer<typeof inputSchema>;

export interface RunAgentOutput {
    result: string;
}

/**
 * 从 instructions / user_message 的第一行派生一个短展示名，用于 trace 树中的
 * agent 节点 title 与日志可读性。信息不足时回退到 "run_agent"。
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
    if (!first) return "run_agent";
    if (first.length <= DISPLAY_NAME_MAX_CHARS) return first;
    return `${first.slice(0, DISPLAY_NAME_MAX_CHARS)}…`;
}

/**
 * 把 run_agent 的入参映射成一份临时 PAC 文件正文。
 *
 * 映射规则：
 *   instructions  → 系统提示词（正文），配合 `useTemplate: false` 直通 LLM，
 *                   不经过 Handlebars。
 *   tools         → `tools: [{type: builtin, id}]`，每条 id 走 loader 的统一解析
 *                   路径（builtin::xxx / llmName / name / mcp 简写等形式都支持）。
 *   steps         → `maxSteps`；省略时不写，走 PAC settings 的默认值。
 *   temperature   → `temperature`；省略时不写，走 provider 默认。
 *   其它          → 缺失即以 PAC 默认（persist / history / streaming 等）运行；
 *                   子 agent 场景下 persist 由 traceCtx 或 isRoot=false 决定。
 */
function buildTempPacContent(
    input: RunAgentInput,
    displayName: string,
): string {
    const fmLines: string[] = [];

    // 保证含 `:`、引号、非 ASCII 等字符时仍为合法 YAML。
    fmLines.push(`name: ${JSON.stringify(displayName)}`);

    // 显式表达"instructions 不经过 Handlebars"；避免未来默认值被改动后行为漂移。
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

    // body 两侧用空行分隔，避免 instructions 首字符是 "---" 与 front matter 边界
    // 混淆；末尾补换行保持文件格式规整。
    return `---\n${frontmatter}\n---\n\n${body}\n`;
}

export const runAgentTool: ToolDefinition<RunAgentInput, RunAgentOutput> = {
    name: "run_agent",
    description:
        "启动一个临时子 agent 运行并返回结果。" +
        "你无需准备任何文件，直接提供 instructions 与 user_message 即可。" +
        "本次调用参数仅影响本次运行，不影响外层会话。",
    inputSchema,
    execute: async (
        input,
        opts,
    ) => {
        const ctx = getRunnerContext();

        // 临时文件名用 UUID，避免并发冲突；同时作为 PACFunctor 的 type 和
        // 日志标识。type 只用于本进程内部显示，不影响 compiled.id 或 trace 树。
        const runUuid = randomUUID();
        const tmpFileName = `run-agent-${runUuid}.md`;
        const entrySegments: string[] = [MetaDirname, TEMP_AGENTS_DIR, tmpFileName];
        const displayName = deriveDisplayName(
            input.instructions,
            input.user_message,
        );

        const tmpAbsPath = ctx.prj.getPath(entrySegments);
        if (!tmpAbsPath) {
            throw new Error(
                `[run_agent] 无法解析临时文件路径: ${entrySegments.join("/")}`,
            );
        }

        const fileContent = buildTempPacContent(input, displayName);

        // 本次 tool 调用是否处于某个 message 的 trace 树中：
        // 若 AI SDK 已把 ToolCallOptions 透传到 execute，opts.toolCallId 命中
        // onToolExecutionStart 注册的 trace 上下文；否则为 undefined，
        // PACFunctor → PacAgent.run 回落为独立执行（屏蔽 trace.* IPC）。
        const traceCtx: TraceContext | undefined = lookupActiveToolTrace(
            opts?.toolCallId,
        );

        // isRoot:false —— 以 sub-agent 语义运行：不写会话历史、不发 message.* 事件。
        // allowBodyFallback:true —— 作用域 ctx.cmd 已经指向本轮 user_message，
        //   {{input}} 可直接读它，把 user_message（含纯文本）送达目标 agent。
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

            // PACFunctor 的编译 / 运行逻辑与既有路径完全一致——本次 run 的参数
            // 经由临时 PAC 文件完成编码，之后不再做任何特殊处理。
            const functor = new PACFunctor("run_agent", entrySegments);
            const result = await functor.run(ctx, runInput);
            return { result };
        } finally {
            // 无论编译失败、运行失败还是被中断，都清理临时文件，避免长期积灰。
            try {
                await fs.rm(tmpAbsPath, { force: true });
            } catch (e) {
                Logger.warn(
                    `[run_agent] 清理临时文件失败: ${tmpAbsPath}`,
                    e,
                );
            }
        }
    },
};