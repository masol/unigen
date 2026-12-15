// packages/main/src/libs/packages/manager/manager.ts
//
// 生命周期：探测 → 安装 → 启动 → 卸载。锁 / 节流 / 事件都在这一层；
// 适配层（impl.ts）保持纯执行。
//
// ── ensure 的语义（本次重点改造） ─────────────────────────────
//
// 【核心不变式】"包安装"与"入口可执行"是两个**独立**阶段：
//
//   阶段 A：包管理安装（uv tool install / npm install）
//   阶段 B：入口探测（probe；按 executableMap → executable → 后缀 回退）
//
//   **阶段 A 成功就该立刻落盘**。阶段 B 失败**不**推翻 A 的结果，
//   也**不**触发重装。二者组合语义：
//
//     1. A 成功 + B 成功   → ready
//     2. A 成功 + B 失败   → state 已写 spec + lastEnsuredAt > 0，
//                            本次返回 failed + 明确的"入口不匹配"提示；
//                            下次 ensure 时**只**重跑 B，不再重装。
//     3. A 失败            → failed + 错误信息；下次 ensure 会重跑 A。
//     4. A 中途 abort      → failed + "已取消"；状态不变，下次重来。
//
// 【"访问即自愈"：方案 B 的落地】
//
//   上面的语义 2 有一个危险的 corner case：
//     - 用户手动删除安装产物（清空 bin / 删整个包目录）；
//     - `_state.json` 仍有 `lastEnsuredAt > 0`；
//     - 用户下次触发 ensure → 走 `installedAlready` 分支 → probe 返回
//       null → 直接 failed，**永不重装**。
//
//   与"包装过了就不重装"（避免无谓 10 分钟重装）的诉求相比，这个
//   场景是**真正需要重装**的——用户已经明确表达了"要用这个工具"的
//   意图，只是环境被破坏了。
//
//   修复：`installedAlready` 分支在 probe 返回 null 时，**再调
//   `impl.isInstalled(spec)` 做一次纯只读确认**：
//     - `isInstalled === false` → 包确实丢了 → **降级走完整流程**
//       （清除本次的 `installedAlready` 判定，重跑阶段 A + B）；
//     - `isInstalled === true`  → 包在但入口名对不上 →
//       保持 failed + 入口提示（不重装，避免误伤）。
//
//   为什么用 `isInstalled` 而非再 probe 一次：
//     - `isInstalled` 是纯 `fs.stat` 检查：不跑子进程、不授权、不依赖
//       runtime 二进制——正好适合作为"产物是否真的丢了"的判据；
//     - probe 已经证明"入口链一个也没命中"；唯一需要区分的是"包装没装"，
//       这正是 `isInstalled` 回答的问题。
//
//   为什么不改变"配置变更才重装"的语义：
//     - `installedAlready` 分支**在 `isInstalled` 为 true 时仍然不重装**；
//     - 用户配置变了（spec 变化）→ `installIdentical` 为 false →
//       本来就重装；
//     - 用户没删包、入口没配错 → 永远不重装。
//   因此方案 B 只是在"用户确实弄丢了产物"时补一条自愈路径，
//   不改变正常路径的行为。
//
// ── listStatus 的缓冲语义 ────────────────────────────────────
//
//   "列举安装哪些库的结果也应该缓冲，除非明确传入 force。"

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
 * **必须包含**会影响"入口是否存在"的所有字段（任一变化都必须让缓存失效）：
 *   - manager / package / executable / executableMap / managerPath。
 *
 * 不包含 name / description / argvTemplate / timeoutMs：
 *   - 这些字段变化不应触发重新 probe。
 *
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
 *
 * 用途：`state` 里已有成功记录时，判断"要不要重新走 install"。
 * - 一致 → 复用状态，**只** probe；
 * - 不一致 → 重新走完整 ensure（阶段 A + 阶段 B）。
 *
 * 与 `specProbeKey` 保持一致：任何影响安装 / 入口的字段变化都触发
 * "视为换包"。差异仅在**描述性字段**（name / description / timeoutMs /
 * argvTemplate）变化时，不触发重装。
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
     *   - `null`      → 无缓存，下次必须 probe；
     *   - `Map<id, entry>` → 有效，直接用；
     *   - `entry.result === null` → 上次 probe 时确认未装（**不是**
     *     "临时探不到"；临时探不到会删除该条目，避免把"未装"
     *     固化成缓存）；`ensure` / `resolve` 遇到它仍会重新 probe。
     */
    #statusCache: Map<string, StatusCacheEntry> | null = null;

    /**
     * 当前正在进行的安装（供 `listActiveInstalls()` 查询）。
     *
     * 不变量：
     *   - 仅在 `#ensureInternal` 首次 `emit` 时写入；
     *   - 无论成功 / 失败 / 取消都会在 `finally` 里清除；
     *   - `#uninstallInternal` **不**注册（避免混淆"安装"与"卸载"）。
     */
    #activeInstalls = new Map<string, ActiveInstallRecord>();

    constructor(private readonly state: PackageStateStore) { }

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

    // ── 内部：ensure / resolve / uninstall 统一实现 ────────────

    async #ensureInternal(
        spec: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus> {
        const taskId = taskIdFor(spec.id);
        const displayName = packageDisplayName(spec);

        /**
         * 统一 emit：写 task-progress + 更新 activeInstalls。
         *
         * `startedAt` 用"首次 emit 时的 now"，多次 emit 不重置，
         * 客户端展示"已用多久"时不会跳动。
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
            // 命中、specKey 匹配且 result 非 null → ready（0 次 probe）。
            const cached = this.#statusCache?.get(spec.id);
            if (
                cached &&
                cached.specKey === probeKey &&
                cached.result
            ) {
                const found = cached.result;
                // 更新 lastEnsuredAt，让状态一致（缓存命中说明此前就已装好）。
                this.#recordSuccess(spec, found.version);
                return {
                    status: "ready" as const,
                    executablePath: found.executablePath,
                    version: found.version,
                };
            }

            // ── 已安装记录检查 ──
            //
            // 若 `state` 里已有成功记录 + 安装相关 spec 未变化：
            //   → **只** probe B，不重跑 A。
            //   命中 ready，未命中 failed + "入口不匹配" 提示。
            //
            // 这是"包安装与入口探测解耦"的核心分支：包装过了就不重装。
            const persisted = this.state.get(spec.id);
            const installedAlready =
                !!persisted &&
                persisted.lastEnsuredAt > 0 &&
                installIdentical(persisted.spec, spec);

            try {
                if (installedAlready) {
                    // 走"只 probe"路径。
                    emit("probing", `正在检查 ${displayName}…`, 5);
                    const found = await impl.probe(spec, signal);
                    if (found) {
                        this.#recordSuccess(spec, found.version);
                        this.#cachePut(spec, found);
                        complete(taskId, `${displayName} 已就绪`);
                        return {
                            status: "ready" as const,
                            executablePath: found.executablePath,
                            version: found.version,
                        };
                    }

                    // ── 方案 B：probe 未命中时二次确认「包是否真的丢了」 ──
                    //
                    // 场景：
                    //   - 用户手动清空了 bin 目录 / 删了包目录 → 包丢了 →
                    //     需要重装（这条自愈路径是重点）；
                    //   - 包在但 `executable` 名对不上 → 不重装（配置问题）。
                    //
                    // `isInstalled` 是纯 `fs.stat` 检查：
                    //   - 不跑子进程 → 不受 runtime 抖动影响；
                    //   - 不授权 → 不弹窗；
                    //   - 判据明确："安装产物路径是否存在"。
                    let productMissing = false;
                    try {
                        productMissing = !(await impl.isInstalled(spec));
                    } catch (error) {
                        // isInstalled 抛异常 → 保守视为"产物可能存在"，
                        // 不贸然重装（避免把临时 IO / 权限问题误判成"包丢了"）。
                        Logger.warn(
                            `[packages] ${spec.id} isInstalled 检查失败，保守按"入口不匹配"处理：` +
                            errorMessage(error),
                        );
                        productMissing = false;
                    }

                    if (productMissing) {
                        // 包确实丢了 → 清除 `installedAlready` 语义，落到
                        // 下方完整流程。**不 return**：让控制流自然进入
                        // 阶段 A + B 的安装路径。
                        Logger.info(
                            `[packages] ${spec.id} 安装产物已丢失（isInstalled=false），` +
                            `自动重装（原 lastEnsuredAt=${persisted?.lastEnsuredAt ?? "?"}）。`,
                        );
                        // 清空缓存（避免下次 listStatus 短时显示"未装"后立刻又被刷成"安装中"）；
                        this.#cacheDelete(spec.id);
                        // 这里不能直接 fallthrough，因为下方的"完整流程"是
                        // else 分支；用一个显式标志位控制。
                        // —— 见下方 `if (installedAlready && !productMissing)`。
                    } else {
                        // 包在，但入口名对不上 → 保持 failed（不重装）。
                        const hint = buildEntryHint(spec);
                        const message =
                            `软件包 ${displayName} 已安装，但探测不到入口；` +
                            `请检查 spec.executable 或 spec.executableMap。${hint}`;
                        // 不写缓存：让用户修复后下次立刻能 ready。
                        this.#cacheDelete(spec.id);
                        this.#recordFailure(spec, message);
                        fail(taskId, `${displayName} 入口不存在`, message);
                        Logger.warn(`[packages] ${spec.id} ${message}`);
                        return { status: "failed" as const, error: message };
                    }
                }

                // ── 完整流程（阶段 A + B） ──
                //
                // 进入条件（两条独立路径）：
                //   1. `!installedAlready`               —— 首次 / spec 变更；
                //   2. `installedAlready && productMissing` —— 方案 B：包丢了自愈。
                //
                // 用 `!(installedAlready && !productMissing)` 表达比较绕；
                // 由于上面的分支已经 `return` 了 `installedAlready && !productMissing`
                // 的所有情况，这里要么是 `!installedAlready`，要么是
                // `installedAlready && productMissing` —— 两者都应该走完整流程。
                emit("probing", `正在检查 ${displayName}…`, 5);
                // probe 是只读路径：runtime 未就绪 → null（视为未装）。
                // 不授权，不弹窗，慢路径留到 install。
                const found = await impl.probe(spec, signal);
                if (found) {
                    this.#recordSuccess(spec, found.version);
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

                /**
                 * **关键**：`install` 成功就立刻 `#recordSuccess`。
                 *
                 * 目的：即便随后 `probe` 失败（入口名不匹配），state 里
                 * 已经有 `lastEnsuredAt > 0`；下次 ensure 会走
                 * `installedAlready` 分支，**不再重装**。
                 *
                 * 这与你的诉求一致："包安装是独立于 MCP 的原子操作，
                 * 安装成功就该落盘"。
                 */
                await impl.install(spec, signal, (progress) => {
                    emit(
                        progress.phase,
                        progress.message,
                        progress.progress,
                    );
                });
                if (signal?.aborted) {
                    // 取消：不落盘（可能装了一半）。
                    throw new Error("安装已取消。");
                }

                // 立刻落盘（含"安装已完成"这一事实）。
                this.#recordSuccess(spec, undefined);

                emit(
                    "verifying",
                    `正在校验 ${displayName}…`,
                    85,
                );
                const after = await impl.probe(spec, signal);
                if (!after) {
                    // 安装完成但入口探不到。**关键**：不撤销落盘。
                    // 让下次调用走 `installedAlready` 分支。
                    const hint = buildEntryHint(spec);
                    const message =
                        `安装完成但探测不到入口 "${spec.executable}"。` +
                        `请检查 spec.executable 或 spec.executableMap。${hint}`;
                    this.#recordFailure(spec, message);
                    this.#cacheDelete(spec.id);
                    fail(taskId, `${displayName} 入口不存在`, message);
                    Logger.error(`[packages] ${spec.id} ${message}`);
                    return { status: "failed" as const, error: message };
                }

                this.#recordSuccess(spec, after.version);
                this.#cachePut(spec, after);
                complete(taskId, `${displayName} 已就绪`);
                return {
                    status: "ready" as const,
                    executablePath: after.executablePath,
                    version: after.version,
                };
            } catch (error) {
                const message = errorMessage(error);
                // 若此前已成功（installedAlready 分支走到这里，说明是
                // probe 抛异常 / 被取消），不想把 lastEnsuredAt = 0
                // 状态也一并清掉；只在**从零开始**的流程中记录 failure。
                //
                // 简化处理：`#recordFailure` 内部已做"未知 id 忽略"判断。
                this.#recordFailure(spec, message);
                this.#cacheDelete(spec.id);
                fail(taskId, `${displayName} 处理失败`, message);
                Logger.error(
                    `[packages] ${spec.id} ensure 失败：${message}`,
                );
                return { status: "failed" as const, error: message };
            } finally {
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
            try {
                report(
                    taskId,
                    "uninstalling",
                    `正在卸载 ${displayName}…`,
                    10,
                );
                await impl.uninstall(spec);
                this.state.delete(spec.id);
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
        //   - `null` 在 `listStatus` 里表示"全量 probe 后确认未装"；
        //   - `ensure` 只看**非 null** 缓存；写 null 会让 ensure 每次重 probe。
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