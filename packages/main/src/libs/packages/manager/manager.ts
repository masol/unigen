// packages/main/src/libs/packages/manager/manager.ts
//
// 生命周期：探测 → 安装 → 启动 → 卸载。锁 / 节流 / 事件都在这一层；
// 适配层（impl.ts）保持纯执行。
//
// ── 关键约定（与 env 占位符相关）──────────────────────────────
//
//   【安装 / ensure 期】**解析 + 校验**：`#finalizeEnv` 遍历 `spec.env`，
//   识别 `||<key>||` 依赖占位符 → 调 `DEPENDENCY_RESOLVERS[<key>]` 解析为
//   真实路径（resolver 内部做 `fs.stat().isFile()` 检查）→ 回写 `spec.env`
//   并持久化到 `_state.json`。同时写 `spec.envDeps` 记录 key→placeholder。
//
//   【安装 / ensure 期】**跳过**运行期 cwd 占位符（`||cwd||`）：
//   它的值依赖于当前请求所属项目的 cwd，不能在这里解析并持久化；
//   由 `mcp/connection.ts` 在连接期按项目 cwd 替换（详见该文件与
//   `$libs/packages/env-placeholder.ts`）。`#finalizeEnv` 通过
//   `isRuntimeCwdPlaceholderValue` 排除它，不会把它当作未知依赖报错，
//   也不写入 `envDeps`。
//
//   【运行 / exec 期】**不做任何校验**：`exec()` 里 `env = { ...process.env,
//   ...spec.env, ...options.env }` 是纯 raw spread；`spec.env` 已是 resolved
//   的绝对路径（依赖占位符已经被替换）；运行期 cwd 占位符非 MCP 场景会被
//   原样透传（本仓库唯一消费点是 mcp 连接层）。
//
//   为什么这样分层：解析可能很慢（下载浏览器），必须只在 ensure 期做一次，
//   之后持久化；反之 exec 是热路径，不能每次都 stat / 网络检查。

import { runCommand } from "$libs/coderuntime/tools/utils/exec.js";
import { expandArgvTemplate } from "$libs/toolspec/variables.js";
import { complete, fail, report } from "$libs/utils/task-progress.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
// ✨ env 占位符的唯一真相源（mcp / packages 共用；详见该文件注释）。
//   原先是 `from "./deps/types.js"`（deps/types 里的本地定义）——
//   消灭「两处真相源」后统一走 canonical 文件。
//   `isRuntimeCwdPlaceholderValue` 用于排除运行期 cwd 占位符（||cwd||），
//   避免在 ensure 期被当作未知依赖占位符抛错。
import {
    PLACEHOLDER_ENV_RE,
    isRuntimeCwdPlaceholderValue,
} from "../env-placeholder.js";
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
import { DEPENDENCY_RESOLVERS } from "./deps/index.js";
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

async function isRegularFile(path: string): Promise<boolean> {
    try {
        const stat = await fs.stat(path);
        return stat.isFile();
    } catch {
        return false;
    }
}

/**
 * probe 缓存 key。
 *
 * **必须包含**会影响"入口是否存在"的所有字段（任一变化都必须让缓存失效）：
 *   - manager / package / executable / executableMap / managerPath。
 *
 * 不包含 name / description / argvTemplate / timeoutMs / env / envDeps；
 * **不包含 spec.id**：id 是 Map 的 key，天然区分。
 *
 * `env` / `envDeps` 不参与 key —— env 变化**不**影响 probe（入口还在 /
 * 不在由 executable 决定）；env 的变化由 `#finalizeEnv` 单独处理（缓存
 * 命中时也会走一遍，见下游注释）。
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

const PHASE_CEILING: Record<string, number> = {
    probing: 15,
    installing: 70,
    /** 依赖解析阶段（`#finalizeEnv` 里 `emit("resolving-deps", ...)`）。 */
    "resolving-deps": 85,
    verifying: 95,
    uninstalling: 90,
};

function ceilingFor(phase: string): number {
    return PHASE_CEILING[phase] ?? 70;
}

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
        this.#timer.unref?.();
    }
}

export class PackageManager {
    #locks = new Map<string, Promise<unknown>>();

    #statusCache: Map<string, StatusCacheEntry> | null = null;

    #activeInstalls = new Map<string, ActiveInstallRecord>();

    constructor(private readonly state: PackageStateStore) { }

    // ── 公共入口：列表 / 快照 ────────────────────────────────

    listSpecs(): PackageSpec[] {
        return this.state
            .listSpecs()
            .slice()
            .sort((a, b) => a.id.localeCompare(b.id));
    }

    getSpec(id: string): PackageSpec | undefined {
        return this.state.getSpec(id);
    }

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
        // ✨ 运行期：**不做任何校验**，raw spread。
        //    `spec.env` 在 ensure 期已被 `#finalizeEnv` 替换为真实路径
        //    （依赖占位符）；运行期 cwd 占位符（||cwd||）在非 MCP 场景会被
        //    原样透传——本仓库唯一处理它的是 mcp 连接层。
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(spec.env ?? {}),
            ...(options.env ?? {}),
        };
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

    // ── 内部：ensure ──────────────────────────────────────────

    async #ensureInternal(
        spec: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus> {
        const taskId = taskIdFor(spec.id);
        const displayName = packageDisplayName(spec);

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

        let currentPhase = "probing";
        let currentMessage = `正在检查 ${displayName}…`;

        const ticker = new ProgressTicker(
            0,
            ceilingFor("probing"),
            (value) => pipe(currentPhase, currentMessage, value),
        );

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
                // 缓存命中也要跑 `#finalizeEnv`：
                //   - `spec.env` 可能是新的占位符（换 spec）；
                //   - 或 `envDeps` 记录的路径已失效 → 自愈重解析。
                await this.#finalizeEnv(spec, emit, signal);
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
                        await this.#finalizeEnv(spec, emit, signal);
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
                    await this.#finalizeEnv(spec, emit, signal);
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
                await this.#finalizeEnv(spec, emit, signal);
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

    // ── 内部：依赖占位符解析 ──────────────────────────────────

    /**
     * 解析 `spec.env` 中的 `||<key>||` 依赖占位符，并回填真实路径到 env。
     *
     * 四种场景：
     *   0. `env[key]` 是**运行期 cwd 占位符** (`||cwd||`，整值) → **直接
     *      跳过**：它依赖于当前请求所属项目的 cwd，不能在 ensure 期解析并
     *      持久化；由 `mcp/connection.ts` 在连接期替换。不写 `envDeps`，
     *      不触发 resolver，也不被视为"未知依赖占位符"。
     *   1. `env[key]` 是依赖占位符 `||browser||` → 调对应 resolver 解析；
     *   2. `env[key]` 是已解析路径 + `envDeps[key]` 存在：
     *      - 路径有效 → 跳过；无效 → 用 `envDeps[key]` 重解析（自愈）；
     *   3. 其它（用户手写普通字符串）→ 不动。
     *
     * 解析成功的写入 **双份**：
     *   - `spec.env[key]`     ← 真实路径（**持久化** → 下次同 key 直接用）；
     *   - `spec.envDeps[key]` ← placeholder name（供下次失效检测 / 自愈）。
     *
     * 关键点：
     *   - **只在 ensure 期执行**；运行期 `exec` / MCP spawn 直接透传
     *     `spec.env`（不校验、不解析）。
     *   - 进度心跳：调一次 `emit("resolving-deps", ..., 75)` → 现有
     *     `ProgressTicker` 自动接管 75 → 85 平滑爬升；本方法不自起
     *     interval（避免双重心跳）。
     */
    async #finalizeEnv(
        spec: PackageSpec,
        emit: (phase: string, message: string, progress: number) => void,
        signal?: AbortSignal,
    ): Promise<void> {
        const env = spec.env;
        const envDeps = spec.envDeps;
        if (!env && !envDeps) return;

        const envRecord = env ?? {};
        const depRecord = envDeps ?? {};

        type Pending = { key: string; placeholder: string };
        const pending: Pending[] = [];

        for (const [key, value] of Object.entries(envRecord)) {
            // 运行期 cwd 占位符（||cwd||，整值）：
            //   - 由 mcp 连接层按当前项目 cwd 替换；
            //   - 不在 ensure 期解析（无 resolver），也不写 envDeps；
            //   - 跳过而非抛错，避免把 ||cwd|| 误判为未知依赖占位符。
            if (isRuntimeCwdPlaceholderValue(value)) {
                continue;
            }

            const placeholder = PLACEHOLDER_ENV_RE.exec(value);
            if (placeholder) {
                pending.push({ key, placeholder: placeholder[1]! });
                continue;
            }
            // 已解析过：若目标路径失效 → 重解析（自愈）。
            const dep = depRecord[key];
            if (dep) {
                if (!(await isRegularFile(value))) {
                    pending.push({ key, placeholder: dep });
                }
            }
        }

        if (pending.length === 0) return;

        const uniquePlaceholders = [
            ...new Set(pending.map((p) => p.placeholder)),
        ];
        emit(
            "resolving-deps",
            `正在解析依赖：${uniquePlaceholders.join(", ")}…`,
            75,
        );

        const nextEnv: Record<string, string> = { ...envRecord };
        const nextEnvDeps: Record<string, string> = { ...depRecord };
        const resolvedCache = new Map<string, string>();

        for (const { key, placeholder } of pending) {
            let real = resolvedCache.get(placeholder);
            if (!real) {
                const resolver = DEPENDENCY_RESOLVERS[placeholder];
                if (!resolver) {
                    throw new Error(
                        `env.${key} 使用了未知的依赖占位符 "${placeholder}"；` +
                        `可用占位符：${Object.keys(DEPENDENCY_RESOLVERS).join(", ") || "（无）"}`,
                    );
                }
                real = await resolver.resolve({
                    spec,
                    signal,
                    onProgress: (progress) =>
                        emit(
                            progress.phase,
                            progress.message,
                            progress.progress,
                        ),
                });
                resolvedCache.set(placeholder, real);
            }
            nextEnv[key] = real;
            nextEnvDeps[key] = placeholder;
        }

        spec.env = nextEnv;
        spec.envDeps = nextEnvDeps;

        this.#touchStateSpec(spec);
    }

    /**
     * `spec` 已就地更新（env / envDeps），需要触发 `PackageStateStore` 的
     * `_dirty` 标记与 1.5s throttle flush。
     */
    #touchStateSpec(spec: PackageSpec): void {
        const rec = this.state.get(spec.id);
        if (!rec) return;
        this.state.set(spec.id, { ...rec, spec });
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
            return;
        }
        this.state.set(spec.id, {
            ...prev,
            lastError: error,
        });
    }
}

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