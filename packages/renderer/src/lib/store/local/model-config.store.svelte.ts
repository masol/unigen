// packages/renderer/src/lib/store/local/model-config.store.svelte.ts
import type { SectionId } from '$lib/components/leftside/model-config/model-config.types';
import { safeApi } from '$lib/utils/api';
import { hooks } from "$lib/utils/hook";
import type { ReasoningLevel } from '@app/main/types';
import type { ResolvedSettings } from '../../../../../main/src/types/blueprint/settings';

const KeyName = "chat_settings";
const SAVE_DEBOUNCE_MS = 500;

const REASONING_LEVELS: readonly ReasoningLevel[] = [
    'provider-default',
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function asPositiveInt(value: unknown): number | null {
    return typeof value === 'number' && Number.isInteger(value) && value > 0
        ? value
        : null;
}

function asNonNegativeNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? value
        : null;
}

function asReasoningLevel(value: unknown): ReasoningLevel | null {
    return typeof value === 'string' &&
        REASONING_LEVELS.includes(value as ReasoningLevel)
        ? (value as ReasoningLevel)
        : null;
}

/**
 * 读取历史消息配置。
 * 语义对齐 ResolvedSettingsSchema.history：
 *   -1   → 全部历史
 *    0   → 禁用
 *    N>0 → 最近 N 条
 * 其它值（含 null / 非整数 / <-1）视为“未覆盖”。
 */
function readHistoryValue(value: unknown): number | null {
    return typeof value === 'number' && Number.isInteger(value) && value >= -1
        ? value
        : null;
}

function readUserSelModel(value: unknown): {
    enabled: boolean;
    default: string;
    map: Record<string, string>;
} {
    if (typeof value === 'string') {
        return { enabled: value.length > 0, default: value, map: {} };
    }

    if (isRecord(value)) {
        const map: Record<string, string> = {};
        let defaultModel = '';

        for (const [key, entry] of Object.entries(value)) {
            if (typeof entry !== 'string' || !entry) continue;

            if (key === 'default') {
                defaultModel = entry;
            } else {
                map[key] = entry;
            }
        }

        return {
            enabled: defaultModel.length > 0 || Object.keys(map).length > 0,
            default: defaultModel,
            map,
        };
    }

    return { enabled: false, default: '', map: {} };
}

function readTimeoutTotalMs(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value;
    }

    if (
        isRecord(value) &&
        typeof value.totalMs === 'number' &&
        Number.isFinite(value.totalMs) &&
        value.totalMs > 0
    ) {
        return value.totalMs;
    }

    return null;
}

function toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * ModelConfigStore
 *
 * 左侧栏「模型请求设置」面板的唯一真源。
 *
 * 设计约束（本轮重构 + 后续维护）：
 *
 *  1) 所有可写字段均为 `#private + $state`，外部只能通过 getter 读；
 *  2) 所有写操作必须走 public 的 `setX()` 方法，且每个 `setX()` 内部
 *     **必须** 调用 `this.scheduleSave()`（否则内存 state 会变、UI 会变，
 *     但 payload 不会落盘——这正是本次 bug 的根因）；
 *  3) 内部加载路径（`loadRequire` / `loadSettings` / `resetAllInternal`）
 *     直接写私有字段，避免加载中触发保存；
 *  4) `payload` / `overrideCount` / `isDirty` 为派生只读；
 *  5) `flush()` 用于"依赖此配置前确保已落盘"的场景。
 *
 * ── 强约束（CI 由 ESLint 规则保证）────────────────────────────────────────────────
 *
 * 因为 store 之外的组件已经完全走 setter，不再为每次 payload 变化兜底调用
 * `scheduleSave()`，所以"每个 setter 都调 scheduleSave"这条不变量必须由 lint
 * 保证。把下面这条规则加入 ESLint 配置（legacy `.eslintrc` 与 flat
 * `eslint.config.js` 均可，rule body 相同）：
 *
 *     // ESLint 内置规则
 *     "no-restricted-syntax": [
 *       "error",
 *       {
 *         "selector":
 *           "MethodDefinition[kind='method'][key.name=/^set[A-Z]/] > FunctionExpression:not(:has(CallExpression[callee.property.name='scheduleSave']):has(CallExpression[callee.property.name='flush']))",
 *         "message":
 *           "Public setter must call this.scheduleSave() (or flush()) to persist changes. See ModelConfigStore invariant #2."
 *       }
 *     ]
 *
 * 细节说明：
 *   - 选择器只匹配命名空间内 `setX(...)` 形式的 public 方法（`/^set[A-Z]/`），
 *     `resetAll()` / `flush()` 这类不以此命名的保持自由；
 *   - `:not(:has(...scheduleSave))` 的语义是：只要方法体内（任何深度）出现
 *     `xxx.scheduleSave(...)` 调用即视为合规——包含 `if (v) scheduleSave()`、
 *     `try { ... } finally { scheduleSave() }` 等任意控制流；
 *   - 若后续引入 `#apply()` 之类的包装 helper 来合并 mutation + save，则把规则
 *     里的 `scheduleSave` 换成 `apply`，或改为 `:matches(scheduleSave,apply)`；
 *   - 目前 setter 内全部走直接 `this.scheduleSave()`，规则 zero-false-positive。
 */
class ModelConfigStore {
    /* ── 基础 ── */
    #maxSteps = $state<number | null>(null);
    #streaming = $state<boolean | null>(null);
    #reasoning = $state<ReasoningLevel | null>(null);

    /* ── 历史消息（-1 全部 / 0 禁用 / N>0 最近 N 条） ── */
    #history = $state<number | null>(null);

    /* ── 模型选择 ── */
    #userSelModelEnabled = $state(false);
    #userSelModelDefault = $state('');
    #userSelModelMap = $state<Record<string, string>>({});
    #requireModelEntries = $state<string[]>([]);

    /* ── 采样与输出 ── */
    #temperature = $state<number | null>(null);
    #maxOutputTokens = $state<number | null>(null);

    /* ── 工具与超时 ── */
    #toolCallConcurrency = $state<number | null>(null);
    #strict = $state<boolean | null>(null);
    #timeoutTotalMs = $state<number | null>(null);

    /* ── 异步状态 ── */
    #isLoading = $state(true);
    #isSaving = $state(false);
    #saveError = $state<string | null>(null);
    #lastSavedAt = $state<number | null>(null);

    /* ── 只读访问器 ── */
    get maxSteps() { return this.#maxSteps; }
    get streaming() { return this.#streaming; }
    get reasoning() { return this.#reasoning; }
    get history() { return this.#history; }

    get userSelModelEnabled() { return this.#userSelModelEnabled; }
    get userSelModelDefault() { return this.#userSelModelDefault; }
    /**
     * 注意：返回的是响应式代理对象。
     * 外部只应读取；修改请务必走 `setUserSelModelMapEntry()`，
     * 否则不会触发 `scheduleSave()`。
     */
    get userSelModelMap() { return this.#userSelModelMap; }
    get requireModelEntries() { return this.#requireModelEntries; }

    get temperature() { return this.#temperature; }
    get maxOutputTokens() { return this.#maxOutputTokens; }
    get toolCallConcurrency() { return this.#toolCallConcurrency; }
    get strict() { return this.#strict; }
    get timeoutTotalMs() { return this.#timeoutTotalMs; }

    get isLoading() { return this.#isLoading; }
    get isSaving() { return this.#isSaving; }
    get saveError() { return this.#saveError; }
    get lastSavedAt() { return this.#lastSavedAt; }

    private saveTimer: ReturnType<typeof setTimeout> | null = null;
    private lastSavedPayload = '';

    constructor() {
        hooks.hook("project:loaded", async () => {
            // 先加载 requireModel 列表，再读取设置，避免 payload 在两者之间抖动。
            await this.loadRequire();
            await this.loadSettings();
        });
    }

    private async loadRequire() {
        try {
            this.#requireModelEntries = await safeApi().project.getReqModels();
        } catch {
            // 失败时降级为空数组，保证 loadSettings 一定能执行；
            // 否则 isLoading 会永久为 true，后续所有保存都会被静默吞掉。
            this.#requireModelEntries = [];
        }
    }

    private async loadSettings() {
        this.#isLoading = true;
        this.#saveError = null;

        let loaded = false;

        try {
            const raw: unknown = await safeApi().project.get(KeyName);
            const setting = isRecord(raw) ? raw : {};

            this.resetAllInternal();

            this.#maxSteps = asPositiveInt(setting.maxSteps);
            this.#streaming = asBoolean(setting.streaming);
            this.#reasoning = asReasoningLevel(setting.reasoning);
            this.#history = readHistoryValue(setting.history);

            const model = readUserSelModel(setting.userSelModel);
            this.#userSelModelEnabled = model.enabled;
            this.#userSelModelDefault = model.default;
            this.#userSelModelMap = model.map;

            this.#temperature = asNonNegativeNumber(setting.temperature);
            this.#maxOutputTokens = asPositiveInt(setting.maxOutputTokens);
            this.#toolCallConcurrency = asPositiveInt(
                setting.toolCallConcurrency,
            );
            this.#strict = asBoolean(setting.strict);
            this.#timeoutTotalMs = readTimeoutTotalMs(setting.timeout);

            this.lastSavedPayload = JSON.stringify(this.payload);
            loaded = true;
        } catch (error) {
            this.#saveError = toErrorMessage(error);
        } finally {
            // 加载失败时不要让初始默认值触发一次覆盖保存。
            if (!loaded) {
                this.lastSavedPayload = JSON.stringify(this.payload);
            }

            this.#isLoading = false;
        }
    }

    private async saveSettings() {
        if (this.#isLoading) return;

        const payload = this.payload as Partial<ResolvedSettings>;
        const serialized = JSON.stringify(payload);

        if (serialized === this.lastSavedPayload) return;

        this.#isSaving = true;
        this.#saveError = null;

        let saved = false;

        try {
            await safeApi().project.set({
                key: KeyName,
                value: payload,
            });

            this.lastSavedPayload = serialized;
            this.#lastSavedAt = Date.now();
            saved = true;
        } catch (error) {
            this.#saveError = toErrorMessage(error);
        } finally {
            this.#isSaving = false;

            // 保存期间如果又发生变化，成功后再补一次保存；失败则不自动重试。
            if (
                saved &&
                JSON.stringify(this.payload) !== this.lastSavedPayload
            ) {
                this.scheduleSave();
            }
        }
    }

    private scheduleSave(delayMs = SAVE_DEBOUNCE_MS): void {
        if (this.#isLoading) return;

        if (this.saveTimer) clearTimeout(this.saveTimer);

        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            void this.saveSettings();
        }, delayMs);
    }

    /**
     * 立即落盘。
     * - 若存在 debounce timer，取消它并立刻执行保存；
     * - 若 payload 与上次已保存内容一致，`saveSettings()` 内部会直接返回（no-op）。
     *
     * 用法：任何依赖当前配置的异步流程（如发起推理请求）之前，
     * 先 `await modelConfigStore.flush()` 保证读到的就是最新落盘值。
     */
    isSchedule(): boolean {
        return !!this.saveTimer;
    }
    async flush(): Promise<void> {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
            await this.saveSettings();
        }
    }

    /* ── 覆盖计数：与 UI 开关状态同源，按分组汇总 ── */
    readonly overrideCountBySection: Record<SectionId, number> = $derived({
        model:
            (this.#userSelModelEnabled ? 1 : 0) +
            (this.#reasoning !== null ? 1 : 0),
        basic:
            (this.#maxSteps !== null ? 1 : 0) +
            (this.#streaming !== null ? 1 : 0) +
            (this.#history !== null ? 1 : 0),
        sampling:
            (this.#temperature !== null ? 1 : 0) +
            (this.#maxOutputTokens !== null ? 1 : 0),
        tools:
            (this.#toolCallConcurrency !== null ? 1 : 0) +
            (this.#strict !== null ? 1 : 0) +
            (this.#timeoutTotalMs !== null ? 1 : 0),
    });

    readonly overrideCount = $derived(
        Object.values(this.overrideCountBySection).reduce((a, b) => a + b, 0),
    );

    readonly isDirty = $derived(this.overrideCount > 0);

    /* ── 载荷组装：只发送有值的覆盖项 ── */
    readonly payload = $derived.by((): Record<string, unknown> => {
        const s: Record<string, unknown> = {};
        if (this.#maxSteps !== null) s.maxSteps = this.#maxSteps;
        if (this.#streaming !== null) s.streaming = this.#streaming;
        if (this.#reasoning !== null) s.reasoning = this.#reasoning;
        if (this.#history !== null) s.history = this.#history;

        if (this.#userSelModelEnabled) {
            const defaultModel = this.#userSelModelDefault.trim();
            const map = Object.fromEntries(
                Object.entries(this.#userSelModelMap).filter(([, v]) => v),
            );

            if (this.#requireModelEntries.length === 0) {
                if (defaultModel) s.userSelModel = defaultModel;
            } else {
                const modelPayload: Record<string, string> = { ...map };

                if (defaultModel) {
                    modelPayload.default = defaultModel;
                }

                if (Object.keys(modelPayload).length > 0) {
                    s.userSelModel = modelPayload;
                }
            }
        }

        if (this.#temperature !== null) s.temperature = this.#temperature;
        if (this.#maxOutputTokens !== null)
            s.maxOutputTokens = this.#maxOutputTokens;
        if (this.#toolCallConcurrency !== null)
            s.toolCallConcurrency = this.#toolCallConcurrency;
        if (this.#strict !== null) s.strict = this.#strict;
        if (this.#timeoutTotalMs !== null)
            s.timeout = { totalMs: this.#timeoutTotalMs };

        return s;
    });

    /* ── reset ── */
    private resetAllInternal(): void {
        this.#maxSteps = null;
        this.#streaming = null;
        this.#reasoning = null;
        this.#history = null;
        this.#userSelModelEnabled = false;
        this.#userSelModelDefault = '';
        this.#userSelModelMap = {};
        this.#temperature = null;
        this.#maxOutputTokens = null;
        this.#toolCallConcurrency = null;
        this.#strict = null;
        this.#timeoutTotalMs = null;
    }

    /**
     * 外部主动重置：
     * 清空所有覆盖意图并写回（落盘一个空 payload，等价于"全部跟随默认"）。
     */
    resetAll(): void {
        this.resetAllInternal();
        this.scheduleSave();
    }

    /* ── 通用字段 setters（每个都必须调用 scheduleSave —— 见类顶注释） ── */
    setMaxSteps(value: number | null): void {
        this.#maxSteps = value;
        this.scheduleSave();
    }

    setStreaming(value: boolean | null): void {
        this.#streaming = value;
        this.scheduleSave();
    }

    setReasoning(value: ReasoningLevel | null): void {
        this.#reasoning = value;
        this.scheduleSave();
    }

    setHistory(value: number | null): void {
        this.#history = value;
        this.scheduleSave();
    }

    setTemperature(value: number | null): void {
        this.#temperature = value;
        this.scheduleSave();
    }

    setMaxOutputTokens(value: number | null): void {
        this.#maxOutputTokens = value;
        this.scheduleSave();
    }

    setToolCallConcurrency(value: number | null): void {
        this.#toolCallConcurrency = value;
        this.scheduleSave();
    }

    setStrict(value: boolean | null): void {
        this.#strict = value;
        this.scheduleSave();
    }

    setTimeoutTotalMs(value: number | null): void {
        this.#timeoutTotalMs = value;
        this.scheduleSave();
    }

    /* ── 模型选择 setters ── */
    setUserSelModelEnabled(enabled: boolean): void {
        this.#userSelModelEnabled = enabled;
        this.scheduleSave();
    }

    /**
     * 设默认模型。
     * 语义：非空值 → 自动开启覆盖（enabled = true）；
     *       空字符串 → 仅清空 default，不改变 enabled（保持原语义）。
     */
    setUserSelModelDefault(value: string): void {
        this.#userSelModelDefault = value;
        if (value) {
            this.#userSelModelEnabled = true;
        }
        this.scheduleSave();
    }

    /**
     * 设/清某个 requireModel 条目的模型。
     * 语义：非空值 → 写入 map 并自动开启覆盖；
     *       空字符串 → 从 map 删除该条目（不改变 enabled）。
     */
    setUserSelModelMapEntry(entry: string, value: string): void {
        if (value) {
            this.#userSelModelMap = {
                ...this.#userSelModelMap,
                [entry]: value,
            };
            this.#userSelModelEnabled = true;
        } else {
            const next = { ...this.#userSelModelMap };
            delete next[entry];
            this.#userSelModelMap = next;
        }
        this.scheduleSave();
    }
}

const KEY = Symbol.for('unigen.renderer.modelConfigStore');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const modelConfigStore: ModelConfigStore = ((globalThis as any)[KEY] ??=
    new ModelConfigStore());