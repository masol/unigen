// packages/main/src/libs/blueprint/capability/local/agent/execution.interject.ts
//
// 插话（interject）在 agent 执行期的应用逻辑。
//
// 数据流（重要）：
//   1. 用户提交 → 主进程 `PrjRunner.interject(payload)`：
//        ctx.setVar(INTERJECT_CTX_VAR_KEY, payload)
//        ---- 以「追加到数组」的方式写入 ctx，队列形态但不依赖 PacRunState ----
//   2. 每个 agent 的 `prepareStep`（**每个 step 边界**）：
//        · 读 ctx.getVar → 认领 `traceId === 本 agent 的 traceNodeId` 的条目
//        · 把未认领的写回 ctx（兄弟/父子 agent 后续还有机会）
//        · 把认领到的条目并入本步 instructions
//
// 为什么把这条逻辑放在 prepareStep（而不是 executeAgent 入口）：
//   - 用户可以在 run 的**任意时刻**插话，不止于 agent 启动瞬间；
//   - prepareStep 每个 step 之前都会跑，天然对齐"下一个可注入点"；
//   - ctx 是跨 agent 共享的存储（root ctx 会被所有子 agent 读到），
//     每次都读 ctx 相当于"有没有人插话"的实时轮询 —— 免去同步成本。
//
// 为什么不需要 PacRunState.interjectQueues：
//   - 队列本身可以放在 ctx（一次性读/写、无跨 agent 一致性问题）；
//   - 每个 agent 读同一份 ctx，按 traceId 自取所需即可；
//   - 避免"agent 启动时漏泵"的时序 bug（上一版正是这个问题）。

import { INTERJECT_CTX_VAR_KEY } from "$libs/project/controllers/runner.js";
import { compactContextToolName } from "$libs/tooldb/tools/meta-tools/names.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { InterjectPayload } from "$types/shared/api/interject.js";
import Logger from "electron-log/main.js";

/**
 * prepareStep 的入口。返回：
 *  - `{ instructions }`  本次需要在 prepareStep 覆盖的 instructions；
 *  - `undefined`        本次无更新，调用方保持现状。
 *
 * flushHolder 语义（必须保留，否则插话文本会一直 carry-forward 到后续 step）：
 *  - `pending` 为 true 表示"上一步注入过插话提示，本步需要显式覆盖回原 system"；
 *  - applyInterject 在注入插话时置 true；在下一次无新插话的调用时置 false。
 *
 * 调用方（execution.ts）在每个 prepareStep 里都会调一次，语义幂等。
 */
export function applyInterject(
    ctx: IRunnerContext,
    agentTraceNodeId: string,
    baseInstructions: string,
    flushHolder: { pending: boolean },
    stepPath: string,
    compiledName: string,
    stepNumber: number,
): { instructions?: string } | undefined {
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
            // 只有发生改变才写回（避免每次都 setVar 引起的多余深拷贝 / 通知）。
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

    // ── 3) 附带把 tools / skills / files 追加到 ctx（供 materializeTools /
    //       附件工具 / 后续 step 消费）。只在**本次有新插话**时做，避免 flush
    //       步骤里重复 push。
    //
    // ⚠ 注意：ctx.files 追加后，本 agent 的 `createAttachmentMarkdownTool`
    //        已经 build 完毕（build 只在 executeAgent 入口发生）。因此
    //        **本次插话带来的新文件对根 agent 的 read_attachment 描述表格
    //        不可见** —— 但 attachments.ts 的运行时解析已经支持"动态追加"，
    //        只要 LLM 把路径传给工具就能读到。这就是为什么
    //        `buildAttachmentToolDescription` 里要加一句"表格之外也可能有"。
    //        对**子 agent** 或下一次 executeAgent 而言，会正常纳入表格。
    if (mine.length > 0) {
        const seenTools = new Set<string>(ctx.tools ?? []);
        const seenSkills = new Set<string>(ctx.skills ?? []);
        const seenFiles = new Set<string>(ctx.files ?? []);
        const toolsArr = ctx.tools as string[];
        const skillsArr = ctx.skills as string[];
        const filesArr = ctx.files as string[];
        for (const p of mine) {
            for (const t of p.tools) {
                if (!seenTools.has(t)) { seenTools.add(t); toolsArr.push(t); }
            }
            for (const s of p.skills) {
                if (!seenSkills.has(s)) { seenSkills.add(s); skillsArr.push(s); }
            }
            for (const f of p.files) {
                if (!seenFiles.has(f)) { seenFiles.add(f); filesArr.push(f); }
            }
        }
        Logger.debug(
            `[PAC][interject][step=${stepPath}] ${compiledName}: ` +
            `认领 ${mine.length} 条插话 @step=${stepNumber}`,
        );
    }

    // ── 4) 渲染并返回 instructions 覆盖 ──
    //
    // 优先级：(a) 有插话 → base + 插话块，置 flush=true；
    //         (b) 无插话但 flush → 回 base，置 flush=false。
    let nextInstructions: string | undefined;

    if (mine.length > 0) {
        const block = renderInterjectBlock(mine);
        if (block.length > 0) {
            nextInstructions = (baseInstructions ?? "") + block;
        } else {
            nextInstructions = baseInstructions;
        }
        flushHolder.pending = true;
    } else if (needFlush) {
        nextInstructions = baseInstructions;
        flushHolder.pending = false;
        Logger.debug(
            `[PAC][interject][step=${stepPath}] ${compiledName}: ` +
            `清除上一步插话提示 @step=${stepNumber}`,
        );
    }

    if (nextInstructions === undefined) {
        return undefined;
    }
    return { instructions: nextInstructions };
}

/**
 * 单条插话 → 提示块。
 *
 * 指令与正文分开渲染：
 *  - fixedCommands → "需要立即执行的动作" 短句列表（语义是"now do X"）；
 *  - userContent / files / tools / skills → "用户本次插话" 内容块
 *    （语义是"用户说了 X"）；
 * 两者同属本次插话，一次注入、一次消费。
 *
 * 保留次级封装的理由（避免 LLM 把插话当历史复述）：
 *  - 明确"一次性"和"优先级同用户指令"；
 *  - 明确"如果没有写进回复或工具存储，下一步就会消失"。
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
        chunks.push(`### 需要立即执行的动作\n` + commands.join("\n"));
    }
    if (bodies.length > 0) {
        chunks.push(bodies.join("\n\n---\n\n"));
    }

    if (chunks.length === 0) return "";

    return (
        `\n\n---\n\n` +
        `[用户插话 ${new Date().toISOString()}]\n\n` +
        chunks.join("\n\n")
    );
}

function renderInterjectBody(p: InterjectPayload): string {
    const parts: string[] = [];

    const content = p.userContent.trim();
    if (content.length > 0) parts.push(content);

    if (p.files.length > 0) {
        parts.push(
            `附带文件（用 read_attachment 读取；路径可直接传给其它工具）：\n` +
            p.files.map((f) => `- ${f}`).join("\n"),
        );
    }
    if (p.tools.length > 0) {
        parts.push(`额外可用工具（仅本次）：${p.tools.join(", ")}`);
    }
    if (p.skills.length > 0) {
        parts.push(`额外可用技能（仅本次）：${p.skills.join(", ")}`);
    }

    if (parts.length === 0) return "";

    return (
        `### 用户本次插话（一次性）\n` +
        `下方内容由用户在当前任务**执行过程中**穿插告知。` +
        `**优先级与用户正式指令相同**，请在本轮回复前处理它。\n\n` +
        parts.join("\n\n") +
        `\n\n**注意**：这段内容此后不再重复出现 —— 如果需要它在后续步骤继续可用，` +
        `请在本次回复中直接输出，或调用工具写入可用存储（文件 / 记忆接口）；` +
        `否则下一 step 它将从你的上下文中消失。`
    );
}

function renderFixedCommands(p: InterjectPayload): string {
    if (!p.fixedCommands || p.fixedCommands.length === 0) return "";
    const lines: string[] = [];
    for (const cmd of p.fixedCommands) {
        switch (cmd) {
            case "compact_context":
                lines.push(
                    `- **立即调用 \`${compactContextToolName}\` 工具压缩上下文**（用户已明确要求；` +
                    `即使当前上下文占用不高，也必须执行一次）。`,
                );
                break;
            default: {
                // schema 白名单兜底：不应到达此分支，除非 schema 与实现不一致。
                const _exhaustive: never = cmd;
                Logger.warn(
                    `[PAC][interject] 未处理的固定指令 id: ${String(_exhaustive)}`,
                );
            }
        }
    }
    return lines.join("\n");
}