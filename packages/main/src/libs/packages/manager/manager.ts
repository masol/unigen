// packages/main/src/libs/packages/manager/manager.ts
//
// 生命周期：探测 → 安装 → 启动 → 卸载。所有“锁 / 节流 / 事件”都在这一层；
// 适配层（impl.ts）保持纯执行。
//
// ── 新机制：ensureWithSpec 是唯一安装入口 ─────────────────────
//
// 内建 spec、外部 `<userData>/packages/*.json` spec 均已移除。
// 依赖方（MCP 等）通过 `ensureWithSpec(spec)` 安装；成功后完整 spec
// 由 `#recordSuccess()` 持久化到 `PackageStateStore`。
//
// `listSpecs()` / `getSpec()` / `listStatus()` 都从持久化 state 读取候选
// 清单，因此 `ensureWithSpec` 安装的未知包可以在 UI / 查询接口中显示。
//
// ── listStatus 的缓冲语义 ───────────────────────────────────────
//
//   “列举安装哪些库的结果也应该缓冲，除非明确传入 force，否则一直使用
//    缓冲值就可以。”
//
// 因此 `listStatus` 的行为：
//   - 首次调用（`#statusCache === null`）→ 全量 probe 一次，写入缓存；
//   - 后续调用（缓存有效 + `force !== true`）→ 直接用缓存，**0 次 probe**；
//   - `force: true` → 跳过缓存，全量 probe，覆盖缓存；
//   - `ensure` / `ensureWithSpec` 成功 → **回填**该 id 的缓存；
//   - `uninstall` 成功 → 删除该 id 的缓存。
//
// ── ensure / resolve 的缓存短路 ─────────────────────────────
//
// `ensure` / `resolve` 会查 `#statusCache`：
//   - 命中且 key 匹配、result 非 null → 直接返回 `ready`（0 次 probe）；
//   - **仅**缓存 `ready` 结果用于短路，`null` 不短路（避免 runtime 未就绪时
//     把“未装”固化到缓存）。
//
// `ensureWithSpec` / `resolveWithSpec` 走**同一条** `#statusCache`
// （key 用 `spec.id`），但缓存 entry 会带 `specKey`，避免同一 id 换 spec
// 后错误复用旧 probe 结果。
//
// ── 进度通知 ────────────────────────────────────────────────
//
// 所有进度点通过 `report(taskId, phase, message, progress)` 上报
// task-progress（历史机制，客户端回退 / 全局面板都以此为基线）。
// taskId 固定为 `packages:<spec.id>`；完成 / 失败分别通过
// `complete` / `fail` 收尾。
//
// ── activeInstalls ──────────────────────────────────────────
//
// 为客户端“初次挂载 / 重新挂载”提供基线：`listActiveInstalls()` 返回
// 当前正在安装的 { spec, phase, message, progress, startedAt } 快照。
// 生命周期：
//   - `#ensureInternal` 内**首次** `emit` 时注册 entry；
//   - 成功 / 失败 → `finally` 删除 entry；
//   - `#uninstallInternal` 不注册（语义上不是“安装”）。

import { runCommand } from "$libs/coderuntime/tools/utils/exec.js";
import { expandArgvTemplate } from "$libs/toolspec/variables.js";
import { complete, fail, report } from "$libs/utils/task-progress.js";
import Logger from "electron-log/main.js";
import type { PackageStateRecord, PackageStateStore } from "../store.js";
import {
    assertPackageSpec,
    normalizePackageSpec,
    packageDisplayName,
    type PackageExecOptions,
    type PackageExecResult,
    type PackageManagerId,
    type PackageSpec,
    type PackageStatus,
} from "../types.js";
import { PACKAGE_IMPLS, type ProbeResult } from "./impl.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function taskIdFor(id: string): string {
    return `packages:${id}`;
}

/**
 * probe 缓存 key。
 *
 * 只包含会影响“安装产物是否存在 / 入口路径”的字段：
 *   - manager / package / executable / managerPath；
 *
 * 不包含 name / description / argvTemplate / timeoutMs：
 *   - 这些字段变化不应触发重装；
 *   - 但 `ensureWithSpec` 命中缓存时会 `#recordSuccess(spec)`，从而更新
 *     持久化 spec。
 */
function specProbeKey(spec: PackageSpec): string {
    return JSON.stringify([
        spec.manager,
        spec.package,
        spec.executable,
        spec.managerPath ?? "",
    ]);
}

interface StatusCacheEntry {
    specKey: string;
    result: ProbeResult | null;
}

interface ActiveInstallRecord {
    spec: PackageSpec;
    phase: string;
    message: string;
    progress: number;
    startedAt: number;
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
     *   - `Map<specId, StatusCacheEntry>` → 有效，直接用；
     *   - entry.result 为 `null`：表示“上次 probe 时未装”；`ensure` /
     *     `resolve` 遇到 `null` 会重新 probe（因为可能是 runtime 未就绪
     *     引起的瞬时状态），`listStatus` 则展示为 failed。
     */
    #statusCache: Map<string, StatusCacheEntry> | null = null;

    /**
     * 当前正在进行的安装（供 `listActiveInstalls()` 查询）。
     *
     * 关键不变量：
     *   - 仅在 `#ensureInternal` 首次 `emit` 时写入；
     *   - 无论成功 / 失败 / 取消都会在 `finally` 里清除；
     *   - `#uninstallInternal` **不**注册（避免混淆“安装”与“卸载”）。
     */
    #activeInstalls = new Map<string, ActiveInstallRecord>();

    constructor(private readonly state: PackageStateStore) { }

    /**
     * 返回全部已持久化的软件定义。
     *
     * 新机制下不存在内建 spec；这里的来源只有 `commit` 过的
     * `ensureWithSpec(spec)`。
     */
    listSpecs(): PackageSpec[] {
        return this.state
            .listSpecs()
            .slice()
            .sort((a, b) => a.id.localeCompare(b.id));
    }

    getSpec(id: string): PackageSpec | undefined {
        return this.state.getSpec(id);
    }

    /**
     * 当前**正在安装**的软件包快照。
     *
     * 返回值是浅拷贝（每行独立对象），调用方对行的修改不会波及内部
     * `#activeInstalls`；但 `spec` 字段是共享引用（与 `snapshot()` 一致）。
     * 调用方**不应**修改 `spec`。
     */
    listActiveInstalls(): Array<{
        id: string;
        spec: PackageSpec;
        phase: string;
        message: string;
        progress: number;
        startedAt: number;
    }> {
        return [...this.#activeInstalls.values()].map((v) => ({
            id: v.spec.id,
            spec: v.spec,
            phase: v.phase,
            message: v.message,
            progress: v.progress,
            startedAt: v.startedAt,
        }));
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
                `[packages] ${id} 未就绪：${ensured.status === "failed"
                    ? ensured.error
                    : "installing"
                }`,
            );
        }

        // ② 组装 argv。
        const template = spec.argvTemplate ?? [];
        const expanded = options.argv
            ? options.argv
            : expandArgvTemplate(template, {
                exe: ensured.executablePath,
                exeByName: {
                    [spec.executable]: ensured.executablePath,
                },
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
    //   - 不做 `#requireSpec(id)`（不查 state 表）；
    //   - `spec` 由调用方构造，成功后持久化到 state。
    //
    // 锁 + 缓存的 key 都用 `spec.id`：
    //   - 保证「同一 catalog entry 多次 ensure」串行且共享缓存；
    //   - 与 `via: "package"` 引用式 spec 形成统一语义（同一个 id
    //     就是同一份包，无论从哪儿来）。

    async ensureWithSpec(
        input: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus> {
        const origin = `ensureWithSpec(${typeof input?.id === "string" ? input.id : "?"
            })`;
        assertPackageSpec(input, origin);
        const spec = normalizePackageSpec(input);
        return this.#ensureInternal(spec, signal);
    }

    async resolveWithSpec(input: PackageSpec): Promise<PackageStatus> {
        const origin = `resolveWithSpec(${typeof input?.id === "string" ? input.id : "?"
            })`;
        assertPackageSpec(input, origin);
        return this.#resolveInternal(normalizePackageSpec(input));
    }

    async uninstallWithSpec(
        input: PackageSpec,
    ): Promise<{ removed: boolean }> {
        const origin = `uninstallWithSpec(${typeof input?.id === "string" ? input.id : "?"
            })`;
        assertPackageSpec(input, origin);
        return this.#uninstallInternal(normalizePackageSpec(input));
    }

    /**
     * 探测全部已持久化软件状态。
     *
     * **缓存策略**：
     *   - 首次调用或 `force: true` → 全量 probe 并写缓存；
     *   - 否则用缓存（0 次 probe）；
     *   - 若缓存部分缺失或 specKey 不匹配，仅补 probe 缺失项。
     */
    async listStatus(
        options: { installedOnly?: boolean; force?: boolean } = {},
    ): Promise<
        Array<{
            spec: PackageSpec;
            state?: PackageStateRecord;
            status: PackageStatus;
        }>
    > {
        const specs = this.listSpecs();

        if (options.force) {
            this.#statusCache = null;
        }

        if (!this.#statusCache) {
            const probed = await this.#probeAllSpecs(specs);
            this.#statusCache = new Map();
            for (const spec of specs) {
                this.#statusCache.set(spec.id, {
                    specKey: specProbeKey(spec),
                    result: probed.get(spec.id) ?? null,
                });
            }
        } else {
            const needProbe = specs.filter((spec) => {
                const entry = this.#statusCache!.get(spec.id);
                return (
                    !entry || entry.specKey !== specProbeKey(spec)
                );
            });

            if (needProbe.length > 0) {
                const probed = await this.#probeAllSpecs(needProbe);
                for (const spec of needProbe) {
                    this.#statusCache.set(spec.id, {
                        specKey: specProbeKey(spec),
                        result: probed.get(spec.id) ?? null,
                    });
                }
            }

            // 清掉已不在 state 中的缓存项，避免 id 被复用后残留。
            const alive = new Set(specs.map((spec) => spec.id));
            for (const id of this.#statusCache.keys()) {
                if (!alive.has(id)) this.#statusCache.delete(id);
            }
        }

        const rows = specs.map((spec) => {
            const entry = this.#statusCache!.get(spec.id);
            const found = entry?.result ?? null;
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
        state: PackageStateRecord | undefined;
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
        const displayName = packageDisplayName(spec);

        /**
         * 统一 emit：写 task-progress + 更新 activeInstalls。
         *
         * 两件事必须同频：
         *   - `report`：全局 task-progress（历史机制，客户端订阅即可）；
         *   - `#activeInstalls`：当前正在安装的基线。
         *
         * `startedAt` 用“首次 emit 时的 now”，多次 emit 不重置 —— 这样
         * 客户端展示“已用多久”时不会跳动。
         */
        const emit = (
            phase: string,
            message: string,
            progress: number,
        ): void => {
            report(taskId, phase, message, progress);
            const prev = this.#activeInstalls.get(spec.id);
            this.#activeInstalls.set(spec.id, {
                spec,
                phase,
                message,
                progress,
                startedAt: prev?.startedAt ?? Date.now(),
            });
        };

        return this.#withLock(spec.id, async () => {
            const impl = PACKAGE_IMPLS[spec.manager];
            const probeKey = specProbeKey(spec);

            // ── 缓存短路 ──
            //
            // 命中、specKey 匹配且 result 非 null → 之前已 probe 成功 →
            // 直接 ready（0 次 probe）。注意同一 id 换 spec 时 key 不匹配，
            // 不会错误复用旧结果。
            const cached = this.#statusCache?.get(spec.id);
            if (
                cached &&
                cached.specKey === probeKey &&
                cached.result
            ) {
                const found = cached.result;
                this.#recordSuccess(spec, found.version);
                return {
                    status: "ready" as const,
                    executablePath: found.executablePath,
                    version: found.version,
                };
            }

            try {
                emit("probing", `正在检查 ${displayName}…`, 5);
                // probe 是只读路径：runtime 未就绪 → null（视为未装）。
                // 不授权，不弹窗，慢路径留到 install。
                const found = await impl.probe(spec, signal);
                if (found) {
                    this.#recordSuccess(spec, found.version);
                    // 回填缓存：下一次 ensure 直接短路。
                    this.#cachePut(spec, found);
                    return {
                        status: "ready" as const,
                        executablePath: found.executablePath,
                        version: found.version,
                    };
                }

                // 未装 → 进入 install 阶段（会走授权链）。
                emit(
                    "installing",
                    `正在安装 ${displayName}…`,
                    15,
                );
                await impl.install(spec, signal, (progress) => {
                    emit(
                        progress.phase,
                        progress.message,
                        progress.progress,
                    );
                });
                if (signal?.aborted) {
                    throw new Error("安装已取消。");
                }

                emit(
                    "verifying",
                    `正在校验 ${displayName}…`,
                    85,
                );
                const after = await impl.probe(spec, signal);
                if (!after) {
                    throw new Error(
                        `安装完成但探测不到入口 "${spec.executable}"。` +
                        `请检查 spec.executable 是否与 ${spec.manager} 安装结果一致。`,
                    );
                }
                this.#recordSuccess(spec, after.version);
                // 回填缓存：下一次 ensure 直接短路。
                this.#cachePut(spec, after);
                complete(taskId, `${displayName} 已就绪`);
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
                // 误以为“已经确认未装”。
                this.#cacheDelete(spec.id);
                fail(taskId, `${displayName} 安装失败`, message);
                Logger.error(
                    `[packages] ${spec.id} ensure 失败：${message}`,
                );
                return { status: "failed" as const, error: message };
            } finally {
                // 安装结束（无论成功 / 失败 / 取消）→ 从 activeInstalls 移除。
                // 客户端通过任务进度事件感知完成；本处仅清理基线。
                this.#activeInstalls.delete(spec.id);
            }
        });
    }

    async #resolveInternal(spec: PackageSpec): Promise<PackageStatus> {
        const impl = PACKAGE_IMPLS[spec.manager];
        const probeKey = specProbeKey(spec);

        // 与 #ensureInternal 一致：命中、key 匹配且 result 非 null → ready。
        const cached = this.#statusCache?.get(spec.id);
        if (
            cached &&
            cached.specKey === probeKey &&
            cached.result
        ) {
            const found = cached.result;
            return {
                status: "ready",
                executablePath: found.executablePath,
                version: found.version,
            };
        }

        try {
            const found = await impl.probe(spec);
            if (!found) return { status: "failed", error: "尚未安装。" };
            // 回填缓存。
            this.#cachePut(spec, found);
            return {
                status: "ready",
                executablePath: found.executablePath,
                version: found.version,
            };
        } catch (error) {
            return { status: "failed", error: errorMessage(error) };
        }
    }

    async #uninstallInternal(
        spec: PackageSpec,
    ): Promise<{ removed: boolean }> {
        const taskId = taskIdFor(spec.id);
        const displayName = packageDisplayName(spec);

        return this.#withLock(spec.id, async () => {
            const impl = PACKAGE_IMPLS[spec.manager];
            try {
                report(
                    taskId,
                    "uninstalling",
                    `正在卸载 ${displayName}…`,
                    10,
                );
                // uninstall 内部用 forRead 路径：runtime 未就绪时幂等成功。
                await impl.uninstall(spec);
                this.state.delete(spec.id);
                // 卸完 → 缓存失效（本次删除后，下次 ensure 会重新 probe）。
                this.#cacheDelete(spec.id);
                complete(taskId, `${displayName} 已卸载`);
                return { removed: true };
            } catch (error) {
                const message = errorMessage(error);
                fail(taskId, `${displayName} 卸载失败`, message);
                throw error;
            }
        });
    }

    // ── 内部：缓存操作 ────────────────────────────────────────

    #cachePut(spec: PackageSpec, found: ProbeResult): void {
        if (!this.#statusCache) {
            this.#statusCache = new Map();
        }
        this.#statusCache.set(spec.id, {
            specKey: specProbeKey(spec),
            result: found,
        });
    }

    #cacheDelete(id: string): void {
        if (!this.#statusCache) return;
        // 用 delete 而不是 set(null)：
        //   - `null` 在 `listStatus` 里表示“全量 probe 后确认未装”，
        //     是**展示用**的占位；
        //   - `ensure` 只看**非 null** 的缓存；写 `null` 会让 `ensure`
        //     每次重新 probe。
        this.#statusCache.delete(id);
    }

    // ── 内部：批量 probe ──────────────────────────────────────

    /**
     * 按 manager 分组执行 probe（批量优先，回退逐个）。
     *
     * **不**做缓存维护—`listStatus` 由调用方负责。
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
                            `[packages] ${manager} probeAll 失败：${errorMessage(
                                error,
                            )}`,
                        );
                        for (const spec of group) {
                            probed.set(spec.id, null);
                        }
                    }
                    return;
                }
                await Promise.all(
                    group.map(async (spec) => {
                        try {
                            probed.set(spec.id, await impl.probe(spec));
                        } catch (error) {
                            Logger.warn(
                                `[packages] ${spec.id} probe 失败：${errorMessage(
                                    error,
                                )}`,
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
                `[packages] 未知的软件 id "${id}"；请先通过 ensureWithSpec 安装并持久化该软件。`,
            );
        }
        return spec;
    }

    /**
     * 同一 id 串行；不同 id 并行。
     *
     * 注意：`#locks` 永不清理（避免“先设后删”竞态），但这意味着长跑的
     * key 会常驻。语义上我们允许“固定集合的 business id”，几百个 key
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
            spec,
            manager: spec.manager,
            package: spec.package,
            lastEnsuredAt: Date.now(),
            version,
            lastError: undefined,
        });
    }

    #recordFailure(spec: PackageSpec, error: string): void {
        const prev = this.state.get(spec.id);
        if (!prev) {
            // 未成功持久化过的包不因为一次失败进入“已安装清单”。
            // 进度 / 失败信息仍通过 task-progress 的 fail 事件通知客户端。
            return;
        }
        this.state.set(spec.id, {
            ...prev,
            lastError: error,
        });
    }
}