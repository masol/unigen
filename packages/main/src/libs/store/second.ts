// 高频、面向快速 UI 的持久化状态池。
// 这里只保存最近项目等变化频繁、无需备份/恢复的 LRU 数据；
// 低频变化、无需用户频繁修改的配置/缓存请放入 stableConfig。

import { getCurrentProject } from '$libs/utils/api/index.js';
import { broadcast } from '$libs/utils/rpcevt.js';
import { SecondConfig } from '$types/appconfig.js';
import type { RecentProject } from '$types/index.js';
import Store from 'electron-store';
import QuickLRU from 'quick-lru';
import { secondSchema } from './second.schema.js';

type QuickLRUType = QuickLRU<string, RecentProject>;
class ConfigService {
    private store: Store<SecondConfig>;
    private lru: QuickLRUType;

    constructor(store: Store<SecondConfig>) {
        this.store = store;

        // 确保如果磁盘上的物理文件遭遇人为损坏（如变成了空文件或非法 JSON），
        // 也能在初始化时立即根据 configSchema 重置并生成一个干净、合规的默认 JSON 配置文件。
        try {
            if (!this.store.store || typeof this.store.store !== 'object') {
                this.store.clear();
            }
        } catch {
            this.store.clear();
        }

        this.lru = new QuickLRU({
            maxSize: 6,
        })
        const recents = this.get('recents');
        // 按 time 降序排序，时间小的在前，方便LRU正确移除。
        const sortedRecents = [...recents].sort((a, b) => a.time - b.time);
        for (const recent of sortedRecents) {
            this.lru.set(recent.path, recent);
        }
    }

    private onUpdate() {
        this.set('recents', Array.from(this.lru.values()));
        const prj = getCurrentProject();

        broadcast({
            name: "recent:projects",
            srcId: prj?.wid || -1,
            payload: this.recents
        })
    }

    addProject(path: string, time: number, icon: string) {
        this.lru.set(path, {
            path,
            time,
            icon
        });
        this.onUpdate();
    }

    /**
     * 仅更新最近项目列表中与 projectPath 完全匹配条目的 icon。
     *
     * - 不修改 time、path 等其它字段；
     * - 通过重建 LRU 保持原有迭代顺序，避免 set(existingKey) 改变 LRU 淘汰顺序；
     * - 不存在或 icon 未变化时直接返回。
     */
    updateProjectIcon(projectPath: string, icon: string): void {
        // QuickLRU 只显式声明了 [Symbol.iterator] / keys / values，
        // 没有 entries() 方法，这里通过迭代协议取 [key, value] 对。
        const entries = Array.from(this.lru);
        const index = entries.findIndex(([path]) => path === projectPath);
        if (index < 0) {
            return;
        }

        const current = entries[index][1];
        if (current.icon === icon) {
            return;
        }

        entries[index] = [projectPath, { ...current, icon }];

        this.lru.clear();
        for (const [path, recent] of entries) {
            this.lru.set(path, recent);
        }

        this.onUpdate();
    }

    get recents() {
        // quick-lru 内部的迭代器是从“最老”到“最新”
        // 用 reverse() 反转，让最新打开的任务排在最前面
        // return Array.from(this.lru.values()).reverse();
        // 1. 将 LRU 缓存的值转换为数组
        const projects = Array.from(this.lru.values());

        // 2. 按 time 属性降序排序（数值大、时间新、排在前面）
        return projects.sort((a, b) => b.time - a.time);
    }

    clearRecents() {
        if (this.lru.size > 0) {
            this.lru.clear();
            this.onUpdate();
        }
    }

    removeProject(projectPath: string) {
        if (this.lru.has(projectPath)) {
            this.lru.delete(projectPath);
            this.onUpdate();
        }
    }

    /**
     * 获取整个配置对象
     * 内部会自动融合 schema 中定义的所有最新默认值
     */
    getAll(): Readonly<SecondConfig> {
        return this.store.store;
    }


    /**
     * 通用获取配置项方法
     * 传入的 key 必须是 SecondConfig 的键，返回值会自动推导为该键对应的类型
     */
    get<K extends keyof SecondConfig>(key: K): Readonly<SecondConfig[K]> {
        return this.store.get(key);
    }

    /**
     * 通用设置配置项方法
     * 传入的 key 必须是 SecondConfig 的键，value 的类型会被严格约束为该键对应的类型
     * 不进行内部异常捕获，若 schema 校验失败，异常将直接向上抛出由外部处理
     */
    set<K extends keyof SecondConfig>(key: K, value: Exclude<SecondConfig[K], undefined>): void {
        this.store.set(key, value);
    }
}

const KEY = Symbol.for('unigen.singleton.secondConfig');
/**
 * 获取 ConfigService 单例实例
 */
export const secondConfig = (): ConfigService => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    if (!g[KEY]) {
        g[KEY] = new ConfigService(new Store<SecondConfig>({
            schema: secondSchema,
            // 频繁读、少数写：开启内存缓存；写操作后 electron-store 会自动丢弃缓存。
            // 注意：开启后 .store / .get() 返回的对象和数组是冻结的，只读使用。
            cache: true,
            name: 'second',
        }));
    }
    return g[KEY] as ConfigService;
};