// packages/renderer/src/lib/utils/commands/config.svelte.ts
import type { AppConfig } from "@app/main/types";
import Logger from "electron-log/renderer";
import hotkeys from "hotkeys-js";
import { debounce } from "radashi";
import { toast } from "svelte-sonner";
import { api } from "../api";
import { commandCenter } from "./center";

// 记录 hotkeys-js 的默认 filter（输入框/可编辑区域内默认不触发）。
// beginRecording() 期间将 filter 替换为空操作以屏蔽所有全局热键，
// endRecording() 恢复。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const DEFAULT_HOTKEYS_FILTER: any = (hotkeys as any).filter;

// 同一 combo 的去重窗口（毫秒）：
// 用于拦截以下两条通道对同一物理按键的重复命中：
//   1) App.svelte 的 window 捕获阶段拦截（intercept() 中主动调用 trigger）
//   2) 主进程 before-input-event 转发（见 store/config.svelte.ts 的 setTimeout 10ms）
const TRIGGER_DEDUP_MS = 100;

// 录制刚结束后的"冷却期"（毫秒）：
// 主进程 before-input-event 的转发是异步的（setTimeout 10ms + IPC 往返）。
// 使用户按 Ctrl+W 完成绑定并立即 endRecording() 时，转发出队可能在
// #recording 已变为 false 后才到达，从而误触发刚绑定的热键。
// 此冷却期用于吞掉这段窗口内的转发出队，覆盖 10ms 定时器 + IPC 抖动。
const RECORDING_COOLDOWN_MS = 300;

export class KeybindConfig {
    #saveBindingsDebounced = debounce(
        { delay: 500 },
        async () => {
            await this.saveBindings();
        }
    );

    #keybindings: Record<string, string[]> = $state({});
    get keybindings() { return this.#keybindings }

    // 录制状态：true 期间 hotkeys-js 停止响应，且局部热键应自行跳过。
    #recording = $state(false);
    get isRecording() { return this.#recording }

    // 最近一次结束录制的时间戳。用于 trigger() 中判断"是否仍在录制余波期"，
    // 吞掉主进程转发对刚绑定组合键的迟到命中。非响应式（纯内部字段）。
    #lastEndRecordingAt = 0;

    // 单槽去重状态：只关心"最近一次被 trigger 的 combo 及其时间戳"。
    // 单槽结构不会累积/泄漏，无需定时清理。
    #lastTrigger: { combo: string; at: number } = { combo: '', at: 0 };

    onKeybindingUpdate(binding: AppConfig['keybindings']) {
        this.#keybindings = binding;
        this.resetAllBindings();
    }

    // 重置全部热键到当前 keybindings。
    private resetAllBindings() {
        hotkeys.unbind();
        for (const [cmdId, combos] of Object.entries(this.#keybindings)) {
            for (const combo of combos) this.registerHotkey(cmdId, combo);
        }
    }

    /**
     * 重置全部热键到主进程维护的默认方案。
     *
     * 这是敏感动作，不走 debounce：由主进程 RPC 同步落盘并广播 cfg:set，
     * 成功后同步本地绑定，避免应用崩溃时丢失重置结果。
     */
    async resetToDefaults(): Promise<void> {
        try {
            const defaults = await api().config.resetKeybindings();
            this.onKeybindingUpdate(defaults);
        } catch (err) {
            const resetError = err instanceof Error ? err.message : String(err);
            Logger.error('[ConfigStore] resetToDefaults() failed', err);
            toast.error(resetError);
        }
    }

    /**
     * 获取主进程维护的默认快捷键方案。
     * 返回值是深拷贝，调用方可以安全展示或比较。
     */
    async getDefaultBindings(): Promise<Record<string, string[]>> {
        return api().config.getDefaultKeybindings();
    }

    /**
     * 进入录制模式。
     * 1. 屏蔽 hotkeys-js（通过 filter 短路），避免用户按下待绑定组合键时误触已有命令；
     * 2. 通过 isRecording 让局部热键宿主（ChatInput / CommandPaletteBar 等）自行跳过；
     * 3. trigger() 内置录制态判断，拒绝一切主动触发；
     * 4. 重置 #lastEndRecordingAt，避免上一次录制的冷却期影响本次绑定。
     */
    beginRecording() {
        if (this.#recording) return;
        this.#recording = true;
        this.#lastEndRecordingAt = 0;
        if (typeof window === 'undefined') return;
        hotkeys.filter = () => false;
    }

    /**
     * 退出录制模式，恢复 hotkeys-js 响应。
     *
     * 记录结束时间戳，开启 RECORDING_COOLDOWN_MS 冷却期：
     * 用于吞掉主进程异步转发对"刚绑定组合键"的迟到命中（详见 trigger()）。
     */
    endRecording() {
        if (!this.#recording) return;
        this.#recording = false;
        this.#lastEndRecordingAt = Date.now();
        if (typeof window === 'undefined') return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (hotkeys as any).filter = DEFAULT_HOTKEYS_FILTER ?? (() => true);
    }

    private registerHotkey(cmdId: string, combo: string) {
        if (typeof window === "undefined") return;
        // 局部热键由宿主组件自行处理，不注册到 hotkeys-js。
        const cmd = commandCenter.get(cmdId);
        if (cmd?.local) return;
        try {
            hotkeys(combo, { scope: "all" }, (e: KeyboardEvent) => {
                e.preventDefault();
                commandCenter.execute(cmdId);
            });
        } catch {
            /* noop */
        }
    }

    private unregisterHotkey(combo: string) {
        if (typeof window === "undefined") return;
        try {
            hotkeys.unbind(combo);
        } catch {
            /* noop */
        }
    }

    private async saveBindings() {
        Logger.debug(`[ConfigStore] saveBindings() called, value=${this.#keybindings}`)
        try {
            await api().config.set({
                key: 'keybindings',
                value: this.#keybindings
            })
        } catch (err) {
            const saveRrror = err instanceof Error ? err.message : String(err)
            Logger.error('[ConfigStore] saveBindings() failed', err)
            toast.error(saveRrror);
        }
    }

    /**
     * 主动触发指定组合键绑定的命令。
     *
     * 返回 true 表示命中并触发了命令；false 表示未执行（录制中 / 冷却期 /
     * 去重窗口内 / combo 未绑定 / 命中的是 local 命令）。
     *
     * 拒绝触发的四类场景（顺序即优先级）：
     *   1) 录制态（beginRecording 至 endRecording 之间）——
     *      与 hotkeys-js 被 filter 屏蔽的语义一致，设置热键时不执行任何命令；
     *   2) 录制刚结束的冷却期（RECORDING_COOLDOWN_MS）——
     *      吞掉主进程异步转发对刚绑定组合键的迟到命中；
     *   3) 同一 combo 在 TRIGGER_DEDUP_MS 内的重复触发——
     *      避免 App.svelte 拦截与主进程转发对同一物理按键的双重命中；
     *   4) 命中的是 local 命令——
     *      其实际触发点在宿主组件（如 ChatInput 的 textarea keydown），
     *      handler 只是占位 noop，不应由中心调用。
     *
     * 兼容 cmdOrCtrl 语义：Mac 上 `command+x` 也能命中 `ctrl+x` 绑定，
     * 反之亦然（主进程控制类热键默认值即为 ctrl+*）。
     */
    trigger(combo: string): boolean {
        // 1) 录制中：静默返回，不执行任何命令。
        if (this.#recording) return false;

        // 2) 录制刚结束的冷却期：吞掉主进程异步转发的迟到命中。
        if (
            this.#lastEndRecordingAt > 0 &&
            Date.now() - this.#lastEndRecordingAt < RECORDING_COOLDOWN_MS
        ) {
            return false;
        }

        if (!combo) return false;

        // 3) 单槽去重：同一物理按键经由两条通道命中时，仅执行一次。
        const now = Date.now();
        if (
            this.#lastTrigger.combo === combo &&
            now - this.#lastTrigger.at < TRIGGER_DEDUP_MS
        ) {
            return false;
        }

        // 4) 归一化 command+ ↔ ctrl+，兼容 cmdOrCtrl 语义。
        const candidates = [combo];
        if (combo.startsWith('command+')) {
            candidates.push('ctrl+' + combo.slice('command+'.length));
        } else if (combo.startsWith('ctrl+')) {
            candidates.push('command+' + combo.slice('ctrl+'.length));
        }

        for (const candidate of candidates) {
            const cmdId = this.findCommandByHotkey(candidate);
            if (!cmdId) continue;
            const cmd = commandCenter.get(cmdId);
            // local 命令的实际触发点在宿主组件，handler 为占位 noop；跳过。
            if (!cmd || cmd.local) continue;
            void commandCenter.execute(cmdId);
            this.#lastTrigger = { combo, at: now };
            return true;
        }
        return false;
    }

    addBinding(cmdId: string, combo: string) {
        const current = this.#keybindings[cmdId] ?? [];

        if (!current.includes(combo)) {
            this.#keybindings = { ...this.#keybindings, [cmdId]: [...current, combo] };
        }
        this.registerHotkey(cmdId, combo);
        this.#saveBindingsDebounced();
    }

    findCommandByHotkey(combo: string): string | null {
        for (const [cmdId, combos] of Object.entries(this.#keybindings)) {
            if (combos.includes(combo)) return cmdId;
        }
        return null;
    }

    // 返回指定命令的热键(字符串，非数组)，用于下拉列表展示。
    getHotkeyForCommand(cmd: string): string | null {
        const combos = this.#keybindings[cmd]
        if (Array.isArray(combos)) {
            return combos.join(',')
        }
        return null
    }

    removeBinding(cmdId: string, combo: string) {
        const current = this.#keybindings[cmdId] ?? [];
        const updated = current.filter((c) => c !== combo);
        if (updated.length > 0) {
            this.#keybindings = { ...this.#keybindings, [cmdId]: updated };
        } else {
            const rest = { ...this.#keybindings };
            delete rest[cmdId];
            this.#keybindings = rest;
        }
        this.unregisterHotkey(combo);
        this.#saveBindingsDebounced();
    }
}