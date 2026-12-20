// packages/renderer/src/lib/store/local/msg/stream.ts
//
// 把 ChatStreamEvent 应用到 ChatMessage[] 的纯函数。
// 采用「就地修改」而非「替换引用」：
//   - this.messages（$state 数组）与 RunState.messages 共享同一引用时，
//     就地修改即可双写，无需额外同步；
//   - 后台 run 的事件也走同一路径，保持引用稳定，切回时数据完整。
//
// 依赖 store 的副作用统一通过 StreamSideEffects 注入，具体实现见 msg.svelte.ts。
import Logger from "electron-log/renderer.js";
import { hasTraceChildren } from "../chat.guards";
import {
    findMessageIn,
    findTraceNodeIn,
    forceEndTraces,
} from "./helpers";
import type {
    ChatMessage,
    ChatStreamEvent,
    RunState,
    StreamSideEffects,
} from "./types";
import { addModelUsage } from "./usage";

export function applyStreamEvent(
    messages: ChatMessage[],
    event: ChatStreamEvent,
    state: RunState | undefined,
    side: StreamSideEffects,
): void {
    switch (event.type) {
        case "message.start": {
            const msg: ChatMessage = {
                id: event.messageId,
                sessionId: event.sessionId,
                role: "assistant",
                content: "",
                timestamp: event.timestamp,
                streaming: true,
                agent: event.agent,
                traces: [],
            };

            // message.start 的 mode 是服务端对本轮消息的权威快照。
            // 默认 null / undefined 必须保持普通消息原状；仅在明确为 cmd 时
            // 覆盖 UI 状态，避免把默认普通消息误改成命令模式。
            // 服务端不再单独下发该状态，命令响应需在消息创建时立即落 UI。
            if (event.mode === "cmd") {
                msg.mode = "cmd";
            }

            // 使用 push 保持数组引用稳定；活跃态由 $state 深度代理触发响应式
            messages.push(msg);
            // 显式传 sessionId，避免后台事件累加到当前 active session 计数上
            side.bumpMessageCount(1, event.sessionId);
            if (state) {
                state.activeAssistantId = event.messageId;
                state.lastAssistantId = event.messageId;
            }
            break;
        }
        case "message.delta": {
            const m = findMessageIn(messages, event.messageId);
            if (m) {
                // 防御：content 若因极端场景为 undefined / 非字符串，
                // 直接 += 会产成 "undefined..." 污染，需先归一到字符串。
                m.content =
                    (typeof m.content === "string" ? m.content : "") +
                    event.delta;
            }
            break;
        }
        case "message.end": {
            if (state && state.activeAssistantId === event.messageId) {
                state.activeAssistantId = null;
            }
            const m = findMessageIn(messages, event.messageId);
            if (!m) break;
            m.streaming = false;
            if (event.content != null) {
                m.content = event.content;
            }
            forceEndTraces(m);
            break;
        }
        case "message.error": {
            side.reportMessageError(
                event.error,
                event.messageId || undefined,
            );

            const m = findMessageIn(messages, event.messageId);
            if (!m) {
                // messageId 为空，或对应消息尚未通过 message.start 创建：
                // 这类错误无法挂到具体消息上，先缓存到当前 run。
                // 若整轮结束仍没有任何 AI 回应，由 RunState 收尾逻辑生成
                // 一条本地兜底错误消息，并阻止后续自动续写。
                if (state) {
                    const text =
                        typeof event.error === "string"
                            ? event.error.trim()
                            : "";
                    if (text) {
                        state.unassociatedErrors.push(text);
                    }
                }
                if (state && state.activeAssistantId === event.messageId) {
                    state.activeAssistantId = null;
                }
                break;
            }

            if (state && state.activeAssistantId === event.messageId) {
                state.activeAssistantId = null;
            }
            m.streaming = false;
            m.isError = true;
            m.content = event.error;
            forceEndTraces(m);
            break;
        }
        case "message.usage": {
            // 兼容性：老版本服务端可能不携带 traceId。缺 traceId 时客户端无法
            // 定位具体哪只 agent，跳过 agent 维度更新即可 —— 顶部的
            // "总 token" 通过 sumTraceUsage 的递归汇总自动得到（node.usage 在
            // trace.end 时由服务端给到最终完整值），不受此路径影响。
            if (!event.traceId) break;

            const m = findMessageIn(messages, event.messageId);
            if (!m) break;

            const node = findTraceNodeIn(
                messages,
                event.messageId,
                event.traceId,
            );
            if (!node || node.kind !== "agent") break;

            // 累加：message.usage 是每个 step 的增量（per-agent 的 step 增量）。
            // 这样流式期间，该 agent node.usage 就是"当前累计花费"；
            // 当 trace.end 到达时，patch.usage 由 Object.assign 直接整体替换成
            // "最终值"。父 agent 的汇总（sumTraceUsage）是 $derived 递归求和，
            // 会随任一子 agent 的 usage 变化自动重算。
            node.usage = addModelUsage(node.usage, event.usage);

            // 记录 live 上下文（供 TraceNode 的 circular-progress 使用）。
            // 需求：如果事件自带 contextLimit（>0），才更新，否则保留旧值。
            if (event.contextLimit && event.contextLimit > 0) {
                side.updateAgentLiveUsage(event.traceId, {
                    lastUsage: event.usage,
                    contextLimit: event.contextLimit,
                });
            }
            break;
        }
        case "trace.start": {
            const m = findMessageIn(messages, event.messageId);
            if (!m) break;
            if (!Array.isArray(m.traces)) {
                m.traces = [];
            }

            // trace.start 是实时流入口：节点刚进入执行态时，服务端不一定在
            // node 上显式携带 streaming=true。若此处不补，TraceNode 会把
            // “status=running 但 streaming 缺失”视作已终止，导致 spinner 与
            // 插话入口（尤其子 agent、尚未产生 detail.delta 的节点）不显示。
            // 与 recovery.ts 的 reviveRunningTraces 保持同一口径：
            // 仅 running / pending 节点补齐 streaming=true。
            const node = event.node;
            if (node.status === "running" || node.status === "pending") {
                node.streaming = true;
            }

            if (event.parentId) {
                const parent = findTraceNodeIn(
                    messages,
                    event.messageId,
                    event.parentId,
                );
                // parent 允许 agent 或 tool：
                // - agent：常规 trace 树（子 agent 的 trace 挂父 agent 下）；
                // - tool：tool 内部触发了可独立展示的子能力时（典型是 run_cap
                //   启动的 PAC agent），其 agent 节点挂在 tool 下，UI 与父 agent
                //   下的子 agent 视觉一致。
                if (parent && hasTraceChildren(parent)) {
                    if (!Array.isArray(parent.children)) {
                        parent.children = [];
                    }
                    parent.children.push(node);
                } else {
                    Logger.warn(
                        "trace.start: parentId not found or not expandable, mounting to root",
                        { parentId: event.parentId, nodeId: node.id },
                    );
                    m.traces.push(node);
                }
            } else {
                m.traces.push(node);
            }
            break;
        }
        case "trace.update": {
            const node = findTraceNodeIn(
                messages,
                event.messageId,
                event.nodeId,
            );
            if (node) {
                Object.assign(node, event.patch);
            }
            break;
        }
        case "trace.detail.delta": {
            // 先查 message 再查 node：两类失败语义不同。
            // - message 找不到：服务器端把"独立 run"（未发送 message.start 的
            //   messageId）的 trace 推给了 IPC，属于服务器端事件路由问题；
            // - node 找不到：message 已在，但节点未按协议先 trace.start（或
            //   nodeId 不一致）。
            // 分开诊断避免两类问题互相掩盖。
            if (!findMessageIn(messages, event.messageId)) {
                Logger.warn("trace.detail.delta: message not found", {
                    messageId: event.messageId,
                    nodeId: event.nodeId,
                });
                break;
            }
            const node = findTraceNodeIn(
                messages,
                event.messageId,
                event.nodeId,
            );
            if (!node) {
                Logger.warn("trace.detail.delta: node not found", {
                    messageId: event.messageId,
                    nodeId: event.nodeId,
                });
                break;
            }

            node.detail = (node.detail ?? "") + event.delta;
            node.streaming = true;
            break;
        }
        case "trace.end": {
            const node = findTraceNodeIn(
                messages,
                event.messageId,
                event.nodeId,
            );
            if (!node) break;

            // 应用 trace.end 携带的完整 patch：
            // 协议中 description（含耗时/错误信息）、status、finishedAt 等
            // 都可能随 end 一起下发，不能只挑 status/finishedAt，
            // 否则实时视图会缺失 description（数据库加载时才可见）。
            if (event.patch) {
                Object.assign(node, event.patch);
            }
            if (event.detail != null) node.detail = event.detail;

            // trace 已结束，最后统一置为终止态
            node.streaming = false;

            // 兜底终止逻辑：如果后端未设置终态，此处补齐
            if (node.status === "running" || node.status === "pending") {
                node.status = "success";
                if (!node.finishedAt) {
                    node.finishedAt = Date.now();
                }
            }
            break;
        }
    }
}