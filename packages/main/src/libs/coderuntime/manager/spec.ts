// packages/main/src/libs/coderuntime/manager/spec.ts
//
// spec 缓存：负责把 loader 的「无状态加载」聚合成「按 id 缓存 / 复用」。
//
// 缓存策略：
//   - `load()`：全量加载（builtin / programmatic / external），错误仅 warn；
//     并发调用共享同一个进行中的 promise（见下方【并发语义】）；
//   - `get(id)`：命中缓存返回；未命中单查一次并写入缓存；
//   - `clear()`：仅在外部 spec 变更 / 手动 refresh 时调用。
//
// 不做「按需懒加载 + LRU」这类复杂缓存：单次 load 的成本是
// readdir + N 个 readFile（N 通常 < 10），与请求频率相比可忽略。
//
// 【并发语义】
//   首屏渲染时 `listRuntimes()` 与 `listToolspecs()` 会被并发调用
//   （`Promise.all`），二者都会触发 `#specs.size() === 0` 检查并尝试
//   `load()`。若无合并，两次独立 `loadAllSpecs()` 会各自遍历三层来源、
//   各自 `readdir`、各自 `readFile`，并在 programmatic 层的
//   `detectSystemExecutable` 上**各跑一遍**（对 aria2 / bash / nodejs /
//   python 的系统探测都是 spawn 级别的 IO）。
//
//   历史表现：首屏日志出现两对 `[CodeRuntime] 检测到系统安装的 X`。
//
//   修复方式：`#loading` 记录进行中的 promise。其生命周期：
//     · 首次调用 → 创建 promise 并挂到 `#loading`；
//     · 进行中再次调用 → 直接 await `#loading`（不重新 load）；
//     · 完成/失败 → `finally` 里清空 `#loading`，下次调用会重新 load。
//   效果：并发 N 次 load → 1 次实际执行、N 次共享同一个 promise。
//
//   **为什么不用 `if (size > 0) return`**：
//     `#cache` 一旦非空就不再 load，会让外部 spec 热更新失效；`load`
//     的语义必须是「无条件读盘」，去重交给 `#loading` 承担。

import { loadAllSpecs, loadSpecById } from "$libs/toolspec/loader.js";
import type { LoadedToolSpec } from "$libs/toolspec/types.js";
import Logger from "electron-log/main.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class SpecCache {
    #cache = new Map<string, LoadedToolSpec>();

    /**
     * 进行中的全量加载 promise。
     *
     * 语义：非空 → 已有 load 在进行，后来者共享同一 promise；
     *       置空（finally）→ 本次 load 结束，下次调用会重新发起。
     *
     * 并发安全：Node.js 单线程事件循环保证「读 #loading → 判断 → 赋值」
     * 在同一个同步片段内完成，不会出现两个调用同时判定 `#loading === null`
     * 然后各自 load 的情况。
     */
    #loading: Promise<void> | null = null;

    load(): Promise<void> {
        if (this.#loading) return this.#loading;

        this.#loading = (async () => {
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
            } finally {
                this.#loading = null;
            }
        })();

        return this.#loading;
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