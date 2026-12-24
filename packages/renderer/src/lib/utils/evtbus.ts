// packages/renderer/src/lib/utils/evtbus.ts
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

export type Events = {
    "winstate": WindowEventPayload;
    "cfg:setall": AppConfig;
    "cfg:set": { name: string; value: unknown };
    "sys:usedark": boolean;
    "lang:changed": string;
    "im:targetChanged": { project: string | null, channel: ChannelType | null },
    "task_finished": { success: boolean; reason?: string; seq: number };
    "clarify": { uuid: string; question: string; mode?: string; options?: string[], sid?: string };
    "runcommand-end": { suc: boolean; seq: number };
    "runcommand-noty": { type: "not-command"; seq: number; msgId: string, sessId: string };
    "toast": { type: string; msg: string, from?: string };
    "recent:projects": RecentProject[];
    "kv-changed": { key: string; value: unknown };
    "pac-updated": { path?: string; };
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
    "switch-session": { state: "start" | "failed" };

    "task:update": TaskSnapshot;

    // ── 通道子系统 ─────────────────────────────────────────
    /** 通道运行时状态快照（含 loggedIn） */
    "channel:status": ChannelRuntimeInfo;
    "channel:qr": ChannelQrEvent;
    "channel:login": ChannelLoginEvent;
    "channel:error": ChannelErrorEvent;

    // ── 定时任务子系统 ─────────────────────────────────────
    /**
     * 主进程 croner 条目发生变化（CRUD / 自动停用 / once 触发后停用）。
     *
     * 只作为「数据可能已变」的轻量信号 —— 监听方应该重新调用
     * `cronerStore.refresh()` 才能拿到一致快照。payload 里的 id / ids
     * 只用于埋点 / 需要定向刷新时使用，当前页面只做全量 refresh。
     */
    "croner:changed": {
        reason: string;
        id?: string;
        ids?: string[];
    };
};

export type EventNameType = keyof Events;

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

const KEY = Symbol.for('unigen.renderer.evtbus');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const evtbus: EventBus = ((globalThis as any)[KEY] ??= new EventBus());

export type Evtbus = EventBus;

export default evtbus;