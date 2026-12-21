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