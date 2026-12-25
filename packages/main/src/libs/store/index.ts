// packages/main/src/libs/store/index.ts
// electron/store/configStore.ts
import { getCurrentProject } from '$libs/utils/api/index.js';
import evtbus from '$libs/utils/evtbus.js';
import { broadcast } from '$libs/utils/rpcevt.js';
import type { ITelemetryService } from '$libs/utils/telemetry/telemetry.interface.js';
import type { AppConfig } from '$types/appconfig.js';
import type { Model, Provider } from '$types/index.js';
import type { ChannelConfig, ChannelType } from '$types/shared/channels.js';
import type { McpServerConfig } from '$types/shared/mcp.js';
import { app } from 'electron';
import Store from 'electron-store';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { isEqual } from 'radashi';
import { z } from 'zod';
import { configSchema } from './schema.js';

let cachedZodSchema: z.ZodType | null = null;
let zodSchemaInitAttempted = false;

/**
 * 将 JSON Schema 转换为 Zod schema。
 * z.fromJSONSchema() 在 Zod v4 中仍标记为实验性 API，
 * 因此这里做一次 try-catch 兜底，避免转换失败导致启动崩溃。
 */
function getZodConfigSchema(): z.ZodType | undefined {
    if (!zodSchemaInitAttempted) {
        zodSchemaInitAttempted = true;
        try {
            // configSchema 是 electron-store 的 JSON Schema，z.fromJSONSchema 接受纯 JSON Schema 对象
            cachedZodSchema = z.fromJSONSchema(configSchema);
        } catch (error) {
            console.error(
                '[Config] 无法将 JSON Schema 转换为 Zod schema，将回退到保守模式（不做字段级清洗）。',
                error,
            );
        }
    }
    return cachedZodSchema ?? undefined;
}

/**
 * 从转换后的 Zod schema 中提取字段级 shape。
 * 仅当转换结果是一个 ZodObject 时才可用。
 */
function getConfigShape(): Record<string, z.ZodTypeAny> | undefined {
    const zodSchema = getZodConfigSchema();
    if (zodSchema instanceof z.ZodObject) {
        return zodSchema.shape as Record<string, z.ZodTypeAny>;
    }
    return undefined;
}

/**
 * 用 zod 逐字段校验原始配置，只保留通过校验的字段。
 * 校验失败的字段会被丢弃并记录日志，其余字段完整保留。
 * 若 Zod schema 转换失败（无法获取 shape），则保守地返回原始数据不做清洗。
 */
function sanitizeRawConfig(raw: unknown): { data: Partial<AppConfig>; changed: boolean } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { data: {}, changed: true };
    }

    const shape = getConfigShape();
    const zodSchema = getZodConfigSchema();

    if (!shape) {
        if (zodSchema) {
            const parsed = zodSchema.safeParse(raw);
            if (parsed.success) {
                return {
                    data: parsed.data as Partial<AppConfig>,
                    changed: !isEqual(parsed.data, raw),
                };
            }
            console.warn('[Config] Zod schema 整体校验失败，保留原始数据并回退默认值。', parsed.error);
            return { data: {}, changed: true };
        }
        // 连 Zod schema 都没有，保守保留原始数据
        console.warn('[Config] 未获取到可用的 Zod schema，跳过字段级清洗。');
        return { data: raw as Partial<AppConfig>, changed: false };
    }

    const record = raw as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let changed = false;

    for (const key of Object.keys(record)) {
        if (!(key in shape)) {
            changed = true;
            console.warn(`[Config] 未知配置字段 "${key}"，已丢弃。`);
        }
    }

    for (const [key, fieldSchema] of Object.entries(shape)) {
        const value = record[key];
        if (value === undefined) continue;

        const parsed = fieldSchema.safeParse(value);
        if (parsed.success) {
            out[key] = parsed.data;
            if (!isEqual(parsed.data, value)) changed = true;
        } else {
            changed = true;
            console.warn(
                `[Config] 字段 "${key}" 校验失败，已丢弃，将回退到默认值。`,
                parsed.error,
            );
        }
    }

    return { data: out as Partial<AppConfig>, changed };
}

/**
 * 从 Zod schema 中提取字段级默认值。
 * 仅用于替代 electron-store schema 被移除后丢失的 schema 默认值能力。
 * 依赖 z.fromJSONSchema() 将 JSON Schema 的 default 映射为 Zod 的 .default()。
 */
function buildSchemaDefaults(): Partial<AppConfig> {
    const shape = getConfigShape();
    const zodSchema = getZodConfigSchema();

    if (!shape) {
        if (zodSchema) {
            const parsed = zodSchema.safeParse({});
            return parsed.success ? (parsed.data as Partial<AppConfig>) : {};
        }
        return {};
    }

    const out: Record<string, unknown> = {};
    for (const [key, fieldSchema] of Object.entries(shape)) {
        const parsed = fieldSchema.safeParse(undefined);
        if (parsed.success && parsed.data !== undefined) {
            out[key] = parsed.data;
        }
    }
    return out as Partial<AppConfig>;
}

/**
 * 构造 electron-store 之前先读取并清洗配置文件。
 * 这样 electron-store 不再需要 schema / clearInvalidConfig，
 * 也就不会因为个别字段非法而把整个配置清空。
 */
function prepareConfigFile(): Partial<AppConfig> {
    const configPath = join(app.getPath('userData'), 'config.json');
    if (!existsSync(configPath)) return {};

    let rawText: string;
    try {
        rawText = readFileSync(configPath, 'utf-8');
    } catch (error) {
        console.warn('[Config] 读取配置文件失败，回退到默认值。', error);
        return {};
    }

    let raw: unknown;
    try {
        raw = JSON.parse(rawText);
    } catch (error) {
        const backupPath = `${configPath}.corrupt-${Date.now()}.bak`;
        try {
            writeFileSync(backupPath, rawText, 'utf-8');
            writeFileSync(configPath, JSON.stringify({}), 'utf-8');
            console.warn(
                `[Config] 配置文件不是合法 JSON，已备份到 ${backupPath} 并重置。`,
                error,
            );
        } catch (writeError) {
            console.warn('[Config] 备份/重置损坏配置文件失败。', writeError);
        }
        return {};
    }

    const { data, changed } = sanitizeRawConfig(raw);
    if (changed) {
        const backupPath = `${configPath}.backup-${Date.now()}.bak`;
        try {
            writeFileSync(backupPath, rawText, 'utf-8');
            writeFileSync(configPath, JSON.stringify(data, null, 2), 'utf-8');
            console.warn(`[Config] 已丢弃无效配置字段，原始文件备份到 ${backupPath}。`);
        } catch (writeError) {
            console.warn('[Config] 写回清洗后的配置文件失败。', writeError);
        }
    }
    return data;
}

/**
 * 首次运行时应用的默认快捷键方案。
 *
 * 设计原则：
 * - 只包含在 showDevUI=false 时仍然有意义的命令；
 *   Developer / devOnly 命令（右侧栏、下侧栏、DAG、蓝图、日志、刷新等）
 *   **不** 绑定任何热键，避免对普通用户产生干扰。
 * - 使用 `ctrl+` 前缀的通用组合，与 hotkeys-js 命名兼容（`return`/`plus` 等）。
 * - 是否写入仅在 `keybindings` 为 undefined 时发生（见 ensureDefaultKeybindings）；
 *   用户后续自定义或重置，不会在每次启动时被无条件覆盖。
 */
const DEFAULT_KEYBINDINGS: Record<string, string[]> = {
    // 顶部命令面板（CommandPaletteBar 内部消费，local 命令）
    'header.commandPalette': ['ctrl+p', 'ctrl+shift+p'],
    // 聊天发送（ChatInput 内部消费，local 命令）
    'chat.send': ['ctrl+return'],
    "chat.newsession": ["ctrl+n"],
    "chat.begin": ["ctrl+b"],
    // 当前会话内搜索（Workbench / ChatMessageList 内部消费，local 命令）
    "chat.search": ["ctrl+f"],
    // 主题循环切换
    'appearance.toggleDarkMode': ['ctrl+shift+l'],
    'appearance.showSession': ['ctrl+e'],
    'appearance.showModelConfig': ['ctrl+m'],
    'appearance.showPacEditor': ['ctrl+w'],
    // 回到工作台
    'navigation.home': ['ctrl+d'],
    // 项目操作
    'project.open': ['ctrl+shift+o'],
    'project.create': ['ctrl+shift+n'],
};

function cloneKeybindings(
    bindings: Record<string, string[]>,
): Record<string, string[]> {
    return Object.fromEntries(
        Object.entries(bindings).map(([commandId, combos]) => [
            commandId,
            [...combos],
        ]),
    );
}

/**
 * 动态默认值：依赖运行时环境（如 userData 路径），
 * 在 ConfigService 构造时计算一次并落盘，之后读取直接使用。
 */
function buildDynamicDefaults(): Partial<AppConfig> {
    return {
        task_dir: join(app.getPath('userData'), 'user_tasks'),
        model_dir: join(app.getPath('userData'), 'models'),
    } as Partial<AppConfig>;
}

/** 判断一个值是否为空（undefined / null / 空白字符串） */
function isEmptyValue(v: unknown): boolean {
    return (
        v === undefined ||
        v === null ||
        (typeof v === 'string' && v.trim() === '')
    );
}

class ConfigService {
    private store: Store<AppConfig>;

    // 只为ITelemetryService服务，用于解耦循环依赖。
    oTel: ITelemetryService | null = null;

    constructor(store: Store<AppConfig>) {
        this.store = store;

        // 确保如果磁盘上的物理文件遭遇人为损坏（如变成了空文件或非法 JSON），
        // 也能在初始化时立即重置并生成一个干净、合规的默认 JSON 配置文件。
        try {
            if (!this.store.store || typeof this.store.store !== 'object') {
                this.store.clear();
            }
        } catch {
            this.store.clear();
        }

        // 初始化后检查一次动态默认值：为空则补上并落盘。
        this.ensureDynamicDefaults();
        // 初始化后检查一次快捷键默认值：为空则补上并落盘。
        this.ensureDefaultKeybindings();
    }

    /**
     * 将当前计算出的动态默认值写入 store（仅当 store 中该值为空时）。
     */
    private ensureDynamicDefaults(): void {
        const dynamic = buildDynamicDefaults();
        for (const [key, value] of Object.entries(dynamic)) {
            if (value === undefined) continue;
            const current = this.store.get(key as keyof AppConfig);
            if (isEmptyValue(current)) {
                this.store.set(key as keyof AppConfig, value as AppConfig[keyof AppConfig]);
            }
        }
    }

    /**
     * 若 `keybindings` 尚未存在（undefined / null），写入一套默认方案。
     *
     * 注意：
     * - 依赖 `configSchema` 中 `keybindings` **不设置 `default`**，
     *   否则默认值会被提前写入，导致该方法永远不会生效。
     * - 用户显式自定义或重置后，不会再次被无条件覆盖。
     */
    private ensureDefaultKeybindings(): void {
        const current = this.store.get('keybindings');
        if (current === undefined || current === null) {
            this.store.set('keybindings', cloneKeybindings(DEFAULT_KEYBINDINGS));
        }
    }

    /**
     * 获取默认快捷键方案的深拷贝。
     * 返回副本而不是内部常量，避免调用方意外修改默认值。
     */
    getDefaultKeybindings(): Record<string, string[]> {
        return cloneKeybindings(DEFAULT_KEYBINDINGS);
    }

    /**
     * 将快捷键重置为默认方案。
     * 通过统一 `set('keybindings', ...)` 路径落盘并广播 `cfg:set`。
     * 返回重置后的绑定，便于 RPC 调用方同步本地状态。
     */
    resetKeybindingsToDefaults(): Record<string, string[]> {
        const defaults = this.getDefaultKeybindings();
        this.set('keybindings', defaults);
        return defaults;
    }

    private getFieldSchema(key: keyof AppConfig): z.ZodTypeAny | undefined {
        const shape = getConfigShape();
        return shape?.[key as string];
    }

    private assertFieldValid<K extends keyof AppConfig>(
        key: K,
        value: AppConfig[K],
    ): void {
        const fieldSchema = this.getFieldSchema(key);
        if (!fieldSchema) return;

        const parsed = fieldSchema.safeParse(value);
        if (!parsed.success) {
            throw parsed.error;
        }
    }

    /**
     * 获取整个配置对象
     * 内部会自动融合 schema 中定义的所有最新默认值
     */
    getAll(): Readonly<AppConfig> {
        return this.store.store;
    }

    /**
     * 覆盖重写整个配置
     * 如果配置不符合 schema 规范，会直接向外抛出异常
     */
    setAll(config: AppConfig): void {
        const zodSchema = getZodConfigSchema();
        if (zodSchema) {
            const parsed = zodSchema.safeParse(config);
            if (!parsed.success) {
                throw parsed.error;
            }
            config = parsed.data as AppConfig;
        }

        const mcpChanged = !isEqual(config.mcpServers, this.store.store.mcpServers);

        this.store.store = config;
        const prj = getCurrentProject();
        broadcast({
            name: 'cfg:setall',
            srcId: prj?.wid || -1,
            payload: config,
        });

        if (mcpChanged) {
            evtbus.emit("config:mcpChanged", { mcpcfg: config.mcpServers });
        }
    }

    /**
     * 通用获取配置项方法
     * 传入的 key 必须是 AppConfig 的键，返回值会自动推导为该键对应的类型
     */
    get<K extends keyof AppConfig>(key: K): Readonly<AppConfig[K]> {
        return this.store.get(key);
    }

    getProvider(providerId: string): Readonly<Provider> | undefined {
        const models = this.get("models");
        if (!models) {
            return;
        }
        return models.find(m => m.id == providerId);
    }

    /**
     * 按 providerId + modelId 查找模型定义。
     * 找不到时返回 undefined。
     */
    getModel(providerId: string, modelId: string): Readonly<Model> | undefined {
        const provider = this.getProvider(providerId);
        if (!provider) return undefined;
        return provider.models.find(m => m.id === modelId);
    }

    /**
     * 按 `providerId::modelId` 形式的引用（如 `openai::gpt-4o`）查找模型定义。
     * 该格式与 `AgentIdentity.model` / `state.modelInfo` 一致。
     * 找不到或引用格式非法时返回 undefined。
     */
    getModelByRef(modelRef: string | undefined): Readonly<Model> | undefined {
        if (!modelRef) return undefined;
        const sep = modelRef.indexOf("::");
        if (sep <= 0) return undefined;
        return this.getModel(modelRef.slice(0, sep), modelRef.slice(sep + 2));
    }

    getMcpServer(serverId: string): Readonly<McpServerConfig> | undefined {
        const servers = this.get('mcpServers');
        if (!servers) {
            return;
        }
        return servers.find(s => s.id === serverId);
    }

    /**
     * 按 id 新增或整体替换单个 MCP server。
     * 变更通过通用的 `set('mcpServers', ...)` 走统一广播路径（cfg:set）。
     */
    setMcpServer(config: McpServerConfig): void {
        const current = this.get('mcpServers') ?? [];
        const list = [...current];
        const index = list.findIndex(s => s.id === config.id);
        if (index >= 0) {
            list[index] = config;
        } else {
            list.push(config);
        }
        this.set('mcpServers', list);
    }

    /**
     * 按 id 移除单个 MCP server。
     * 变更通过通用的 `set('mcpServers', ...)` 走统一广播路径（cfg:set）。
     * 若指定 id 不存在则为 no-op。
     */
    removeMcpServer(serverId: string): void {
        const current = this.get('mcpServers') ?? [];
        if (!current.some(s => s.id === serverId)) {
            return;
        }
        const list = current.filter(s => s.id !== serverId);
        this.set('mcpServers', list);
    }

    /* ============================================================================
     * Channel 便捷方法（供设置页 / ChannelManager 使用）
     *
     * 与 MCP 系列同构：走 `get('channels')` / `set('channels', ...)` 统一路径，
     * 变更通过 `cfg:set` 广播到所有客户端。
     *
     * v4 语义：
     *   - 通道配置不再有 `enabled` 字段；`authenticated` 表示登录态；
     *   - 是否启动由「authenticated && 有效 agentDir」联合判定（见 Manager），
     *     本服务不参与启动判定；
     *   - 通道按 `type` 唯一标识（单实例模型）。
     * ========================================================================== */

    /**
     * 按 type 查找通道配置；不存在时返回 undefined。
     */
    getChannel(type: ChannelType): Readonly<ChannelConfig> | undefined {
        const channels = this.get('channels');
        if (!channels) return undefined;
        return channels.find(c => c.type === type);
    }

    /**
     * 按 type 新增或整体替换单个通道配置。
     * 变更通过 `set('channels', ...)` 走统一广播路径（cfg:set）。
     */
    setChannel(config: ChannelConfig): void {
        const current = this.get('channels') ?? [];
        const list = [...current];
        const index = list.findIndex(c => c.type === config.type);
        if (index >= 0) {
            list[index] = config;
        } else {
            list.push(config);
        }
        this.set('channels', list);
    }

    /**
     * 按 type 移除单个通道配置。若不存在则 no-op。
     */
    removeChannel(type: ChannelType): void {
        const current = this.get('channels') ?? [];
        if (!current.some(c => c.type === type)) {
            return;
        }
        const list = current.filter(c => c.type !== type);
        this.set('channels', list);
    }

    /* ============================================================================
     * Provider 便捷方法（供 requirement / 设置页等模块使用）
     *
     * 统一通过 `set('models', ...)` 走广播路径，避免各模块手写
     * `svc.get("models")` + 手动拼装后再 `svc.set(...)`。
     * 全部按“不可变更新”语义返回并写入新数组，不改动入参。
     * ========================================================================== */

    /**
     * 按 id 查找 provider 在列表中的下标；不存在时返回 -1。
     */
    private indexOfProvider(list: readonly Provider[], providerId: string): number {
        return list.findIndex(p => p.id === providerId);
    }

    /**
     * 按 id 启用 provider（将 `disabled` 置为 false）。
     *
     * - provider 不存在：no-op，返回 false；
     * - 已经启用：no-op，返回 true（幂等，不重写）；
     * - 成功启用：写入并返回 true。
     */
    enableProvider(providerId: string): boolean {
        const current = this.get("models") ?? [];
        const idx = this.indexOfProvider(current, providerId);
        if (idx < 0) return false;
        if (current[idx].disabled === false || current[idx].disabled === undefined) {
            return true;
        }
        const next = current.slice();
        next[idx] = { ...next[idx], disabled: false };
        this.set("models", next);
        return true;
    }

    /**
     * 按 id 部分更新 provider 字段（浅合并，`models` 也会被整体替换，
     * 如只需追加模型请使用 `upsertProviderModel`）。
     *
     * - provider 不存在：no-op，返回 false；
     * - 成功写入：返回 true。
     */
    patchProvider(providerId: string, patch: Partial<Omit<Provider, "id">>): boolean {
        const current = this.get("models") ?? [];
        const idx = this.indexOfProvider(current, providerId);
        if (idx < 0) return false;
        const next = current.slice();
        next[idx] = { ...next[idx], ...patch, id: current[idx].id };
        this.set("models", next);
        return true;
    }

    /**
     * 在指定 provider 上追加一个模型；若同 id 模型已存在则用新定义替换。
     *
     * - provider 不存在：no-op，返回 false；
     * - 成功写入：返回 true。
     */
    upsertProviderModel(providerId: string, model: Model): boolean {
        const current = this.get("models") ?? [];
        const idx = this.indexOfProvider(current, providerId);
        if (idx < 0) return false;
        const provider = current[idx];
        const modelIdx = provider.models.findIndex(m => m.id === model.id);
        let nextModels: Model[];
        if (modelIdx >= 0) {
            nextModels = provider.models.slice();
            nextModels[modelIdx] = model;
        } else {
            nextModels = [...provider.models, model];
        }
        const next = current.slice();
        next[idx] = { ...provider, models: nextModels };
        this.set("models", next);
        return true;
    }

    /**
     * 整体替换 `models` 列表（一次性批量应用候选 provider 快照）。
     *
     * 与 `set("models", list)` 等价，为 requirement 模块的
     * `nextProviderList` 提供语义化入口。
     */
    replaceProviders(list: readonly Provider[]): void {
        this.set("models", [...list]);
    }

    /**
     * 通用设置配置项方法
     * 传入的 key 必须是 AppConfig 的键，value 的类型会被严格约束为该键对应的类型
     * 不进行内部异常捕获，若 schema 校验失败，异常将直接向上抛出由外部处理
     */
    set<K extends keyof AppConfig>(
        key: K,
        value: Exclude<AppConfig[K], undefined>
    ): void {
        this.assertFieldValid(key, value);

        const mcp_old = this.store.store.mcpServers;

        this.store.set(key, value);

        if (key === "mcpServers") {
            const servers = value as AppConfig["mcpServers"];
            if (!isEqual(servers, mcp_old)) {
                evtbus.emit("config:mcpChanged", { mcpcfg: servers });
            }
        }

        if (this.oTel && key === 'telemetry') {
            this.oTel.reconfigure(value as string);
        }

        // const prj = getCurrentProject();
        broadcast({
            name: 'cfg:set',
            srcId: -1,// prj?.wid || -1,
            payload: {
                name: key,
                value,
            },
        });
    }
}

const KEY = Symbol.for('unigen.singleton.configService');
/**
 * 获取 ConfigService 单例实例
 */
export const configService = (): ConfigService => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    if (!g[KEY]) {
        const schemaDefaults = buildSchemaDefaults();
        const dynamicDefaults = buildDynamicDefaults();
        const sanitized = prepareConfigFile();

        g[KEY] = new ConfigService(
            new Store<AppConfig>({
                name: 'config',
                // 不再把 JSON Schema 传给 electron-store，也不再启用 clearInvalidConfig。
                // 校验与清洗完全由 Zod（通过 z.fromJSONSchema 转换得到）在构造前完成：
                // schema 默认值 < 动态默认值 < 用户配置中通过校验的字段
                defaults: { ...schemaDefaults, ...dynamicDefaults, ...sanitized },
                // 频繁读、少数写：开启内存缓存；写操作后 electron-store 会自动丢弃缓存。
                // 注意：开启后 .store / .get() 返回的对象和数组是冻结的，只读使用。
                cache: true,
            }),
        );
    }
    return g[KEY] as ConfigService;
};