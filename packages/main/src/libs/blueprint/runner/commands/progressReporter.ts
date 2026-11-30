import type { IRunnerContext } from '$types/blueprint/context.js';
import type { AgentIdentity, ChatStreamEvent } from '$types/shared/chat.js';
import { randomUUID } from 'node:crypto';

/**
 * 通用命令进度汇报器。
 *
 * 设计目标：
 * - 与具体命令无关：由调用方提供 agent / title / messageId；
 * - 纯 message 通道：只发送 message.start / message.delta / message.end；
 * - 只通知不落库：本类不触碰 PrjDB，不负责消息持久化；
 * - 可安全收尾：重复 start / append / success / fail 会被忽略并 warn。
 *
 * 注意：message.start 使用独立 messageId，不能复用触发命令的 user 消息 id。
 */
export interface CommandProgressReporterOptions {
    /** 命令在 message 上的身份 */
    agent: AgentIdentity;
    /** 可选的默认正文标题；提供时在 start() 后写入首行 */
    title?: string;
    /** 可选固定 messageId；默认本地生成 randomUUID() */
    messageId?: string;
}

export class CommandProgressReporter {
    private readonly ctx: IRunnerContext;
    private readonly agent: AgentIdentity;
    private readonly defaultTitle?: string;
    private readonly messageId: string;
    private readonly startedAt: number;
    private body = '';
    private started = false;
    private ended = false;

    constructor(ctx: IRunnerContext, options: CommandProgressReporterOptions) {
        this.ctx = ctx;
        this.agent = options.agent;
        this.defaultTitle = options.title?.trim() || undefined;
        this.messageId = options.messageId ?? randomUUID();
        this.startedAt = Date.now();
    }

    /**
     * 启动：注册 assistant message；随后所有进度通过 message.delta 下发。
     *
     * @param title 覆盖构造时传入的默认标题；传空字符串则不写标题行。
     */
    start(title = this.defaultTitle): void {
        if (this.started) {
            this.warn('CommandProgressReporter.start() 被重复调用，已忽略');
            return;
        }

        this.started = true;
        this.report({
            type: 'message.start',
            messageId: this.messageId,
            sessionId: this.ctx.sessId,
            timestamp: this.startedAt,
            agent: this.agent,
        });

         this.append(`**命令消息不会保存，重新打开会丢失--包括配套命令语句**\n\n`);

        if (title) {
            this.append(`**${title}**\n\n`);
        }
    }

    /** 追加正文：累积到内存后直接推实时 IPC */
    append(text: string): void {
        if (!text) return;

        if (!this.started) {
            this.warn('CommandProgressReporter.append() 在 start() 前调用，已忽略');
            return;
        }
        if (this.ended) {
            this.warn('CommandProgressReporter.append() 在结束后调用，已忽略');
            return;
        }

        this.body += text;
        this.report({
            type: 'message.delta',
            messageId: this.messageId,
            delta: text,
        });
    }

    /** 成功：以完整正文关闭 message；isError=false */
    success(): void {
        this.finish({ isError: false });
    }

    /**
     * 失败：先写入错误尾部，再以 message.end（meta.isError=true）关闭。
     *
     * @param error 原始错误，Error 取 message，其他类型 String()。
     * @param title 错误段标题，默认“命令执行失败”。
     */
    fail(error: unknown, title = '命令执行失败'): void {
        if (this.ended) {
            this.warn('CommandProgressReporter.fail() 在结束后调用，已忽略');
            return;
        }

        if (!this.started) {
            this.start();
        }

        const message = error instanceof Error ? error.message : String(error);
        const header = title.trim();
        this.append(
            `\n\n${header ? `**${header}**\n\n` : ''}${message.trim()}\n`,
        );
        this.finish({ isError: true, error: message });
    }

    private finish(meta: { isError: boolean; error?: string }): void {
        if (this.ended) {
            this.warn('CommandProgressReporter.message.end 被重复发送，已忽略');
            return;
        }

        if (!this.started) {
            this.start();
        }

        this.ended = true;
        this.report({
            type: 'message.end',
            messageId: this.messageId,
            content: this.body,
            meta,
        });
    }

    private report(evt: ChatStreamEvent): void {
        try {
            this.ctx.report(evt);
        } catch (e) {
            this.warn('命令进度事件上报失败:', e);
        }
    }

    private warn(message: string, error?: unknown): void {
        try {
            if (error === undefined) {
                this.ctx.warn(message);
            } else {
                this.ctx.warn(message, error);
            }
        } catch {
            // warn 自身失败也不能影响命令结果
        }
    }
}