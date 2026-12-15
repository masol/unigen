// packages/main/src/libs/store/tokenstore.ts
// 通用「敏感 token」持久化存储。
//
// 设计：
// - 对外职责收敛为同步内存 Map：`get(key)` 同步返回明文字符串。
// - 对外接口：
//   1. `init()`：异步从持久化恢复内存数据。
//   2. `get(key)`：同步读取明文 value。key 为 set/syncSet/setAtKey 返回的存储 key。
//   3. `set(newToken, oldTokenKey?)`：异步加密并持久化，返回存储 key；不抛异常。
//   4. `syncSet(newToken, oldTokenKey?)`：同步加密并持久化，返回存储 key；不抛异常。
//   5. `setAtKey(rawKey, token)`：使用**确定性 key**覆盖式保存，返回存储 key。
//   6. `listKeys()`：返回内存中全部存储 key。
//   7. `deleteAtKey(rawKey)`：删除指定 key（内存 + 持久化），幂等。
//   8. `deleteAtKeys(rawKeys)`：批量删除，返回实际删除数量。
// - key/value 的业务规则由外部维护，本模块不关心 kind/entry/field 等语义。
//
// 存储 key 语义：
// - 存储 key 格式为 `key:v1:<suffix>`。
// - `set/syncSet` 的 `<suffix>` 是 uuid；`setAtKey` 的 `<suffix>` 是调用方
//   提供的业务 key（如 `mcp:catalog:<id>`）。
// - `set/syncSet` 会返回该 key，调用方保存 key，后续通过 `get(key)` 读取明文 token。
// - 如果传入的 newToken 本身就是 `key:v1:` 前缀，视为调用方传回了已有存储 key：
//   直接返回该 key，不写入内存、不落盘。
// - `set/syncSet` 优先复用有效 oldTokenKey；旧 key 无效时新建 key。
//
// 持久化格式：
// - key：`key:v1:<suffix>`，仅作为存储标识，不是密文。
// - value：`enc:v1:<base64>`：safeStorage 加密后的密文。
// - value：`plain:v1:<原值>`：无法使用 OS 级加密时的明文降级格式。
// - value 无前缀：兼容旧版本直接保存的裸 base64 密文。
//
// 安全边界：
// - 仅主进程使用。
// - Linux 回退到 `basic_text` 后端时，按需求降级为明文持久化，并 Logger.warn 一次。
// - `set()` / `syncSet()` / `setAtKey()` 不抛异常；加密失败或落盘失败时，
//   至少保证当前进程内内存值已更新。

import { safeStorage } from 'electron';
import Logger from 'electron-log/main.js';
import Store from 'electron-store';
import { randomUUID } from 'node:crypto';

const SINGLETON_KEY = Symbol.for('unigen.singleton.encTokenStore');
const ENC_PREFIX = 'enc:v1:' as const;
const PLAIN_PREFIX = 'plain:v1:' as const;
export const TOKEN_KEY_PREFIX = 'key:v1:' as const;

class EncTokenStore {
    /**
     * 底层持久化仍是扁平 `Record<string, string>`。
     * key 为 `key:v1:<suffix>` 或旧版无前缀业务 key。
     * value 为带前缀的密文或明文降级值。
     */
    private store: Store<Record<string, string>>;

    /** 同步读的唯一数据源，保存明文 value。 */
    private memory = new Map<string, string>();

    /** 串行化 init/set，避免并发写持久化时互相覆盖。 */
    private tail: Promise<unknown> = Promise.resolve();

    /** 明文降级只提示一次，避免每次 set 都刷日志。 */
    private warnedPlaintext = false;

    constructor() {
        this.store = new Store<Record<string, string>>({
            name: 'enc-tokens',
            defaults: {},
            cache: true,
            clearInvalidConfig: false,
        });
    }

    /**
     * 异步初始化：从持久化恢复内存 Map。
     * 可重复调用；会以持久化内容重新构建内存。
     */
    init(): Promise<void> {
        return this.enqueue(async () => {
            let stored: Record<string, string>;
            try {
                stored = this.store.store ?? {};
            } catch (err) {
                Logger.warn('[EncTokenStore] Failed to read persistent store during init.', err);
                return;
            }

            this.memory.clear();

            for (const [key, encoded] of Object.entries(stored)) {
                if (typeof encoded !== 'string') continue;
                try {
                    const value = await this.decodeFromStorage(key, encoded);
                    if (value !== undefined) {
                        this.memory.set(key, value);
                    }
                } catch (err) {
                    Logger.warn(`[EncTokenStore] Failed to restore "${key}"; skipping.`, err);
                }
            }
        });
    }

    /** 同步读取明文 value。key 为 set/syncSet/setAtKey 返回的存储 key。 */
    get(key: string): string | undefined {
        return this.memory.get(key);
    }

    /** 返回当前内存中全部存储 key（包含历史遗留的无前缀 key）。 */
    listKeys(): string[] {
        return Array.from(this.memory.keys());
    }

    /**
     * 异步设置 token。
     *
     * 语义：
     * - newToken 已经是存储 key：直接返回该 key，不写入。
     * - oldTokenKey 是有效 key：复用 oldTokenKey，将其 value 更新为 newToken。
     * - oldTokenKey 不是有效 key：新建 key，保存 newToken。
     *
     * 返回：存储 key。
     * 该方法不抛异常；持久化失败时仅 warn，当前进程内存值已更新。
     */
    set(newToken: string, oldTokenKey?: string): Promise<string> {
        if (this.isTokenKey(newToken)) {
            // 调用方传入的是已有存储 key，说明 token 未更新，无需额外设置。
            return Promise.resolve(newToken);
        }

        const key = this.isValidKey(oldTokenKey) ? oldTokenKey : this.createKey();

        // 同步更新内存：set() 返回后立即 get(key) 可见。
        this.memory.set(key, newToken);

        // 持久化串行排队；加密不可用 / 加密失败 / 落盘失败均只 warn。
        return this.enqueue(async () => {
            try {
                const encoded = await this.encodeForStorage(newToken);
                this.store.set(key, encoded);
            } catch (err) {
                Logger.warn(
                    `[EncTokenStore] Failed to persist "${key}"; value remains only in memory.`,
                    err
                );
            }
        }).then(
            () => key,
            (err) => {
                // 理论上上面的 task 已吞掉异常；这里再兜底一次，保证 set() 不抛。
                Logger.warn(
                    `[EncTokenStore] Failed to persist "${key}"; value remains only in memory.`,
                    err
                );
                return key;
            }
        );
    }

    /**
     * 同步设置 token。
     *
     * 与 set() 语义一致，但使用同步加密 + 同步落盘。
     * 任何失败都不抛异常，仅 warn；当前进程内存值已更新。
     *
     * 返回：存储 key。
     */
    syncSet(newToken: string, oldTokenKey?: string): string {
        if (this.isTokenKey(newToken)) {
            // 调用方传入的是已有存储 key，说明 token 未更新，无需额外设置。
            return newToken;
        }

        const key = this.isValidKey(oldTokenKey) ? oldTokenKey : this.createKey();

        // 同步更新内存：syncSet() 返回后立即 get(key) 可见。
        this.memory.set(key, newToken);

        try {
            const encoded = this.encodeForStorageSync(newToken);
            this.store.set(key, encoded);
        } catch (err) {
            Logger.warn(
                `[EncTokenStore] Failed to persist "${key}" synchronously; value remains only in memory.`,
                err
            );
        }

        return key;
    }

    /**
     * 使用**确定性 key** 覆盖式保存 token。
     *
     * 与 set/syncSet 的差异：
     * - set/syncSet 每次调用可能返回新 key（首次）或复用 oldTokenKey；
     *   —— 语义上"每次调用创建一个逻辑 token 条目"。
     * - setAtKey 总是覆盖指定 key，不做任何推断；适合
     *   "按业务 id 派生 storage key" 的场景（如 MCP catalog 按 `id` 派生
     *   `mcp:catalog:<id>`），既保证幂等，也避免内存 Map 无限增长。
     *
     * 参数：
     * - `rawKey`：无需带 `key:v1:` 前缀（内部补全）；若已带则原样使用。
     * - `token`：明文 value。
     *
     * 返回：完整存储 key（可被 `get` / `deleteAtKey` 使用）。
     * 不抛异常；加密 / 落盘失败仅 warn，内存值已更新。
     */
    setAtKey(rawKey: string, token: string): string {
        if (!rawKey) {
            Logger.warn('[EncTokenStore] setAtKey 收到空 key，已忽略。');
            return rawKey;
        }
        const key = rawKey.startsWith(TOKEN_KEY_PREFIX) ? rawKey : TOKEN_KEY_PREFIX + rawKey;

        this.memory.set(key, token);

        try {
            const encoded = this.encodeForStorageSync(token);
            this.store.set(key, encoded);
        } catch (err) {
            Logger.warn(
                `[EncTokenStore] Failed to persist "${key}" via setAtKey; value remains only in memory.`,
                err
            );
        }

        return key;
    }

    /**
     * 删除指定 key（内存 + 持久化）。
     *
     * 幂等：key 不存在时静默成功。
     * 用于"撤销 / 重置凭证"的冷路径。
     *
     * 参数：`rawKey` 可以是 `setAtKey` 返回的完整 key，也可以是省略
     * `key:v1:` 前缀的业务 key；同时兼容 `listKeys()` 返回的历史无前缀 key。
     */
    deleteAtKey(rawKey: string): void {
        const key = this.resolveDeleteKey(rawKey);
        if (!key) return;
        this.deleteResolvedKey(key);
    }

    /**
     * 批量删除指定 key（内存 + 持久化），返回实际删除的数量。
     *
     * - 入参语义与 `deleteAtKey` 一致；
     * - 重复 key 只计一次；
     * - 空 key 忽略；
     * - 返回值按"内存或持久化中原本存在并被移除"的 key 计数。
     */
    deleteAtKeys(rawKeys: readonly string[]): number {
        const keys = new Set<string>();
        for (const rawKey of rawKeys) {
            const key = this.resolveDeleteKey(rawKey);
            if (key) keys.add(key);
        }

        let removed = 0;
        for (const key of keys) {
            if (this.deleteResolvedKey(key)) removed++;
        }
        return removed;
    }

    /**
     * 将删除入参解析为实际存储 key。
     *
     * 优先按原样匹配，以兼容 `listKeys()` 返回的历史无前缀 key；
     * 原样不存在时，再按 `setAtKey` / `deleteAtKey` 的约定补全 `key:v1:` 前缀。
     */
    private resolveDeleteKey(rawKey: string): string | undefined {
        if (!rawKey) return undefined;

        if (this.memory.has(rawKey) || this.hasPersistentKey(rawKey)) {
            return rawKey;
        }

        return rawKey.startsWith(TOKEN_KEY_PREFIX) ? rawKey : TOKEN_KEY_PREFIX + rawKey;
    }

    private hasPersistentKey(key: string): boolean {
        try {
            return this.store.has(key);
        } catch {
            return false;
        }
    }

    /**
     * 删除一个已解析的存储 key。
     * 返回是否从内存或持久化中实际移除了该 key。
     */
    private deleteResolvedKey(key: string): boolean {
        const existedInMemory = this.memory.delete(key);

        let removedFromStore = false;
        try {
            const existedInStore = this.store.has(key);
            this.store.delete(key);
            removedFromStore = existedInStore;
        } catch (err) {
            Logger.warn(
                `[EncTokenStore] Failed to delete "${key}" from persistent store.`,
                err
            );
        }

        return existedInMemory || removedFromStore;
    }

    // ── 串行队列 ────────────────────────────────────────────

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const run = this.tail.then(task, task);
        this.tail = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    // ── key 判定 / 生成 ─────────────────────────────────────

    private isTokenKey(value: unknown): value is string {
        return typeof value === 'string' && value.startsWith(TOKEN_KEY_PREFIX);
    }

    /**
     * 有效 key：前缀正确，且当前内存中存在。
     *
     * 注意：这里以内存为准，因为 get() 的唯一数据源是内存。
     * 调用方应确保 init() 完成后再进行 set/syncSet；否则旧 key 可能尚未恢复，
     * 会被判定为无效并新建 key。
     */
    private isValidKey(key: string | undefined): key is string {
        return this.isTokenKey(key) && this.memory.has(key);
    }

    private createKey(): string {
        try {
            return TOKEN_KEY_PREFIX + randomUUID();
        } catch (err) {
            // 极端情况下 randomUUID 失败；key 不是秘密，回退到时间戳 + 随机串。
            Logger.warn('[EncTokenStore] randomUUID failed; falling back to timestamp key.', err);
            return (
                TOKEN_KEY_PREFIX +
                Date.now().toString(36) +
                '-' +
                Math.random().toString(36).slice(2)
            );
        }
    }

    // ── 编码 / 解码 ─────────────────────────────────────────

    private canEncrypt(): boolean {
        try {
            if (!safeStorage.isEncryptionAvailable()) return false;

            if (process.platform === 'linux') {
                const backend = safeStorage.getSelectedStorageBackend();
                if (backend === 'basic_text') {
                    // 无 Secret Service/kwallet 时只是硬编码密码混淆，按需求走明文降级。
                    return false;
                }
            }

            return true;
        } catch (err) {
            Logger.warn('[EncTokenStore] safeStorage availability check failed.', err);
            return false;
        }
    }

    private async encodeForStorage(value: string): Promise<string> {
        if (!this.canEncrypt()) {
            this.warnPlaintext('OS-level encryption unavailable');
            return PLAIN_PREFIX + value;
        }

        try {
            return await this.encrypt(value);
        } catch (err) {
            this.warnPlaintext('encryption failed', err);
            return PLAIN_PREFIX + value;
        }
    }

    private encodeForStorageSync(value: string): string {
        if (!this.canEncrypt()) {
            this.warnPlaintext('OS-level encryption unavailable (sync)');
            return PLAIN_PREFIX + value;
        }

        try {
            const encrypted = safeStorage.encryptString(value);
            return ENC_PREFIX + encrypted.toString('base64');
        } catch (err) {
            this.warnPlaintext('sync encryption failed', err);
            return PLAIN_PREFIX + value;
        }
    }

    private async decodeFromStorage(key: string, stored: string): Promise<string | undefined> {
        if (stored.startsWith(PLAIN_PREFIX)) {
            return stored.slice(PLAIN_PREFIX.length);
        }

        if (stored.startsWith(ENC_PREFIX)) {
            try {
                return await this.decrypt(stored.slice(ENC_PREFIX.length));
            } catch (err) {
                Logger.warn(`[EncTokenStore] Failed to decrypt "${key}"; skipping.`, err);
                return undefined;
            }
        }

        // 兼容旧版本：无前缀的裸 base64 密文。
        try {
            return await this.decrypt(stored);
        } catch (err) {
            Logger.warn(`[EncTokenStore] Failed to decode legacy value for "${key}"; skipping.`, err);
            return undefined;
        }
    }

    private async encrypt(plain: string): Promise<string> {
        // Electron 33+ 提供异步 API；Electron 41 上优先使用异步 API。
        // 若当前小版本没有异步 API，则回退到同步 API。
        const s = safeStorage as unknown as {
            encryptStringAsync?: (value: string) => Promise<Buffer>;
        };

        const encrypted =
            typeof s.encryptStringAsync === 'function'
                ? await s.encryptStringAsync(plain)
                : safeStorage.encryptString(plain);

        return ENC_PREFIX + encrypted.toString('base64');
    }

    private async decrypt(cipherBase64: string): Promise<string> {
        const buf = Buffer.from(cipherBase64, 'base64');

        const s = safeStorage as unknown as {
            decryptStringAsync?: (value: Buffer) => Promise<string>;
        };

        if (typeof s.decryptStringAsync === 'function') {
            return await s.decryptStringAsync(buf);
        }

        return safeStorage.decryptString(buf);
    }

    private warnPlaintext(reason: string, err?: unknown): void {
        if (this.warnedPlaintext) return;
        this.warnedPlaintext = true;
        Logger.warn(
            `[EncTokenStore] ${reason}; tokens will be persisted as plaintext.`,
            err
        );
    }
}

/**
 * 获取 EncTokenStore 单例。
 * 与现有项目风格保持一致：惰性创建 + Symbol.for 跨模块共享。
 */
export const tokenStore = (): EncTokenStore => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    if (!g[SINGLETON_KEY]) {
        g[SINGLETON_KEY] = new EncTokenStore();
    }
    return g[SINGLETON_KEY] as EncTokenStore;
};