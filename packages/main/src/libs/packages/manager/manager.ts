// packages/main/src/libs/packages/manager/manager.ts
//
// 生命周期：探测 → 安装 → 启动 → 卸载。所有“锁 / 节流 / 事件”都在这一层；
// 适配层（impl.ts）保持纯执行。
//
// ── listStatus 的缓冲语义（本次核心） ───────────────────────────
//
// 用户明确的诉求：
//
//   "列举安装哪些库的结果也应该缓冲，除非明确传入 force，否则一直使用
//    缓冲值就可以。"
//
// 因此 `listStatus` 的行为：
//
//   - 首次调用（`#statusCache === null`）→ 全量 probe 一次，写入缓存；
//   - 后续调用（缓存有效 + `force !== true`）→ 直接用缓存，**0 次 probe**；
//   - `force: true` → 跳过缓存，全量 probe，覆盖缓存；
//   - `ensure` 成功（刚装新包）→ 清缓存，下一次 listStatus 会重新 probe；
//   - `uninstall` 成功（刚卸包）→ 清缓存，同上；
//   - `replaceSpecs`（外部 spec 热更）→ 清缓存。
//
// **为什么不用 TTL**：
//   用户明确要"一直使用缓冲值"。TTL 会引入"什么时候刷新"的隐性行为
//   （用户不知道 UI 上写的是最新还是 30s 前的）。显式 `force` + 事件驱动
//   invalidate 是唯一的刷新入口，行为可预测：
//     - UI 上点「刷新」按钮 → `force: true`；
//     - 装完包 → invalidate → 下次自动准。
//
// **为什么缓存只存 probe 结果，不存完整 rows**：
//   `state`（PackageStateStore）是内存 Map，读一次成本极小；每次调用从
//   state 实时读，可以反映 ensure / uninstall 立即写入的 state。
//   probe 结果（"到底装没装"）才是真正的 IO 成本，需要缓存的只有它。
//
// ── 探测路径：单 spec vs 批量 ────────────────────────────────────
//
// `resolve(id)` / `ensure(id)` 走**单 spec probe**：
//   - `resolve` 只面向一个 id，`probe` 一次即可；
//   - `ensure` 内部也用 `probe`（先查再装）。
//
// `listStatus()` 走**批量优先**：
//   - 若 `impl.probeAll` 存在（当前仅 `uv`）→ 一次 `probeAll(specs)`
//     拿全清单，N 个 spec 只 spawn 一次子进程；
//   - 否则（当前 `npm`）逐个 `probe`。

import { runCommand } from "$libs/coderuntime/tools/utils/exec.js";
import { expandArgvTemplate } from "$libs/toolspec/variables.js";
import { complete, fail, report } from "$libs/utils/task-progress.js";
import Logger from "electron-log/main.js";
import { BUILTIN_PACKAGE_SPECS } from "../builtin.js";
import type { PackageStateRecord, PackageStateStore } from "../store.js";
import type {
    PackageExecOptions,
    PackageExecResult,
    PackageManagerId,
    PackageSpec,
    PackageStatus,
} from "../types.js";
import { PACKAGE_IMPLS, type ProbeResult } from "./impl.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function taskIdFor(id: string): string {
    return `packages:${id}`;
}

/**
 * 全局单例管理器。
 *
 * 关键保证：
 *   - **同一 id 的 `ensure` / `uninstall` 串行**（`#locks`）；
 *   - **不同 id 之间不排队**（MCP 并发准备 10 个包不会串行）；
 *   - `resolve` / `exec` / `listStatus` 不加锁（只读或短暂读后启动进程）；
 *   - `listStatus` 有 `#statusCache`（probe 结果缓存）。
 */
export class PackageManager {
    #locks = new Map<string, Promise<unknown>>();

    /**
     * `listStatus` 的 probe 结果缓存。
     *
     * 语义：
     *   - `null` → 无缓存，下次 listStatus 必须 probe；
     *   - `Map<specId, ProbeResult | null>` → 有效，直接用；
     *   - `null` 值表示"该 spec 未装"（也有意义的缓存 —— 别将其视为 miss）。
     *
     * 生命周期：
     *   - 首次 listStatus 填充；
     *   - ensure / uninstall / replaceSpecs 成功后置 null；
     *   - `force: true` 的 listStatus 会跳过并覆盖。
     */
    #statusCache: Map<string, ProbeResult | null> | null = null;

    constructor(
        private specs: Map<string, PackageSpec>,
        private readonly state: PackageStateStore,
    ) { }

    /** 覆盖外部 spec（外部热更 / 测试友好）；不影响 state。 */
    replaceSpecs(specs: Map<string, PackageSpec>): void {
        this.specs = specs;
        // spec 集合变了 → probe 结果可能失效（新 spec 无 probe 记录；
        // 移除的 spec 在缓存里残留但 rows 从 specs 重建，不显示 —— 安全
        // 起见还是清一下缓存，保持内存整洁）。
        this.#statusCache = null;
    }

    /**
     * 返回全部可管理软件（内建 + 外部）。
     *
     * 外部定义与内建同 id 时，外部定义优先。
     */
    listSpecs(): PackageSpec[] {
        const merged = new Map<string, PackageSpec>(
            Object.entries(BUILTIN_PACKAGE_SPECS),
        );
        for (const [id, spec] of this.specs) {
            merged.set(id, spec);
        }
        return [...merged.values()];
    }

    getSpec(id: string): PackageSpec | undefined {
        return this.specs.get(id) ?? BUILTIN_PACKAGE_SPECS[id];
    }

    async ensure(id: string, signal?: AbortSignal): Promise<PackageStatus> {
        const spec = this.#requireSpec(id);
        const taskId = taskIdFor(id);
        return this.#withLock(id, async () => {
            const impl = PACKAGE_IMPLS[spec.manager];
            try {
                report(taskId, "probing", `正在检查 ${spec.name}…`, 5);
                // probe 是只读路径：runtime 未就绪 → null（视为未装）。
                // 不授权，不弹窗，慢路径留到 install。
                const found = await impl.probe(spec, signal);
                if (found) {
                    this.#recordSuccess(spec, found.version);
                    return {
                        status: "ready" as const,
                        executablePath: found.executablePath,
                        version: found.version,
                    };
                }

                // 未装 → 进入 install 阶段（会走授权链）。
                report(taskId, "installing", `正在安装 ${spec.name}…`, 15);
                await impl.install(spec, signal, (progress) => {
                    report(
                        taskId,
                        progress.phase,
                        progress.message,
                        progress.progress,
                    );
                });
                if (signal?.aborted) {
                    throw new Error("安装已取消。");
                }

                report(taskId, "verifying", `正在校验 ${spec.name}…`, 85);
                const after = await impl.probe(spec, signal);
                if (!after) {
                    throw new Error(
                        `安装完成但探测不到入口 "${spec.executable}"。` +
                        `请检查 spec.executable 是否与 ${spec.manager} 安装结果一致。`,
                    );
                }
                this.#recordSuccess(spec, after.version);
                // 装完 → 缓存的 probe 结果过期，清掉。
                this.#statusCache = null;
                complete(taskId, `${spec.name} 已就绪`);
                return {
                    status: "ready" as const,
                    executablePath: after.executablePath,
                    version: after.version,
                };
            } catch (error) {
                const message = errorMessage(error);
                this.#recordFailure(spec, message);
                fail(taskId, `${spec.name} 安装失败`, message);
                Logger.error(
                    `[packages] ${id} ensure 失败：${message}`,
                );
                return { status: "failed" as const, error: message };
            }
        });
    }

    async resolve(id: string): Promise<PackageStatus> {
        const spec = this.#requireSpec(id);
        const impl = PACKAGE_IMPLS[spec.manager];
        try {
            // 只读路径：未就绪 → null → failed（"尚未安装"）。
            const found = await impl.probe(spec);
            if (!found) return { status: "failed", error: "尚未安装。" };
            return {
                status: "ready",
                executablePath: found.executablePath,
                version: found.version,
            };
        } catch (error) {
            return { status: "failed", error: errorMessage(error) };
        }
    }

    async exec(
        id: string,
        options: PackageExecOptions = {},
    ): Promise<PackageExecResult> {
        const spec = this.#requireSpec(id);
        const impl = PACKAGE_IMPLS[spec.manager];

        // ① 确保已安装；未装则装（会触发 install 授权链）。
        const ensured = await this.ensure(id);
        if (ensured.status !== "ready") {
            throw new Error(
                `[packages] ${id} 未就绪：${ensured.status === "failed" ? ensured.error : "installing"}`,
            );
        }

        // ② 组装 argv。
        const template = spec.argvTemplate ?? [];
        const expanded = options.argv
            ? options.argv
            : expandArgvTemplate(template, {
                exe: ensured.executablePath,
                exeByName: { [spec.executable]: ensured.executablePath },
                args: [],
                input: options.input ?? {},
            });

        const cwd = options.cwd ?? impl.rootFor(spec);
        const env = { ...process.env, ...(options.env ?? {}) };
        const timeoutMs =
            options.timeoutMs !== undefined
                ? options.timeoutMs
                : (spec.timeoutMs ?? 60_000);

        return runCommand({
            executable: ensured.executablePath,
            args: expanded,
            cwd,
            env,
            timeoutMs: timeoutMs === 0 ? undefined : timeoutMs,
            stdin: "ignore",
        });
    }

    async uninstall(id: string): Promise<{ removed: boolean }> {
        const spec = this.#requireSpec(id);
        const taskId = taskIdFor(id);
        return this.#withLock(id, async () => {
            const impl = PACKAGE_IMPLS[spec.manager];
            try {
                report(taskId, "uninstalling", `正在卸载 ${spec.name}…`, 10);
                // uninstall 内部用 forRead 路径：runtime 未就绪时幂等成功。
                await impl.uninstall(spec);
                this.state.delete(id);
                // 卸完 → 缓存的 probe 结果过期，清掉。
                this.#statusCache = null;
                complete(taskId, `${spec.name} 已卸载`);
                return { removed: true };
            } catch (error) {
                const message = errorMessage(error);
                fail(taskId, `${spec.name} 卸载失败`, message);
                throw error;
            }
        });
    }

    /**
     * 探测全部软件状态。
     *
     * **缓存策略**（本次核心）：
     *   - 首次调用或 `force: true` → 全量 probe 并写缓存；
     *   - 否则用缓存（0 次 probe）。
     *
     * **分组**：同一 manager 的 spec 共享一次 `probeAll`（uv）；无 `probeAll`
     * 的 manager（npm）逐个 probe。
     */
    async listStatus(
        options: { installedOnly?: boolean; force?: boolean } = {},
    ): Promise<Array<{
        spec: PackageSpec;
        state?: PackageStateRecord;
        status: PackageStatus;
    }>> {
        const specs = this.listSpecs();

        if (options.force) {
            this.#statusCache = null;
        }

        if (!this.#statusCache || this.#statusCache.size === 0) {
            this.#statusCache = await this.#probeAllSpecs(specs);
        } else {
            // 场景：`replaceSpecs` 未清缓存，但 spec 集合变了（安全防御）。
            // 只补 probe 缺失的 spec，保留已有的缓存。
            const missing = specs.filter((s) => !this.#statusCache!.has(s.id));
            if (missing.length > 0) {
                const delta = await this.#probeAllSpecs(missing);
                for (const [id, r] of delta) {
                    this.#statusCache.set(id, r);
                }
            }
        }

        const rows = specs.map((spec) => {
            const found = this.#statusCache!.get(spec.id) ?? null;
            const status: PackageStatus = found
                ? {
                    status: "ready" as const,
                    executablePath: found.executablePath,
                    version: found.version,
                }
                : { status: "failed" as const, error: "尚未安装。" };
            return {
                spec,
                // state 从内存实时读 —— 反映 ensure / uninstall 的最新写入。
                state: this.state.get(spec.id),
                status,
            };
        });

        return options.installedOnly
            ? rows.filter((row) => row.status.status === "ready")
            : rows;
    }

    /** 供 UI 的只读快照。 */
    snapshot(): Array<{
        spec: PackageSpec;
        state: ReturnType<PackageStateStore["get"]>;
    }> {
        return this.listSpecs().map((spec) => ({
            spec,
            state: this.state.get(spec.id),
        }));
    }

    // ── 内部 ──────────────────────────────────────────────

    /**
     * 按 manager 分组执行 probe（批量优先，回退逐个）。
     *
     * **不**做缓存维护——缓存由 `listStatus` 负责。本函数**总是**真的
     * 执行 probe。
     */
    async #probeAllSpecs(
        specs: readonly PackageSpec[],
    ): Promise<Map<string, ProbeResult | null>> {
        const byManager = new Map<
            PackageManagerId,
            PackageSpec[]
        >();
        for (const spec of specs) {
            const list = byManager.get(spec.manager) ?? [];
            list.push(spec);
            byManager.set(spec.manager, list);
        }

        const probed = new Map<string, ProbeResult | null>();
        await Promise.all(
            [...byManager.entries()].map(async ([manager, group]) => {
                const impl = PACKAGE_IMPLS[manager];
                if (impl.probeAll) {
                    try {
                        const map = await impl.probeAll(group);
                        for (const spec of group) {
                            probed.set(spec.id, map.get(spec.id) ?? null);
                        }
                    } catch (error) {
                        Logger.warn(
                            `[packages] ${manager} probeAll 失败：${errorMessage(error)}`,
                        );
                        for (const spec of group) probed.set(spec.id, null);
                    }
                    return;
                }
                await Promise.all(
                    group.map(async (spec) => {
                        try {
                            probed.set(spec.id, await impl.probe(spec));
                        } catch (error) {
                            Logger.warn(
                                `[packages] ${spec.id} probe 失败：${errorMessage(error)}`,
                            );
                            probed.set(spec.id, null);
                        }
                    }),
                );
            }),
        );
        return probed;
    }

    #requireSpec(id: string): PackageSpec {
        const spec = this.getSpec(id);
        if (!spec) {
            throw new Error(
                `[packages] 未知的软件 id "${id}"；请确认 ${id}.json 存在且合法。`,
            );
        }
        return spec;
    }

    /**
     * 同一 id 串行；不同 id 并行。
     *
     * 注意：`#locks` 永不清理（避免“先设后删”竞态），但这意味着长跑的
     * key 会常驻。语义上我们允许“固定集合的 business id”，几百个 key
     * 的 Map 内存开销可忽略。
     */
    #withLock<T>(id: string, job: () => Promise<T>): Promise<T> {
        const prev = this.#locks.get(id) ?? Promise.resolve();
        const next = prev.then(job, job);
        this.#locks.set(
            id,
            next.then(
                () => undefined,
                () => undefined,
            ),
        );
        return next;
    }

    #recordSuccess(spec: PackageSpec, version: string | undefined): void {
        this.state.set(spec.id, {
            manager: spec.manager,
            package: spec.package,
            lastEnsuredAt: Date.now(),
            version,
            lastError: undefined,
        });
    }

    #recordFailure(spec: PackageSpec, error: string): void {
        const prev = this.state.get(spec.id);
        this.state.set(spec.id, {
            manager: spec.manager,
            package: spec.package,
            lastEnsuredAt: prev?.lastEnsuredAt ?? 0,
            version: prev?.version,
            lastError: error,
        });
    }
}