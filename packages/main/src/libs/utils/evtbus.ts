// src/main/evtbus.ts
import type { McpServerConfig } from "$types/index.js";
import type { Emitter } from "mitt";
import * as mittNS from "mitt";

/**
 * mitt 工厂函数的兼容导入。
 *
 * 背景：mitt 3.x 是 ESM-only，`export default function mitt`。
 * 在 `module: "CommonJS"` 且未开启 `esModuleInterop`（默认 false）的 tsconfig 下，
 * `import mitt from "mitt"` 会被解析为模块命名空间，触发 TS2349（不可调用）。
 * 这里通过访问 `.default` 并在缺失时回退到命名空间本身，保证任何配置下都能拿到工厂函数。
 *
 * 如果主进程 tsconfig 开启了 `"esModuleInterop": true`，
 * 这段兜底可简化为 `import mitt from "mitt";`。
 */
type MittFactory = <Events extends Record<string | symbol, unknown>>() => Emitter<Events>;

const mitt: MittFactory = (
    (mittNS as unknown as { default?: MittFactory }).default ?? mittNS
) as MittFactory;

/**
 * 主进程事件映射。
 * 与 renderer 通过 IPC bridge 桥接的事件保持同名同 payload；
 * 主进程独有事件继续在此追加。
 */
export type MainEvents = {
    // "embed-changed": { old: string | null, new: string | null };
    // "rerank-changed": { old: string | null, new: string | null };

    /**
     * 嵌入模型就绪：索引重建完成，当前生效的 embed_model 已可服务。
     *
     * `model` 用于消费方校验「就绪的是不是我等待的那一个」，
     * 避免旧模型延迟触发的 ready 事件被误判为本次切换完成。
     */
    "embedding:ready": { model: string };

    /**
     * 代码运行时引擎就绪。
     *
     * 语义：该引擎通过 `RuntimeResolver.assertReady` 或安装流程后，
     * 状态已写为 `ready`；工具层可安全调用 `assertReady` 获取
     * `ReadyRuntime`。
     *
     * payload 里的 `executablePath` 是该次就绪时观测到的主入口路径，
     * 消费方可以据此做"等待的是不是同一个入口"的强校验（与
     * `embedding:ready.model` 的设计意图一致）。
     */
    "code-runtime:ready": {
        engineId: string;
        executablePath: string;
        verifiedVersion?: string;
    };

    /**
     * 代码运行时引擎安装 / 验证失败。
     *
     * 触发点：`Pipeline.#handleError` 收敛到 `failed`（包括"回退系统运行时
     * 也失败"）；或者 `uninstallEngine` 写 `not_ready` 时（后者是
     * "用户主动卸载"，语义上是 `canceled` 不是 `failed`，见下）。
     */
    "code-runtime:failed": {
        engineId: string;
        message: string;
    };

    /**
     * 代码运行时引擎被取消 / 卸载。
     *
     * 触发点：`disableEngine`（用户停用 / 卸载前置），或安装过程中
     * `AbortSignal` 触发。消费方应视为"本次等待终止，不要重试"。
     */
    "code-runtime:canceled": {
        engineId: string;
        reason: string;
    };

    "config:mcpChanged": {
        mcpcfg: McpServerConfig[];
    };
};

export type MainEventName = keyof MainEvents;

class EventBus {
    private _emitter: Emitter<MainEvents> = mitt<MainEvents>();

    on<K extends keyof MainEvents>(event: K, handler: (payload: MainEvents[K]) => void) {
        this._emitter.on(event, handler);
    }

    once<K extends keyof MainEvents>(event: K, handler: (payload: MainEvents[K]) => void) {
        let called = false;
        const wrapped = (payload: MainEvents[K]) => {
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

    off<K extends keyof MainEvents>(event: K, handler: (payload: MainEvents[K]) => void) {
        this._emitter.off(event, handler);
    }

    offAll<K extends keyof MainEvents>(event: K) {
        this._emitter.off(event);
    }

    emit<K extends keyof MainEvents>(event: K, payload: MainEvents[K]) {
        this._emitter.emit(event, payload);
    }
}

/**
 * 主进程全局单例。
 * key 与 renderer 明确区分；globalThis 在主进程和渲染进程之间本来就不共享。
 */
const KEY = Symbol.for('unigen.main.evtbus');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const evtbus: EventBus = ((globalThis as any)[KEY] ??= new EventBus());

export type Evtbus = EventBus;

export default evtbus;