// packages/main/src/libs/blueprint/capability/local/agent/execution.interject.ts
//
// 插话（interject）在 agent 执行期的应用逻辑。
//
// 数据流：
//   1. 用户提交 → 主进程 `PrjRunner.interject(payload)`：
//        ctx.setVar(INTERJECT_CTX_VAR_KEY, payload)
//        ---- 以「追加到数组」的方式写入 ctx，队列形态但不依赖 PacRunState ----
//   2. 每个 agent 的 `prepareStep`（每个 step 边界）：
//        · 读 ctx.getVar → 认领 `traceId === 本 agent 的 traceNodeId` 的条目
//        · 把未认领的写回 ctx（兄弟/父子 agent 后续还有机会）
//        · 把认领到的条目并入本步 instructions
//
// 放在 prepareStep 而不是 executeAgent 入口：
//   - 用户可以在 run 的任意时刻插话，不止于 agent 启动瞬间；
//   - prepareStep 每个 step 之前都会跑，天然对齐下一个注入点；
//   - ctx 是跨 agent 共享存储，每次都读 ctx 相当于实时轮询。
//
// 关于 tools：
//   插话的 `tools` 字段在这里被去重后写入 ctx.tools（供后续 step / 子 agent 的
//   materializeTools 消费），并作为 `extraTools` 回传给 execution.ts，让
//   当前 step 也能立即用上这些工具。
//   插话**不再**携带 skills / files —— 这两类资源由上游在初始 ctx 上一次性建立，
//   插话期间不追加。

import { INTERJECT_CTX_VAR_KEY } from "$libs/project/controllers/runner.js";
import { compactContextToolName } from "$libs/tooldb/tools/meta-tools/names.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { InterjectPayload } from "$types/shared/api/interject.js";
import Logger from "electron-log/main.js";

export interface InterjectApplyResult {
    /** 本次需要在 prepareStep 覆盖的 instructions（已经是 base + block 或回退后的 base）。 */
    instructions?: string;
    /** 本次插话块后缀；用于 compact 同时覆盖 instructions 时保留插话。 */
    interjectSuffix?: string;
    /** 本步是否真的注入了插话块（用于触发 notify_user 工具注入与 extraTools 加载）。 */
    hasInterject: boolean;
    /** 本步是否携带了 compact_context 固定命令（用于跳过上下文占比检测）。 */
    compactRequested: boolean;
    /** 本次新增到 ctx.tools 的 id 列表（供 execution.ts 差量补注入）。 */
    extraTools: string[];
}

function readStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const item of value) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
    }
    return out;
}

/**
 * prepareStep 的入口。
 *
 * flushHolder 语义（必须保留，否则插话文本会一直 carry-forward 到后续 step）：
 *  - `pending` 为 true 表示“上一步注入过插话提示，本步需要显式覆盖回原 system”；
 *  - applyInterject 在**真的注入了插话块**时置 true；在下一次无新插话的调用时置 false。
 */
export function applyInterject(
    ctx: IRunnerContext,
    agentTraceNodeId: string,
    baseInstructions: string,
    flushHolder: { pending: boolean },
    stepPath: string,
    compiledName: string,
    stepNumber: number,
): InterjectApplyResult | undefined {
    // ── 1) 读 ctx，认领本 agent 的插话；未认领的写回 ──
    const mine: InterjectPayload[] = [];
    const needFlush = flushHolder.pending;

    try {
        const raw = ctx.getVar(INTERJECT_CTX_VAR_KEY);
        if (Array.isArray(raw) && raw.length > 0) {
            const all = raw as InterjectPayload[];
            const remain: InterjectPayload[] = [];
            for (const item of all) {
                if (item.traceId === agentTraceNodeId) {
                    mine.push(item);
                } else {
                    remain.push(item);
                }
            }
            if (remain.length !== all.length) {
                try {
                    ctx.setVar(INTERJECT_CTX_VAR_KEY, remain);
                } catch (e) {
                    Logger.warn(
                        `[PAC][interject][step=${stepPath}] ${compiledName}: ctx.setVar 写回失败`,
                        e,
                    );
                }
            }
        }
    } catch (e) {
        Logger.warn(
            `[PAC][interject][step=${stepPath}] ${compiledName}: ctx.getVar 失败，跳过插话读取`,
            e,
        );
    }

    // ── 2) 快速返回：既没有新插话，也不需要 flush ──
    if (mine.length === 0 && !needFlush) {
        return undefined;
    }

    // ── 3) 把 tools 追加到 ctx（供后续 step / 子 agent 的 materializeTools 消费）。
    //       仅记录本次新增，作为 extraTools 回传给 execution.ts。
    //       插话不再携带 skills / files。
    const extraTools: string[] = [];

    if (mine.length > 0) {
        const ctxMutable = ctx as unknown as { tools?: string[] };
        if (!Array.isArray(ctxMutable.tools)) ctxMutable.tools = [];

        const toolsArr = ctxMutable.tools;
        const seenTools = new Set<string>(toolsArr);

        for (const p of mine) {
            for (const t of readStringArray(p.tools)) {
                if (!seenTools.has(t)) {
                    seenTools.add(t);
                    toolsArr.push(t);
                    extraTools.push(t);
                }
            }
        }

        Logger.debug(
            `[PAC][interject][step=${stepPath}] ${compiledName}: ` +
            `认领 ${mine.length} 条插话 @step=${stepNumber}`,
        );
    }

    // ── 4) 渲染并返回 instructions 覆盖 ──
    let nextInstructions: string | undefined;
    let interjectSuffix: string | undefined;
    let hasInterject = false;
    let compactRequested = false;

    if (mine.length > 0) {
        const block = renderInterjectBlock(mine);
        const hasBlock = block.length > 0;

        if (hasBlock) {
            nextInstructions = (baseInstructions ?? "") + block;
            interjectSuffix = block;
            hasInterject = true;
        } else {
            nextInstructions = baseInstructions;
        }
        // 只有真的注入了插话块，才标记 flush —— 否则本步无需清理。
        flushHolder.pending = hasBlock;

        compactRequested = mine.some(
            (p) =>
                Array.isArray(p.fixedCommands) &&
                p.fixedCommands.includes("compact_context"),
        );
    } else if (needFlush) {
        nextInstructions = baseInstructions;
        flushHolder.pending = false;
        Logger.debug(
            `[PAC][interject][step=${stepPath}] ${compiledName}: ` +
            `清除上一步插话提示 @step=${stepNumber}`,
        );
    }

    if (nextInstructions === undefined && mine.length === 0) {
        return undefined;
    }

    return {
        instructions: nextInstructions,
        interjectSuffix,
        hasInterject,
        compactRequested,
        extraTools,
    };
}

/**
 * 单条插话 → 提示块。
 *
 * 提示末尾附带 notify_user 指令：LLM 处理完插话后调用 notify_user（type=info）
 * 告知用户结果，主回复中不再重复该内容。
 */
function renderInterjectBlock(payloads: InterjectPayload[]): string {
    const bodies: string[] = [];
    const commands: string[] = [];

    for (const p of payloads) {
        const cmds = renderFixedCommands(p);
        if (cmds) commands.push(cmds);

        const body = renderInterjectBody(p);
        if (body) bodies.push(body);
    }

    const chunks: string[] = [];
    if (commands.length > 0) {
        chunks.push(`### 立即执行\n` + commands.join("\n"));
    }
    if (bodies.length > 0) {
        chunks.push(bodies.join("\n\n---\n\n"));
    }

    if (chunks.length === 0) return "";

    return (
        `\n\n---\n\n` +
        `[用户插话 ${new Date().toISOString()}]\n\n` +
        chunks.join("\n\n") +
        `\n\n处理完本次插话后，调用 \`notify_user\`（\`type: "info"\`）告知用户结果；主回复中无需重复该内容。`
    );
}

function renderInterjectBody(p: InterjectPayload): string {
    const parts: string[] = [];

    const content = (p.userContent ?? "").trim();
    if (content.length > 0) parts.push(content);

    const tools = readStringArray(p.tools);
    if (tools.length > 0) {
        parts.push(`额外工具（仅本次）：${tools.join(", ")}`);
    }

    if (parts.length === 0) return "";

    return (
        `### 用户插话（一次性，优先级同正式指令）\n\n` +
        parts.join("\n\n") +
        `\n\n请在下一步处理；若后续仍需使用，请写入本次回复或工具存储，否则下个 step 会消失。`
    );
}

function renderFixedCommands(p: InterjectPayload): string {
    if (!Array.isArray(p.fixedCommands) || p.fixedCommands.length === 0) {
        return "";
    }

    const lines: string[] = [];
    for (const cmd of p.fixedCommands) {
        switch (cmd) {
            case "compact_context":
                lines.push(
                    `- 立即调用 \`${compactContextToolName}\` 压缩上下文（用户明确要求，即使当前占用不高也必须执行一次）。`,
                );
                break;
            default: {
                const _exhaustive: never = cmd;
                Logger.warn(
                    `[PAC][interject] 未处理的固定指令 id: ${String(_exhaustive)}`,
                );
            }
        }
    }
    return lines.join("\n");
}