// packages/main/src/libs/mcp/prepare/types.ts

import type { IProjectContext } from "$libs/project/type.js";

/**
 * 二维码数据。
 *
 * 渲染端优先使用 `imageDataUrl`（PNG data URL，保证可扫）；
 * 若为空，则回落到 `matrix`（用等宽字体在代码块里渲染，不保证可扫）。
 */
export interface McpPrepareQr {
    /** PNG data URL；当前未实现，留空由渲染端回落 matrix。 */
    imageDataUrl?: string;
    /**
     * 字符矩阵（每个元素为一行）。
     * 形如 ["▄▄▄▄", "█  █", ...]，由终端半块字符解析而来。
     */
    matrix: string[];
}

/** 一次前置操作进程的实时输出事件（供 UI 流式展示）。 */
export interface McpPrepareOutputEvent {
    serverId: string;
    runId: string;
    /** 原始终端输出片段（可能含 ANSI，解析端使用纯文本副本）。 */
    chunk: string;
}

/** 待用户确认的登录请求。 */
export interface McpPrepareConfirmRequest {
    serverId: string;
    runId: string;
    /** 标题，例如“微信 MCP — 扫码登录”。 */
    title: string;
    /** 说明文字（附在二维码附近）。 */
    message: string;
    qr: McpPrepareQr;
    /** 超时时间（毫秒），供 UI 展示倒计时。 */
    timeoutMs: number;
}

export interface McpPrepareContext {
    serverId: string;
    /** 本次 run 的唯一 id，用于事件关联。 */
    runId: string;
    /** 当前项目上下文（用于确认弹窗；可能为空）。 */
    prj?: IProjectContext;
    /** 执行前置操作所用的 cwd（与主进程策略一致）。 */
    cwd?: string;
}

/** 单个策略的实现契约。 */
export interface McpPrepareStrategy {
    /** 与 catalog/serverId 匹配的短标识策略名。 */
    readonly id: string;
    /** 是否命中该 serverId。 */
    match(serverId: string): boolean;
    /**
     * 执行前置操作。必须：
     *  - 幂等：前置条件已满足时立即返回；
     *  - 失败时抛错（调用方会终止 ensure 并报警）；
     *  - 内部自行管理子进程生命周期（结束/取消时必须杀掉）。
     */
    prepare(ctx: McpPrepareContext): Promise<void>;
}