// evtbus.ts
import type {
    AppConfig,
    ChannelErrorEvent,
    ChannelLoginEvent,
    ChannelQrEvent,
    ChannelRuntimeInfo,
    ChannelType,
    IndexStatusSnapshot,
    McpProcessBroadcastPayload,
    McpServiceBroadcastPayload,
    RecentProject,
    TaskSnapshot,
    WindowEventPayload,
} from "@app/main/types";
import mitt, { type Emitter } from "mitt";

/**
 * 1. 在这里定义你的事件映射类型
 *  key: 事件名（推荐用命名空间，如 "user:login"）
 *  value: 该事件对应的 payload 类型（void 表示无参数）
 *
 * 关于任务进度：
 *   长时任务的进度统一走 "task:update"（payload 为一份 TaskSnapshot，
 *   通过 `id` 字段区分不同任务）。renderer 侧由 TaskProgressStore 消化，
 *   组件不直接订阅事件，读 store 即可。
 */
export type Events = {
    "winstate": WindowEventPayload;
    "cfg:setall": AppConfig;
    "cfg:set": { name: string; value: unknown };
    "sys:usedark": boolean; // 更改了操作系统的深色/浅色模式。
    "lang:changed": string; // 更新了语言设置。
    "im:targetChanged": { project: string | null, channel: ChannelType | null },
    "task_finished": { success: boolean; reason?: string; seq: number }; // 任务结束，启动时间。
    "clarify": { uuid: string; question: string; mode?: string; options?: string[], sid?: string }; // 请求用户澄清,在projectStore处理。
    "runcommand-end": { suc: boolean; seq: number };
    "runcommand-noty": { type: "not-command"; seq: number; msgId: string, sessId: string }; // 指示指定的用户消息，被识别为非命令，按照普通消息处理之。
    "toast": { type: string; msg: string, from?: string }; // 显示toast消息
    "recent:projects": RecentProject[];
    "kv-changed": { key: string; value: unknown };
    "pac-updated": { path?: string; }; // 当pac刷新时通知，path为空指示当前的主办事流程。有值时，指示全局命令(如果有前缀prj:指示项目级命令)。
    "search:index-status": IndexStatusSnapshot;
    "mcp-service": McpServiceBroadcastPayload,
    "mcp-process": McpProcessBroadcastPayload,
    "before-input-evt": {
        key: string;
        ctrlKey: boolean;
        metaKey: boolean;
        shiftKey: boolean;
        altKey: boolean;
    };
    "switch-session": { state: "start" | "failed" }; // 切换session.

    // ── 通用任务进度 ─────────────────────────────────────────
    /** 任意长时任务（启动 / 下载 / 安装 / 同步...）的最新快照 */
    "task:update": TaskSnapshot;

    // ── 通道子系统（主进程 broadcast → 渲染进程 evtbus） ─────
    /** 通道运行时状态快照 */
    "channel:status": ChannelRuntimeInfo;
    /** 二维码已生成 */
    "channel:qr": ChannelQrEvent;
    /** 登录状态流转（scanned / expired / need-code / authenticated） */
    "channel:login": ChannelLoginEvent;
    /** 通道错误 */
    "channel:error": ChannelErrorEvent;
};

export type EventNameType = keyof Events;

/**
 * 2. 内部包装类：封装底层 mitt 的操作
 */
class EventBus {
    private _emitter: Emitter<Events> = mitt<Events>();

    on<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void) {
        this._emitter.on(event, handler);
    }

    once<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void) {
        let called = false;
        const wrapped = (payload: Events[K]) => {
            if (called) return;
            called = true;
            try {
                handler(payload);
            } finally {
                this._emitter.off(event, wrapped);
            }
        };
        this._emitter.on(event, wrapped);
    }

    off<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void) {
        this._emitter.off(event, handler);
    }

    offAll<K extends keyof Events>(event: K) {
        this._emitter.off(event);
    }

    emit<K extends keyof Events>(event: K, payload: Events[K]) {
        this._emitter.emit(event, payload);
    }
}

/**
 * 3. 基于 Symbol.for 的全局单例挂载
 */
const KEY = Symbol.for('unigen.renderer.evtbus');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const evtbus: EventBus = ((globalThis as any)[KEY] ??= new EventBus());

export type Evtbus = EventBus;

export default evtbus;