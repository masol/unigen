// packages/main/src/libs/coderuntime/manager/spec.ts
//
// spec 缓存：负责把 loader 的「无状态加载」聚合成「按 id 缓存 / 复用」。
//
// 缓存策略：
//   - `load()`：全量加载（builtin / programmatic / external），错误仅 warn；
//   - `get(id)`：命中缓存返回；未命中单查一次并写入缓存；
//   - `clear()`：仅在外部 spec 变更 / 手动 refresh 时调用。
//
// 不做「按需懒加载 + LRU」这类复杂缓存：单次 load 的成本是
// readdir + N 个 readFile（N 通常 < 10），与请求频率相比可忽略。

import { loadAllSpecs, loadSpecById } from "$libs/toolspec/loader.js";
import type { LoadedToolSpec } from "$libs/toolspec/types.js";
import Logger from "electron-log/main.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class SpecCache {
    #cache = new Map<string, LoadedToolSpec>();

    async load(): Promise<void> {
        try {
            const list = await loadAllSpecs();
            for (const item of list) {
                this.#cache.set(item.spec.id, item);
            }
            Logger.log(
                `[CodeRuntime] 已加载 ${this.#cache.size} 个工具规范。`,
            );
        } catch (error) {
            Logger.error(
                `[CodeRuntime] 加载工具规范失败：${errorMessage(error)}`,
            );
        }
    }

    clear(): void {
        this.#cache.clear();
    }

    size(): number {
        return this.#cache.size;
    }
    async get(id: string): Promise<LoadedToolSpec | undefined> {
        const cached = this.#cache.get(id);
        if (cached) return cached;
        const loaded = await loadSpecById(id);
        if (loaded) this.#cache.set(id, loaded);
        return loaded ?? undefined;
    }

    list(): LoadedToolSpec[] {
        return [...this.#cache.values()];
    }
}