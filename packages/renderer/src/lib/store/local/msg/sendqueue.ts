// packages/renderer/src/lib/store/local/msg/sendqueue.ts
//
// sendmessage 队列的类型契约。
//
// 与 msg/types.ts 平行：这里放"待执行发送任务"的结构，而不是"运行态"
// （RunState）。将 PendingSend 独立出来，避免把 send 队列的字段塞进
// RunState —— 两者生命周期完全不同：PendingSend 跨多次 run，RunState
// 只对应一次 run。
//
// 注意：`SendMessageStatus` 已迁移至 `@app/main/types`（跨进程共享），
// 这里仅做 re-export，避免"renderer 私有定义 / main 共享定义"双写漂移。

import type { SendMessageStatus } from "@app/main/types";
export type { SendMessageStatus };

/**
 * 一次来自 crpc_sendmessage 的待执行发送任务。
 *
 * 关键语义：
 *   - messageId 在入队时预先分配、执行时复用；这是满足"未执行也可返回 id"
 *     这一契约的核心约束（调用方可直接根据 id 查询状态，或提前关联 UI）；
 *   - tools 在入队时固化：selectedTools 快照 ⊕ payload.tools（附加、去重保序）；
 *     payload.tools 只是「附加」补充，绝不覆盖 selectedTools；
 *   - skills 在入队时 capture 输入栏 selectedSkills 快照（当前协议不支持
 *     从 payload 覆盖）；
 *   - 无论来源，tools/skills 都在入队时点固化，避免排队期间用户改动输入区
 *     选择项导致行为漂移（与 AutoCompletionRuntime 的快照哲学一致）；
 *   - mode 在入队时已由 command 检测判定，执行时不再重新解析。
 */
export type PendingSend = {
    /** 目标会话 id */
    sessionId: string;
    /** 预分配的消息 id，执行时复用 */
    messageId: string;
    /** 用户消息内容（含前导 '/' 的命令保持原样） */
    content: string;
    /** 随消息附带的文件路径列表 */
    files: string[];
    /** 命令消息标记：null 表示普通消息 */
    mode: "cmd" | null;
    /**
     * 本次发送使用的工具 id 列表（已在此固化）。
     * 来源：selectedTools 快照 ⊕ payload.tools（附加、去重保序）。
     */
    tools: string[];
    /** 入队时 capture 的技能 id 快照（当前协议不支持从 payload 覆盖） */
    skills: string[];
};