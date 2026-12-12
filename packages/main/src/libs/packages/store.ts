// packages/main/src/libs/packages/store.ts
//
// 二级软件管理的**运行时状态**（不进 stableConfig，避免与其写盘节奏打架）。
//
// 与 `stableConfig` 的差异：
//   - 高频（每次 ensure / exec 都可能写一次）；
//   - 生命周期短（工具级临时文件，进程重启即视为无效）；
//   - 适合“进程内 + 落盘兜底”而不是“持久化权威”。
//
// 因此设计成：
//   - 内存 Map 为权威；
//   - 落盘到 `<userData>/runtime/code/packages/_state.json` 仅用于冷启动时
//     “上一次的状态”展示 / 排障；
//   - 落盘由 `set` 触发 + 简单节流，避免与 exec 争 IO。
//
// 注意：**不**把 state 写成“已安装”的权威 —— 权威永远是 `manager.list`
// 的实际探测结果；state 只是提示。

import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { PackageManagerId } from "./types.js";

export interface PackageStateRecord {
    manager: PackageManagerId;
    package: string;
    /** 最近一次 ensure 成功的时间（毫秒）；0 表示未成功。 */
    lastEnsuredAt: number;
    /** 最近一次已知的版本字符串。 */
    version?: string;
    /** 最近一次失败的错误摘要；成功后清空。 */
    lastError?: string;
}

const FLUSH_INTERVAL_MS = 1_500;

export class PackageStateStore {
    #map = new Map<string, PackageStateRecord>();
    #dirty = false;
    #timer: NodeJS.Timeout | undefined;

    constructor(private readonly file: string) { }

    async load(): Promise<void> {
        try {
            const raw = await fs.readFile(this.file, "utf8");
            const parsed = JSON.parse(raw) as unknown;
            if (
                parsed &&
                typeof parsed === "object" &&
                !Array.isArray(parsed)
            ) {
                for (const [k, v] of Object.entries(
                    parsed as Record<string, unknown>,
                )) {
                    const rec = v as Partial<PackageStateRecord>;
                    if (
                        rec &&
                        typeof rec === "object" &&
                        typeof rec.manager === "string" &&
                        typeof rec.package === "string"
                    ) {
                        this.#map.set(k, {
                            manager: rec.manager as PackageManagerId,
                            package: rec.package,
                            lastEnsuredAt:
                                typeof rec.lastEnsuredAt === "number"
                                    ? rec.lastEnsuredAt
                                    : 0,
                            version:
                                typeof rec.version === "string"
                                    ? rec.version
                                    : undefined,
                            lastError:
                                typeof rec.lastError === "string"
                                    ? rec.lastError
                                    : undefined,
                        });
                    }
                }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                Logger.warn(
                    `[packages] 读取状态失败：${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }
    }

    get(id: string): PackageStateRecord | undefined {
        return this.#map.get(id);
    }

    set(id: string, rec: PackageStateRecord): void {
        this.#map.set(id, rec);
        this.#dirty = true;
        this.#scheduleFlush();
    }

    delete(id: string): void {
        if (!this.#map.delete(id)) return;
        this.#dirty = true;
        this.#scheduleFlush();
    }

    #scheduleFlush(): void {
        if (this.#timer) return;
        this.#timer = setTimeout(() => {
            this.#timer = undefined;
            void this.#flushNow();
        }, FLUSH_INTERVAL_MS);
    }

    /** 强刷：卸载 / 进程退出前调用。 */
    async flush(): Promise<void> {
        if (this.#timer) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }
        await this.#flushNow();
    }

    async #flushNow(): Promise<void> {
        if (!this.#dirty) return;
        this.#dirty = false;
        const obj: Record<string, PackageStateRecord> = {};
        for (const [k, v] of this.#map) obj[k] = v;
        try {
            await fs.mkdir(dirname(this.file), { recursive: true });
            const tmp = `${this.file}.${process.pid}.tmp`;
            await fs.writeFile(tmp, JSON.stringify(obj, null, 2), "utf8");
            await fs.rename(tmp, this.file);
        } catch (error) {
            this.#dirty = true;
            Logger.warn(
                `[packages] 写状态失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
}