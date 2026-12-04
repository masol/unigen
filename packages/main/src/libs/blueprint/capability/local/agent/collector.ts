// packages/main/src/libs/blueprint/capability/local/agent/collector.ts
//
// 运行期 Trace 收集器：把 ctx.report 产生的一连串事件重组为
// transcript 所需的 ChatMessage 结构，最终输出与 renderer 同格式的纯文本。
//
// 使用场景：
//  - run_agent(return_full_trace=true) 让 sub-agent 返回完整运行过程；
//  - 不依赖持久化（persist=false 时也能在内存中收集）。
//
// 数据流：
//  PacAgent.run(..., { traceSink: collector.onEvent })
//      → 每次 ctx.report 事件被 PacAgent 转给 sink
//      → collector 累积节点 / detail / message 正文
//      → buildTranscript 生成 transcript 字符串返回给调用方
//
// 设计取舍：
//  - 只维护最小可用的状态（Map<id, node> + 根节点数组 + content 累积）；
//  - 用 structuredClone 避免与上游节点共享引用；
//  - 顺序容错：trace.start 的 parentId 若指向未知节点（理论上不会）则挂到根，
//    不抛出；
//  - detail.delta 累加、trace.end 覆盖 patch，与 runtime 语义一致。
//

import type {
    AgentIdentity,
    ChatMessage,
    ChatStreamEvent,
    TraceNode,
} from "$types/shared/chat.js";
import { randomUUID } from "node:crypto";
import { buildMessageTranscript } from "./transcript.js";

interface TranscriptMeta {
    sessionId: string;
    timestamp: number;
}

export class RunTraceCollector {
    private readonly nodes = new Map<string, TraceNode>();
    private readonly rootNodes: TraceNode[] = [];
    private content = "";
    private isError = false;
    private agentIdentity?: AgentIdentity;
    private readonly startedAt = Date.now();

    /**
     * 接收单条流式事件。由 PacAgent.run 注入为 traceSink。
     *
     * 事件分流：
     *  - message.*：累积正文 / 捕获 error 与 agent 身份；
     *  - trace.start：克隆节点并挂到指定父节点（父未到则挂根）；
     *  - trace.detail.delta：向对应节点 detail 尾部追加；
     *  - trace.update：patch 合并到节点；
     *  - trace.end：patch 合并 + detail 覆盖（若有）。
     */
    onEvent(evt: ChatStreamEvent): void {
        switch (evt.type) {
            case "message.start":
                this.agentIdentity = evt.agent;
                break;

            case "message.delta":
                this.content += evt.delta;
                break;

            case "message.end":
                if (typeof evt.content === "string" && evt.content.length > 0) {
                    this.content = evt.content;
                }
                break;

            case "message.error":
                this.isError = true;
                // 保留错误信息用于 transcript 头部展示；不覆盖 trace。
                if (!this.content) {
                    this.content = `[ERROR] ${evt.error}`;
                }
                break;

            case "trace.start":
                this.onTraceStart(evt.node, evt.parentId);
                break;

            case "trace.detail.delta": {
                const node = this.nodes.get(evt.nodeId);
                if (node) {
                    node.detail = (node.detail ?? "") + evt.delta;
                }
                break;
            }

            case "trace.update": {
                const node = this.nodes.get(evt.nodeId);
                if (node) {
                    Object.assign(node, evt.patch);
                }
                break;
            }

            case "trace.end": {
                const node = this.nodes.get(evt.nodeId);
                if (node) {
                    if (evt.patch) {
                        Object.assign(node, evt.patch);
                    }
                    if (evt.detail !== undefined) {
                        node.detail = evt.detail;
                    }
                }
                break;
            }
        }
    }

    /**
     * 构建最终 transcript 字符串。
     *
     * @param ctx 已是 scope 后的运行上下文；仅使用 sessId 与 timestamp 作为
     *            header 信息。
     * @param finalText 由 run() 返回的最终文本；仅当无法从 message 事件累积
     *                  到正文（典型 sub-agent 没有 message.* 事件）时使用。
     */
    buildTranscript(
        ctx: { sessId: string; timestamp?: number },
        finalText: string,
    ): string {
        const meta: TranscriptMeta = {
            sessionId: ctx.sessId,
            timestamp: ctx.timestamp ?? this.startedAt,
        };
        const message: ChatMessage = {
            id: randomUUID(),
            sessionId: meta.sessionId,
            role: "assistant",
            content: this.content.length > 0 ? this.content : (finalText ?? ""),
            timestamp: meta.timestamp,
            isError: this.isError || undefined,
            agent: this.agentIdentity,
            traces: this.rootNodes,
        };
        return buildMessageTranscript(message);
    }

    private onTraceStart(
        incoming: TraceNode,
        parentId: string | undefined,
    ): void {
        const cloned = cloneNode(incoming);
        this.nodes.set(cloned.id, cloned);

        // 首次 agent 节点出现时，补充 agentIdentity——sub-agent 场景下没有
        // message.start 事件，agent 身份只能从 trace.start 的 node.agent 取。
        if (cloned.kind === "agent" && !this.agentIdentity) {
            this.agentIdentity = cloned.agent;
        }

        if (!parentId) {
            this.rootNodes.push(cloned);
            return;
        }

        const parent = this.nodes.get(parentId);
        if (
            parent &&
            (parent.kind === "agent" || parent.kind === "tool")
        ) {
            const target = parent as
                | (TraceNode & { kind: "agent" })
                | (TraceNode & { kind: "tool" });
            // agent 的 children 必须为数组；tool 的 children 允许为 undefined，
            // 首次挂子节点时初始化即可。
            if (!Array.isArray((target as { children?: TraceNode[] }).children)) {
                (target as { children?: TraceNode[] }).children = [];
            }
            (target as { children: TraceNode[] }).children.push(cloned);
            return;
        }

        // 父丢失 / 类型非法：降级为根节点，保证不抛错。
        this.rootNodes.push(cloned);
    }
}

/**
 * 深拷贝一个 trace 节点，避免 collector 改 detail / status 时污染上游已有引用。
 *
 * 对 agent 节点，若 children 缺失或非数组，则补为 `[]`（类型约束要求必有）。
 */
function cloneNode(node: TraceNode): TraceNode {
    const cloned = structuredClone(node) as TraceNode;
    if (cloned.kind === "agent" && !Array.isArray(cloned.children)) {
        cloned.children = [];
    }
    return cloned;
}