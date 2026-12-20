// packages/renderer/src/lib/store/local/msg/interject.ts
//
// 插话（interject）纯逻辑层。
//
// 语义定位：
//   - 用户在一次 run 进行中，向**指定正在运行的 agent（traceId 标识）**追加插话；
//   - 插话本身就构成一次"弱化的 user turn"：携带 **固定指令** + **自由正文**，
//     并可选携带 **本次临时的工具 / 技能 / 附件**（独立于会话级选择）。
//   - 插话内容不进入当前 AI 消息正文（可能作用于子 agent），
//     通过 toast 汇报结果。
//
// 字段拆分原则（关键）：
//   - fixedCommands：语义化枚举，与自由正文**并列**，不与正文混淆；
//   - userContent：用户自由正文（完整一条，不做按行剖切）；
//   - tools / skills：本次临时附加，独立于会话级选择；
//   - files：本次临时附件，独立于会话级选择。
//
// 本模块仅包含：
//   1) 类型契约（Payload / Draft）；
//   2) 固定指令常量；
//   3) 纯函数（归一化 / 组装 / 校验）；
//   4) 空 hook（dispatchInterject）。
//
// 不 import 任何 electron / IPC / Svelte runtime / route 子目录组件，
// 保证本文件可被主进程侧直接复用类型，也便于后续分层。

import type { SelectedItem } from "./types";

/**
 * 固定指令表。
 *
 * 语义：这类指令是"用户本轮发言的一部分"（不会逐 step 追加），
 * 主进程可将其视为有求必应的系统级命令。
 *
 * 采用数组 + as const，既保证自动类型收窄（id 是字面量联合类型），
 * 也便于未来扩展新固定指令时，UI 层遍历即可，写入方无需改代码。
 */
export const INTERJECT_FIXED_COMMANDS = [
    {
        id: "/compact_context",
        label: "整理一下再继续",
        description: "让 AI 清空杂念，把现在的情况理清楚、收拾一下，再接着干。",
    },
] as const;

export type InterjectFixedCommandId =
    (typeof INTERJECT_FIXED_COMMANDS)[number]["id"];

/**
 * 提交给主进程的完整载荷。
 *
 * 由 store 侧从 traceId 反推 messageId + seqId 后与 draft 合并生成；
 * UI 层不直接构造 InterjectPayload。
 */
export type InterjectPayload = {
    /** 触发插话的 assistant message id。store 反推。 */
    messageId: string;
    /** 所属 run 的 seq。store 反推。 */
    seqId: number;
    /** 目标 agent trace node id（UUID）。UI 唯一需要的定位符。 */
    traceId: string;
    /** 用户自由正文（完整一条，不做按行剖切）。 */
    userContent: string;
    /**
     * 固定指令 id 数组。独立字段，与 userContent 并列。
     * 主进程可对具体的 id 做语义分发（例如 /compact_context 触发压缩）。
     */
    fixedCommands: InterjectFixedCommandId[];
    /** 本次插话关联的工具 id 快照。空数组表示不附加工具。 */
    tools: string[];
    /** 本次插话关联的技能 id 快照。空数组表示不附加技能。 */
    skills: string[];
    /** 本次插话关联的文件完整路径快照。空数组表示不附加文件。 */
    files: string[];
};

/**
 * UI → store 的草稿态。
 *
 * 与 InterjectPayload 分离：
 *   - Draft 保持 UI 原始输入（content 为完整一条文本，不按行剖切）；
 *   - Draft 不携带 messageId / seqId / traceId 之外的定位信息，
 *     因为 UI 只知道 traceId（messageId 由 store 反推）；
 *   - Payload 是规范化的发送形态，只在 store.interject() 内部构造。
 */
export type InterjectDraft = {
    /** 目标 agent trace node id。UI 唯一需要的定位符。 */
    traceId: string;
    /** 用户输入框的原始文本（完整一条，不做按行剖切）。 */
    content: string;
    /** 勾选的固定指令 id。 */
    fixedCommandIds: InterjectFixedCommandId[];
    /** 本次临时附加的工具（独立于会话级）。 */
    tools: SelectedItem[];
    /** 本次临时附加的技能（独立于会话级）。 */
    skills: SelectedItem[];
    /** 本次临时附加的文件完整路径（独立于会话级）。 */
    files: string[];
};

/**
 * Draft 是否满足提交条件。
 *
 * 规则：
 *   - traceId 非空；
 *   - 至少一样有值：固定指令 / 用户正文 / 附件。
 */
export function canSubmitDraft(draft: InterjectDraft): boolean {
    if (!draft.traceId) return false;
    const hasFixed = draft.fixedCommandIds.length > 0;
    const hasUser = draft.content.trim().length > 0;
    const hasFiles = draft.files.length > 0;
    return hasFixed || hasUser || hasFiles;
}

/**
 * 从 Draft + 反推的定位信息，生成最终 Payload。
 *
 * 分工：
 *   - 定位三件套（messageId / seqId / traceId）由调用方（messageStore.interject）传入；
 *   - 其余字段从 Draft 拆出，职责一望即知。
 *
 * 注意 userContent 由 Draft.content 整体 trim 得到 —— 不做按行剖切，
 * 用户输入的就是完整的一条。
 */
export function buildPayload(
    messageId: string,
    seqId: number,
    draft: InterjectDraft,
): InterjectPayload {
    return {
        messageId,
        seqId,
        traceId: draft.traceId,
        userContent: draft.content.trim(),
        fixedCommands: [...draft.fixedCommandIds],
        tools: draft.tools.map((t) => t.id),
        skills: draft.skills.map((s) => s.id),
        files: [...draft.files],
    };
}

/**
 * 空 hook：占位实现，用户后续替换。
 *
 * 契约：
 *   - 只在 payload 校验通过后被调用；
 *   - 返回 Promise<void>，抛错由 messageStore 转成 toast.error 并保留草稿。
 *
 * 之所以叫 dispatchInterject 而不是作为 class 私有方法，
 * 是为了让主进程实现的单元测试 / 未来抽到独立模块时无 class 依赖。
 */
export async function dispatchInterject(
    payload: InterjectPayload,
): Promise<void> {
    console.warn(
        "[Interject] dispatchInterject is a placeholder. Implement it here.",
        payload,
    );
}