// packages/main/src/types/shared/api/interject.ts
//
// 插话（interject）跨进程契约。
//
// 设计原则：
//  - 类型真相只在 schema 上：所有 exported type 都是 z.infer，不做手写 interface
//    重复定义，避免"客户端接口与主进程不一致"这一类下沉 bug；
//  - 只做数据形状校验，不含业务规则（例如"固定指令具体做什么"由执行层决定）。
//    业务枚举通过 INTERJECT_FIXED_COMMAND_IDS 常量暴露，新增命令在两端各加一行；
//  - 客户端可自由 `import type`，主进程通过 orpc 输入 schema 做运行时兜底。

import { z } from "zod";

/**
 * 支持的固定指令 id 白名单。
 *
 * 之所以显式列出而不是 `z.string()`：
 *  - 客户端/主进程各持一份常量（客户端在 interject.ts 里），orpc 校验时要拒绝
 *    客户端"发错 id"的请求，让错误尽早暴露在 IPC 边界而非执行层深处；
 *  - 新增命令：本文件加一行 + 客户端 INTERJECT_FIXED_COMMANDS 加一条。
 *
 * 若后续有动态注册需求，再改为 `z.string()` 并在执行层做 fallback warn。
 */
export const INTERJECT_FIXED_COMMAND_IDS = ["compact_context"] as const;

export const interjectFixedCommandIdSchema = z.enum(INTERJECT_FIXED_COMMAND_IDS);
export type InterjectFixedCommandId = z.infer<typeof interjectFixedCommandIdSchema>;

/**
 * 插话的完整载荷。
 *
 * 定位部分（messageId / seqId / traceId）：
 *  - seqId      ：目标 run 的 seq，主进程用它做 `#cmdRunners` 反查；
 *  - messageId  ：目标 assistant message id，用于持久化 / 事件归属；
 *                    - **冗余**字段：真正决定写入位置的是 traceId →
 *                      trace 节点的 host messageId；但客户端已知道自己归属哪条
 *                      message，传入可让主进程在中间态（消息被截断等）做兜底校验；
 *  - 三者由客户端 store 从 traceId 反推补齐。
 *
 * 内容部分：
 *  - userContent   ：用户自由正文（完整一条）。trim 后可为空——插话允许
 *                    "只带固定指令"或"只带附件"；
 *  - fixedCommands ：固定指令 id 数组，独立字段，不与正文混淆；
 *  - tools / skills：本次临时附加（独立于会话级选择）；
 *  - files         ：本次临时附件（独立于会话级选择）。
 */
export const interjectPayloadSchema = z.object({
    messageId: z.string().min(1),
    seqId: z.number().int().nonnegative(),
    traceId: z.string().min(1),
    userContent: z.string().default(""),
    fixedCommands: z.array(interjectFixedCommandIdSchema).default([]),
    tools: z.array(z.string()).default([]),
    skills: z.array(z.string()).default([]),
    files: z.array(z.string()).default([]),
});

export type InterjectPayload = z.infer<typeof interjectPayloadSchema>;

/**
 * 插话成功时的返回值。
 *
 * 采用最小承诺：只返回 `accepted`（是否被 accept 进队列）。
 *
 * 之所以不返回 "applied at step N"：
 *  - 插话是异步生效的（取决于 prepareStep 何时跑到），主进程若返回具体 step
 *    就必须等待 loop 下一轮，而 orpc 是 request/response——等待会造成调用方
 *    无谓阻塞；
 *  - 客户端文案统一为 "已提交"，真正的生效点由 agent 侧日志体现。
 *
 * 失败时抛错（orpc error），由客户端 toast。
 */
export const interjectResultSchema = z.object({
    accepted: z.boolean(),
});

export type InterjectResult = z.infer<typeof interjectResultSchema>;