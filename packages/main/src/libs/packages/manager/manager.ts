// packages/main/src/libs/packages/manager/manager.ts
//
// 生命周期：探测 → 安装 → 启动 → 卸载。锁 / 节流 / 事件都在这一层；
// 适配层（impl.ts）保持纯执行。
//
// ── ensure 的语义 ────────────────────────────────────────────
//
// 【核心不变式】"包安装"与"入口可执行"是两个**独立**阶段：
//
//   阶段 A：包管理安装（uv tool install / npm install）
//   阶段 B：入口探测（probe；按 executableMap → executable → 后缀 回退）
//
//   **阶段 A 成功就该立刻落盘**。阶段 B 失败**不**推翻 A 的结果。
//
// ── 进度心跳 ─────────────────────────────────────
//
//   问题：`uv tool install` / `npm install -g` / `uv tool list` / `npm ls`
//   均由 `runCommand` 一次性阻塞执行（返回语料后才 resolve），期间无任何
//   回调。若只依赖 impl 里两次 `onProgress`，客户端进度条会长时间定格。
//
//   方案：在 `manager.ts` 层做"阶段级心跳插值"（见 `ProgressTicker`）：
//     - 每个 `emit(...)` 到达后，用真实值刷新 ticker 的当前值；
//     - ticker 以 `intervalMs` 节拍向上限逼近，**永远不越界、不倒退**；
//     - 心跳上报使用的 phase / message 由 manager 掌握（**最新值**），
//       不用 ticker 创建时的闭包——避免阶段切换后"心跳仍上报旧阶段"。
//
//   `ProgressTicker` 只负责"数字的推进 + 上限 + 逼近"，不调 `report`；
//   这样 phase / message 永远取最新、上报次数可控、不会双发。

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

function clampPercent(n: number): number {
    if (!Number.isFinite(n)) return 0;
    return Math.min(100, Math.max(0, Math.round(n)));
}

/**
 * probe 缓存 key。
 *
 * **必须包含**会影响"入口是否存在"的所有字段（任一变化都必须让缓存失效）：
 *   - manager / package / executable / executableMap / managerPath。
 *
 * 不包含 name / description / argvTemplate / timeoutMs；
 * **不包含 spec.id**：id 是 Map 的 key，天然区分。
 */
function specProbeKey(spec: PackageSpec): string {
    return JSON.stringify([
        spec.manager,
        spec.package,
        spec.executable,
        spec.executableMap ?? null,
        spec.managerPath ?? "",
    ]);
}

/**
 * 判断两份 spec 的**安装相关部分**是否一致。
 */
function installIdentical(
    prev: PackageSpec,
    next: PackageSpec,
): boolean {
    return specProbeKey(prev) === specProbeKey(next);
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
 * 阶段上限的集中定义。
 *
 *   - `probing`   封顶 15（探测通常很快）；
 *   - `installing` 封顶 70（最慢一步，把 70% 留给它平滑爬）；
 *   - `verifying`  封顶 95（校验很快，剩 5% 留给完成跳满）。
 *
 * 未知 phase 回退到 `inited`（不会用到，只是保险）。
 */
const PHASE_CEILING: Record<string, number> = {
    probing: 15,
    installing: 70,
    verifying: 95,
    uninstalling: 90,
};

function ceilingFor(phase: string): number {
    return PHASE_CEILING[phase] ?? 70;
}

/**
 * 进度心跳器（**只管数字**）。
 *
 * 契约：
 *   - `emit(progress)`：真实事件。若 `progress >= current` 则更新 current；
 *     若倒退则忽略（阶段内的真实值只单调不减；阶段切换由外层新建 / attach）。
 *   - `attach(ceiling)`：更新上限（阶段切换时）。
 *   - `tick()`：心跳步进一次。距上限越远步长越大（8%），越近越小，
 *     直到无限接近 / 等于上限。
 *   - `stop()`：清 interval，幂等。
 *
 * **不**回调上层——上层用 `whileRunning()` 里的 interval 自行拉取 `current`，
 * 从而永远拿到最新的 phase / message（避免闭包过期）。
 */
class ProgressTicker {
    #current: number;
    #ceiling: number;
    #timer: NodeJS.Timeout | null = null;
    readonly #intervalMs: number;
    readonly #onTick: (value: number) => void;

    constructor(
        initial: number,
        ceiling: number,
        onTick: (value: number) => void,
        intervalMs = 700,
    ) {
        this.#current = clampPercent(initial);
        this.#ceiling = clampPercent(Math.max(ceiling, this.#current));
        this.#onTick = onTick;
        this.#intervalMs = intervalMs;
        this.#start();
    }

    get current(): number {
        return this.#current;
    }

    get ceiling(): number {
        return this.#ceiling;
    }

    attach(ceiling: number): void {
        const next = clampPercent(Math.max(ceiling, this.#current));
        if (next === this.#ceiling) return;
        this.#ceiling = next;
        if (
            this.#current < this.#ceiling &&
            this.#timer === null
        ) {
            this.#start();
        }
    }

    emit(progress: number): void {
        const next = clampPercent(progress);
        if (next <= this.#current) return;
        this.#current = next;
        this.#onTick(this.#current);
        if (this.#current >= this.#ceiling) this.stop();
        else if (this.#timer === null) this.#start();
    }

    /** 心跳推进一次。public 便于测试。 */
    step(): void {
        if (this.#current >= this.#ceiling) {
            this.stop();
            return;
        }
        const gap = this.#ceiling - this.#current;
        const step = Math.max(1, Math.ceil(gap * 0.08));
        this.#current = Math.min(this.#ceiling, this.#current + step);
        this.#onTick(this.#current);
        if (this.#current >= this.#ceiling) this.stop();
    }

    stop(): void {
        if (this.#timer) {
            clearInterval(this.#timer);
            this.#timer = null;
        }
    }

    #start(): void {
        if (this.#timer) return;
        if (this.#current >= this.#ceiling) return;
        this.#timer = setInterval(() => this.step(), this.#intervalMs);
        // 让 timer 不阻塞 Node 退出（Electron 主进程场景尤其重要）。
        this.#timer.unref?.();
    }
}

/**
 * 全局单例管理器。
 *
 * 关键保证：
 *   - **同一 id 的 `ensure` / `uninstall` 串行**（`#locks`）；
 *   - **不同 id 之间不排队**；
 *   - `resolve` / `exec` / `listStatus` 不加锁（只读或短暂读后启动进程）；
 *   - `#statusCache` 是**唯一**缓存层。
 */
export class PackageManager {
    #locks = new Map<string, Promise<unknown>>();

    #statusCache: Map<string, StatusCacheEntry> | null = null;

    #activeInstalls = new Map<string, ActiveInstallRecord>();

    constructor(private readonly state: PackageStateStore) { }

    // ── 公共入口：列表 / 快照 ────────────────────────────────

    /**
     * 返回全部已持久化的软件定义。
     *
     * 新机制下不存在内建 spec；来源只有 `ensureWithSpec` 成功过的记录。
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

        const ensured = await this.ensure(id);
        if (ensured.status !== "ready") {
            throw new Error(
                `[packages] ${id} 未就绪：${ensured.status === "failed"
                    ? ensured.error
                    : "installing"
                }`,
            );
        }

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
                return !entry || entry.specKey !== specProbeKey(spec);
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

    snapshot(): Array<{
        spec: PackageSpec;
        state: PackageStateRecord | undefined;
    }> {
        return this.listSpecs().map((spec) => ({
            spec,
            state: this.state.get(spec.id),
        }));
    }

    // ── 内部：ensure ─────────────────────────────────────────

    async #ensureInternal(
        spec: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus> {
        const taskId = taskIdFor(spec.id);
        const displayName = packageDisplayName(spec);

        /**
         * 统一上报通道（task-progress + activeInstalls）。
         *
         * 心跳和真实事件共享此函数；phase / message 由调用点的**最新值**
         * 决定，不缓存闭包。
         */
        const pipe = (
            phase: string,
            message: string,
            progress: number,
        ): void => {
            const p = clampPercent(progress);
            report(taskId, phase, message, p);
            const prev = this.#activeInstalls.get(spec.id);
            this.#activeInstalls.set(spec.id, {
                spec,
                phase,
                message,
                progress: p,
                startedAt: prev?.startedAt ?? Date.now(),
            });
        };

        /**
         * 当前阶段变量 —— 由 `emit()` 更新；心跳 tick 时读取最新值。
         * 这样心跳永远上报**当前**的 phase / message。
         */
        let currentPhase = "probing";
        let currentMessage = `正在检查 ${displayName}…`;

        const ticker = new ProgressTicker(
            0,
            ceilingFor("probing"),
            (value) => pipe(currentPhase, currentMessage, value),
        );

        /**
         * 真实事件：更新阶段变量 → 刷新 ticker（真实值优先）→ 单次上报。
         *
         * 注意：`ticker.emit()` 在进度**前进**时会触发 `onTick → pipe`，
         * 此时 ticker 的 onTick 用的是最新的 currentPhase / currentMessage
         * （因为 ticker 持的是闭包，读的是 `currentPhase` 变量而非值）。
         * 我们随后再 `pipe()` 一次是为了在两件事上兜底：
         *   1. 真实值等于或小于 ticker 当前值时（`emit` 被吞），也能上报；
         *   2. 保证真实 message 一定送达——即使 tick 没触发。
         * 双发是幂等的（task-progress 本身幂等），但为了减少事件量，
         * 当 `ticker.emit` 内部触发过，可以跳过外层 pipe。这里选择
         * **始终 pipe 一次**（正确性优先于事件量），并在 ticker.emit
         * 时**允许**它触发（阶段切换时值通常会前进，双发也就两次）。
         */
        const emit = (
            phase: string,
            message: string,
            progress: number,
        ): void => {
            currentPhase = phase;
            currentMessage = message;
            ticker.attach(ceilingFor(phase));
            ticker.emit(progress);
            pipe(phase, message, progress);
        };

        return this.#withLock(spec.id, async () => {
            const impl = PACKAGE_IMPLS[spec.manager];
            const probeKey = specProbeKey(spec);

            // ── 缓存短路 ──
            const cached = this.#statusCache?.get(spec.id);
            if (
                cached &&
                cached.specKey === probeKey &&
                cached.result
            ) {
                const found = cached.result;
                this.#recordSuccess(spec, found.version);
                ticker.stop();
                return {
                    status: "ready" as const,
                    executablePath: found.executablePath,
                    version: found.version,
                };
            }

            // ── 已安装记录检查 ──
            const persisted = this.state.get(spec.id);
            const installedAlready =
                !!persisted &&
                persisted.lastEnsuredAt > 0 &&
                installIdentical(persisted.spec, spec);

            try {
                if (installedAlready) {
                    emit("probing", `正在检查 ${displayName}…`, 5);
                    const found = await impl.probe(spec, signal);
                    if (found) {
                        this.#recordSuccess(spec, found.version);
                        this.#cachePut(spec, found);
                        ticker.stop();
                        complete(taskId, `${displayName} 已就绪`);
                        return {
                            status: "ready" as const,
                            executablePath: found.executablePath,
                            version: found.version,
                        };
                    }

                    // ── 方案 B：probe 未命中时二次确认「包是否真的丢了」 ──
                    let productMissing = false;
                    try {
                        productMissing = !(await impl.isInstalled(spec));
                    } catch (error) {
                        Logger.warn(
                            `[packages] ${spec.id} isInstalled 检查失败，保守按"入口不匹配"处理：` +
                            errorMessage(error),
                        );
                        productMissing = false;
                    }

                    if (productMissing) {
                        Logger.info(
                            `[packages] ${spec.id} 安装产物已丢失（isInstalled=false），` +
                            `自动重装（原 lastEnsuredAt=${persisted?.lastEnsuredAt ?? "?"}）。`,
                        );
                        this.#cacheDelete(spec.id);
                        // 落到下方完整流程。
                    } else {
                        const hint = buildEntryHint(spec);
                        const message =
                            `软件包 ${displayName} 已安装，但探测不到入口；` +
                            `请检查 spec.executable 或 spec.executableMap。${hint}`;
                        this.#cacheDelete(spec.id);
                        this.#recordFailure(spec, message);
                        ticker.stop();
                        fail(taskId, `${displayName} 入口不存在`, message);
                        Logger.warn(`[packages] ${spec.id} ${message}`);
                        return { status: "failed" as const, error: message };
                    }
                }

                // ── 完整流程（阶段 A + B） ──
                emit("probing", `正在检查 ${displayName}…`, 5);
                const found = await impl.probe(spec, signal);
                if (found) {
                    this.#recordSuccess(spec, found.version);
                    this.#cachePut(spec, found);
                    ticker.stop();
                    complete(taskId, `${displayName} 已就绪`);
                    return {
                        status: "ready" as const,
                        executablePath: found.executablePath,
                        version: found.version,
                    };
                }

                emit("installing", `正在安装 ${displayName}…`, 15);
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

                // 立刻落盘（含"安装已完成"这一事实）。
                this.#recordSuccess(spec, undefined);

                emit("verifying", `正在校验 ${displayName}…`, 85);
                const after = await impl.probe(spec, signal);
                if (!after) {
                    const hint = buildEntryHint(spec);
                    const message =
                        `安装完成但探测不到入口 "${spec.executable}"。` +
                        `请检查 spec.executable 或 spec.executableMap。${hint}`;
                    this.#recordFailure(spec, message);
                    this.#cacheDelete(spec.id);
                    ticker.stop();
                    fail(taskId, `${displayName} 入口不存在`, message);
                    Logger.error(`[packages] ${spec.id} ${message}`);
                    return { status: "failed" as const, error: message };
                }

                this.#recordSuccess(spec, after.version);
                this.#cachePut(spec, after);
                ticker.stop();
                complete(taskId, `${displayName} 已就绪`);
                return {
                    status: "ready" as const,
                    executablePath: after.executablePath,
                    version: after.version,
                };
            } catch (error) {
                const message = errorMessage(error);
                this.#recordFailure(spec, message);
                this.#cacheDelete(spec.id);
                ticker.stop();
                fail(taskId, `${displayName} 处理失败`, message);
                Logger.error(
                    `[packages] ${spec.id} ensure 失败：${message}`,
                );
                return { status: "failed" as const, error: message };
            } finally {
                ticker.stop();
                this.#activeInstalls.delete(spec.id);
            }
        });
    }

    async #resolveInternal(spec: PackageSpec): Promise<PackageStatus> {
        const impl = PACKAGE_IMPLS[spec.manager];
        const probeKey = specProbeKey(spec);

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

            let currentMessage = `正在卸载 ${displayName}…`;
            const ticker = new ProgressTicker(
                10,
                ceilingFor("uninstalling"),
                (value) =>
                    report(taskId, "uninstalling", currentMessage, value),
            );
            try {
                report(
                    taskId,
                    "uninstalling",
                    currentMessage,
                    10,
                );
                await impl.uninstall(spec);
                this.state.delete(spec.id);
                this.#cacheDelete(spec.id);
                ticker.stop();
                complete(taskId, `${displayName} 已卸载`);
                return { removed: true };
            } catch (error) {
                ticker.stop();
                const message = errorMessage(error);
                currentMessage = message;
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
        this.#statusCache.delete(id);
    }

    // ── 内部：批量 probe ──────────────────────────────────────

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
     * `#locks` 永不清理（避免"先设后删"竞态）；允许"固定集合 of business id"。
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
        const prev = this.state.get(spec.id);
        const keepVersion = version ?? prev?.version;
        this.state.set(spec.id, {
            spec,
            manager: spec.manager,
            package: spec.package,
            lastEnsuredAt: Date.now(),
            version: keepVersion,
            lastError: undefined,
        });
    }

    #recordFailure(spec: PackageSpec, error: string): void {
        const prev = this.state.get(spec.id);
        if (!prev) {
            // 未成功安装过的包不因一次失败进入"已安装清单"。
            return;
        }
        this.state.set(spec.id, {
            ...prev,
            lastError: error,
        });
    }
}

/**
 * 入口不匹配时的提示。列出 spec 里配置的路径候选，帮助用户定位：
 *   - 若某平台的 `executableMap` 缺失，提示平台名；
 *   - 若 `executable` 与平台后缀同名的可能性，给出 Windows 常见情况。
 */
function buildEntryHint(spec: PackageSpec): string {
    const parts: string[] = [];
    const explicit = spec.executableMap?.[process.platform];
    if (explicit) {
        parts.push(
            `当前已配置 platforms["${process.platform}"]="${explicit}"；` +
            `实际安装中未找到该文件。`,
        );
    } else if (spec.executableMap && Object.keys(spec.executableMap).length > 0) {
        parts.push(
            `当前平台 ${process.platform} 未在 executableMap 中声明，` +
            `使用基础入口 "${spec.executable}"。`,
        );
    }
    if (process.platform === "win32") {
        parts.push(
            `Windows 下已尝试自动补齐后缀（.cmd / .ps1 / .bat）。` +
            `若入口确实是其它名字，请显式配置 executableMap["win32"]。` +
            `注意：.ps1 不能直接被 spawn —— 需要在 MCP 侧用 powershell 包装。`,
        );
    }
    return parts.join(" ");
}