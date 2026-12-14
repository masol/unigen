// packages/main/src/libs/packages/manager/manager.ts
//
// 生命周期：探测 → 安装 → 启动 → 卸载。所有"锁 / 节流 / 事件"都在这一层；
// 适配层（impl.ts）保持纯执行。
//
// ── listStatus 的缓冲语义 ───────────────────────────────────────
//
//   "列举安装哪些库的结果也应该缓冲，除非明确传入 force，否则一直使用
//    缓冲值就可以。"
//
// 因此 `listStatus` 的行为：
//   - 首次调用（`#statusCache === null`）→ 全量 probe 一次，写入缓存；
//   - 后续调用（缓存有效 + `force !== true`）→ 直接用缓存，**0 次 probe**；
//   - `force: true` → 跳过缓存，全量 probe，覆盖缓存；
//   - `ensure` / `ensureWithSpec` 成功 → **回填**该 id 的缓存；
//   - `uninstall` 成功 → 删除该 id 的缓存；
//   - `replaceSpecs`（外部 spec 热更）→ `#statusCache = null`。
//
// ── ensure / resolve 的缓存短路（本次新增） ─────────────────────
//
// 历史实现里 `ensure` / `resolve` **每次**都 `impl.probe`（子进程调用）。
// 对 MCP catalog 场景（`ensureMcpServer` 高频调用），这会带来明显延迟。
//
// 本次让 `ensure` / `resolve` 也查 `#statusCache`：
//   - 命中且非 `null` → 直接返回 `ready`（0 次 probe）；
//   - **仅**缓存 `ready` 结果，`null` 不缓存（避免 runtime 未就绪时
//     把「未装」固化到缓存，用户启用 runtime 后拿不到正确状态）。
//
// `ensureWithSpec` / `resolveWithSpec` 走**同一条** `#statusCache`
// （key 用 `spec.id`），保证 catalog 内联 spec 与 id 引用 spec 共享缓存。
//
// ── 内联 spec 入口（本次新增） ──────────────────────────────────
//
// `ensureWithSpec(spec, signal)` / `resolveWithSpec(spec)`：
//   - **不查** `specs` 表（不做 `#requireSpec`），直接用传入的 `spec`；
//   - 供 `$libs/mcp/ensure.ts` 的 `via: "manager"` 分支使用——
//     catalog entry 是**唯一真源**，不再需要独立的 `<userData>/packages/*.json`；
//   - `spec.id` 由调用方提供（用 catalogId 最自然），仅用于锁 + 缓存 key。
//
// ── 探测路径：单 spec vs 批量 ────────────────────────────────────
//
// `resolve(id)` / `ensure(id)` / `resolveWithSpec` / `ensureWithSpec` 走
// **单 spec probe**（缓存未命中时）。
// `listStatus()` 走**批量优先**：若 `impl.probeAll` 存在（uv），一次
// `probeAll(specs)` 拿全清单；结果也写回 `#statusCache`。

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
 *   - `#statusCache` 是**唯一**缓存层：`listStatus` 全量缓存，
 *     `ensure` / `resolve` 命中则短路。
 */
export class PackageManager {
    #locks = new Map<string, Promise<unknown>>();

    /**
     * probe 结果缓存。
     *
     * 语义：
     *   - `null` → 无缓存，下次必须 probe；
     *   - `Map<specId, ProbeResult | null>` → 有效，直接用；
     *   - **`null` 值**：仅在 `listStatus` 全量 probe 后作为「未装」
     *     的占位；`ensure` / `resolve` 遇到 `null` 会**重新 probe**
     *     （因为 `null` 可能是 runtime 未就绪引起的瞬时状态）。
     *
     * 生命周期：
     *   - `listStatus` 首次填充；
     *   - `ensure` / `ensureWithSpec` 成功 → 回填；
     *   - `uninstall` 成功 → 删除；
     *   - `replaceSpecs` → 清空（`= null`）。
     */
    #statusCache: Map<string, ProbeResult | null> | null = null;

    constructor(
        private specs: Map<string, PackageSpec>,
        private readonly state: PackageStateStore,
    ) { }

    /** 覆盖外部 spec（外部热更 / 测试友好）；不影响 state。 */
    replaceSpecs(specs: Map<string, PackageSpec>): void {
        this.specs = specs;
        // spec 集合变了 → probe 结果可能失效。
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

    // ── 公共入口：id 引用 ──────────────────────────────────────

    async ensure(id: string, signal?: AbortSignal): Promise<PackageStatus> {
        const spec = this.#requireSpec(id);
        return this.#ensureInternal(spec, signal);
    }

    async resolve(id: string): Promise<PackageStatus> {
        const spec = this.#requireSpec(id);
        return this.#resolveInternal(spec);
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
        return this.#uninstallInternal(spec);
    }

    // ── 公共入口：内联 spec（MCP catalog 用） ──────────────────
    //
    // 与上面 `ensure(id)` / `resolve(id)` 语义**完全一致**；唯一差异：
    //   - 不做 `#requireSpec(id)`（不查 specs 表）；
    //   - `spec` 由调用方构造，仅供本方法使用，**不落盘**。
    //
    // 锁 + 缓存的 key 都用 `spec.id`：
    //   - 保证「同一 catalog entry 多次 ensure」串行且共享缓存；
    //   - 与 `via: "package"` 引用式 spec 形成统一语义（同一个 id
    //     就是同一份包，无论从哪儿来）。

    async ensureWithSpec(
        spec: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus> {
        return this.#ensureInternal(spec, signal);
    }

    async resolveWithSpec(spec: PackageSpec): Promise<PackageStatus> {
        return this.#resolveInternal(spec);
    }

    async uninstallWithSpec(spec: PackageSpec): Promise<{ removed: boolean }> {
        return this.#uninstallInternal(spec);
    }

    /**
     * 探测全部软件状态。
     *
     * **缓存策略**：
     *   - 首次调用或 `force: true` → 全量 probe 并写缓存；
     *   - 否则用缓存（0 次 probe）；
     *   - 若缓存部分缺失（如 replaceSpecs 后集合变了），仅补 probe 缺失项。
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

        if (!this.#statusCache) {
            this.#statusCache = await this.#probeAllSpecs(specs);
        } else {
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

    // ── 内部：ensure / resolve / uninstall 统一实现 ────────────
    //
    // 三个内部方法都接受**完整 PackageSpec**（不管来源是 id 引用还是
    // 内联）。`ensure(id)` / `ensureWithSpec(spec)` 只是外壳差异，
    // 内核逻辑完全相同。

    async #ensureInternal(
        spec: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus> {
        const taskId = taskIdFor(spec.id);
        return this.#withLock(spec.id, async () => {
            const impl = PACKAGE_IMPLS[spec.manager];

            // ── 缓存短路 ──
            //
            // 命中且非 null → 之前已 probe 成功 → 直接 ready（0 次 probe）。
            // 命中但 null → 不短路（"null" 只表示"上次 probe 时未装"，
            // 那次 probe 可能是 runtime 未就绪引起的瞬时误报，重新 probe
            // 是唯一正确做法）。
            const cached = this.#statusCache?.get(spec.id);
            if (cached) {
                this.#recordSuccess(spec, cached.version);
                return {
                    status: "ready" as const,
                    executablePath: cached.executablePath,
                    version: cached.version,
                };
            }

            try {
                report(taskId, "probing", `正在检查 ${spec.name}…`, 5);
                // probe 是只读路径：runtime 未就绪 → null（视为未装）。
                // 不授权，不弹窗，慢路径留到 install。
                const found = await impl.probe(spec, signal);
                if (found) {
                    this.#recordSuccess(spec, found.version);
                    // 回填缓存：下一次 ensure 直接短路。
                    this.#cachePut(spec.id, found);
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
                // 回填缓存：下一次 ensure 直接短路。
                this.#cachePut(spec.id, after);
                complete(taskId, `${spec.name} 已就绪`);
                return {
                    status: "ready" as const,
                    executablePath: after.executablePath,
                    version: after.version,
                };
            } catch (error) {
                const message = errorMessage(error);
                this.#recordFailure(spec, message);
                // 失败 → 删缓存（"null" 里也有一份，不起作用了）。
                // **不**写 null 到缓存：写 null 会让后续短路逻辑
                // 误以为"已经确认未装"。
                this.#cacheDelete(spec.id);
                fail(taskId, `${spec.name} 安装失败`, message);
                Logger.error(
                    `[packages] ${spec.id} ensure 失败：${message}`,
                );
                return { status: "failed" as const, error: message };
            }
        });
    }

    async #resolveInternal(spec: PackageSpec): Promise<PackageStatus> {
        const impl = PACKAGE_IMPLS[spec.manager];

        // 与 #ensureInternal 一致：命中且非 null → 直接 ready。
        const cached = this.#statusCache?.get(spec.id);
        if (cached) {
            return {
                status: "ready",
                executablePath: cached.executablePath,
                version: cached.version,
            };
        }

        try {
            const found = await impl.probe(spec);
            if (!found) return { status: "failed", error: "尚未安装。" };
            // 回填缓存。
            this.#cachePut(spec.id, found);
            return {
                status: "ready",
                executablePath: found.executablePath,
                version: found.version,
            };
        } catch (error) {
            return { status: "failed", error: errorMessage(error) };
        }
    }

    async #uninstallInternal(spec: PackageSpec): Promise<{ removed: boolean }> {
        const taskId = taskIdFor(spec.id);
        return this.#withLock(spec.id, async () => {
            const impl = PACKAGE_IMPLS[spec.manager];
            try {
                report(taskId, "uninstalling", `正在卸载 ${spec.name}…`, 10);
                // uninstall 内部用 forRead 路径：runtime 未就绪时幂等成功。
                await impl.uninstall(spec);
                this.state.delete(spec.id);
                // 卸完 → 缓存失效（本次删除后，下次 ensure 会重新 probe）。
                this.#cacheDelete(spec.id);
                complete(taskId, `${spec.name} 已卸载`);
                return { removed: true };
            } catch (error) {
                const message = errorMessage(error);
                fail(taskId, `${spec.name} 卸载失败`, message);
                throw error;
            }
        });
    }

    // ── 内部：缓存操作 ────────────────────────────────────────

    #cachePut(id: string, found: ProbeResult): void {
        if (!this.#statusCache) return;
        this.#statusCache.set(id, found);
    }

    #cacheDelete(id: string): void {
        if (!this.#statusCache) return;
        // 用 delete 而不是 set(null)：
        //   - `null` 在 `listStatus` 里表示"全量 probe 后确认未装"，
        //     是**展示用**的占位；
        //   - `ensure` 只看**非 null** 的缓存（`#statusCache?.get(id)`
        //     为 truthy 才短路）；写 `null` 会让 `ensure` 每次重新
        //     probe，与不缓存等价 —— 但 `uninstall` 后的"未装"是
        //     **刚刚验证过**的状态，让 `listStatus` 立刻显示正确值
        //     更准确。所以这里**不**写 `null`，只 `delete`：
        //       · `uninstall` → 下次 `listStatus` 会重新 probe（正确）；
        //       · 下次 `ensure` 会重新 probe（正确，因为 runtime
        //         可能中途被换掉）。
        this.#statusCache.delete(id);
    }

    // ── 内部：批量 probe ──────────────────────────────────────

    /**
     * 按 manager 分组执行 probe（批量优先，回退逐个）。
     *
     * **不**做缓存维护—`listStatus` 由 `#probeAllSpecs` 的调用方负责。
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
     * 注意：`#locks` 永不清理（避免"先设后删"竞态），但这意味着长跑的
     * key 会常驻。语义上我们允许"固定集合的 business id"，几百个 key
     * 的内存开销可忽略。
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