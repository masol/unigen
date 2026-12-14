// packages/main/src/libs/packages/store.ts
//
// 二级软件管理的**运行时状态 + 已安装 spec 持久化**。
//
// 新机制下不再读取外部 `<userData>/packages/*.json`；`ensureWithSpec(spec)`
// 成功后会把完整 spec 写入本 store，并在启动时从这里恢复已安装清单。
//
// 设计：
//   - 内存 Map 为权威；
//   - 落盘到 `<userData>/runtime/code/packages/_state.json`；
//   - `set` 触发 + 简单节流，避免与 exec 争 IO；
//   - 启动时由 `PackageManagerService` 扫描并删除入口已不存在的失效记录。
//
// 注意：**不**把 state 写成“已安装”的最终权威 —— 权威仍是实际探测结果；
// state 负责“记住装过什么 spec”，并在启动/列举时提供候选清单。

import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import {
    assertPackageSpec,
    normalizePackageSpec,
    type PackageSpec,
    type PackageStateRecord,
} from "./types.js";

export type { PackageStateRecord } from "./types.js";

const FLUSH_INTERVAL_MS = 1_500;

export class PackageStateStore {
    #map = new Map<string, PackageStateRecord>();
    #dirty = false;
    #timer: NodeJS.Timeout | undefined;

    constructor(private readonly file: string) { }

    async load(): Promise<void> {
        this.#map.clear();
        let skipped = 0;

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
                    const rec = v as Partial<PackageStateRecord> & {
                        spec?: unknown;
                    };
                    if (
                        !rec ||
                        typeof rec !== "object" ||
                        Array.isArray(rec)
                    ) {
                        skipped += 1;
                        continue;
                    }

                    try {
                        const candidate = (rec as { spec?: unknown }).spec;
                        assertPackageSpec(
                            candidate,
                            `${this.file}#${k}`,
                        );
                        const spec = normalizePackageSpec(candidate);
                        if (spec.id !== k) {
                            throw new Error(
                                `key "${k}" 与 spec.id "${spec.id}" 不一致`,
                            );
                        }

                        this.#map.set(k, {
                            spec,
                            manager: spec.manager,
                            package: spec.package,
                            lastEnsuredAt:
                                typeof rec.lastEnsuredAt === "number" &&
                                    Number.isFinite(rec.lastEnsuredAt)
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
                    } catch (error) {
                        skipped += 1;
                        Logger.warn(
                            `[packages] 忽略无效状态记录 ${k}：${error instanceof Error
                                ? error.message
                                : String(error)
                            }`,
                        );
                    }
                }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                Logger.warn(
                    `[packages] 读取状态失败：${error instanceof Error
                        ? error.message
                        : String(error)
                    }`,
                );
            }
        }

        if (skipped > 0) {
            Logger.warn(
                `[packages] 已忽略 ${skipped} 条旧版/损坏状态记录。`,
            );
        }
    }

    listSpecs(): PackageSpec[] {
        return [...this.#map.values()].map((rec) => rec.spec);
    }

    getSpec(id: string): PackageSpec | undefined {
        return this.#map.get(id)?.spec;
    }

    get(id: string): PackageStateRecord | undefined {
        return this.#map.get(id);
    }

    set(id: string, rec: PackageStateRecord): void {
        if (rec.spec.id !== id) {
            throw new Error(
                `[packages] 状态 id "${id}" 与 spec.id "${rec.spec.id}" 不一致。`,
            );
        }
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

    /** 强刷：卸载 / 进程退出 / 启动清理后调用。 */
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
                `[packages] 写状态失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }
}