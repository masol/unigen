// packages/main/src/libs/packages/manager/manager.ts
//
// 生命周期：探测 → 安装 → 启动 → 卸载。所有“锁 / 节流 / 事件”都在这一层；
// 适配层（impl.ts）保持纯执行。

import { runCommand } from "$libs/coderuntime/tools/utils/exec.js";
import { expandArgvTemplate } from "$libs/toolspec/variables.js";
import { complete, fail, report } from "$libs/utils/task-progress.js";
import Logger from "electron-log/main.js";
import { BUILTIN_PACKAGE_SPECS } from "../builtin.js";
import type { PackageStateRecord, PackageStateStore } from "../store.js";
import type {
    PackageExecOptions,
    PackageExecResult,
    PackageSpec,
    PackageStatus,
} from "../types.js";
import { PACKAGE_IMPLS } from "./impl.js";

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
 *   - **同一 id 的 `ensure` 串行**（“装到一半又被并发 ensure”会导致两次 uv
 *     tool install 并行 → 互相踩）；用 `#locks: Map<string, Promise<...>>`
 *     把“同一 id 的 ensure / uninstall”排成一队；
 *   - **不同 id 之间不排队**：否则 MCP 并发准备 10 个包会变成串行；
 *   - `resolve` / `exec` 不加锁（只读或读后立即启动一个独立进程）。
 */
export class PackageManager {
    #locks = new Map<string, Promise<unknown>>();

    constructor(
        private specs: Map<string, PackageSpec>,
        private readonly state: PackageStateStore,
    ) { }

    /** 覆盖外部 spec（外部热更 / 测试友好）；不影响 state。 */
    replaceSpecs(specs: Map<string, PackageSpec>): void {
        this.specs = specs;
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
                const found = await impl.probe(spec, signal);
                if (found) {
                    this.#recordSuccess(spec, found.version);
                    return {
                        status: "ready" as const,
                        executablePath: found.executablePath,
                        version: found.version,
                    };
                }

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

        // ① 确保已安装；未装则装。这一步由 MCP 侧“启动前调用 ensure”
        //    保证；exec 自己再兜一次，避免 MCP 忘记 ensure。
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
                // 对 `exec` 场景 `${exe}` 没有意义（exe 已由 executablePath 决定）；
                // 用占位路径让它出现在模板里时至少不崩。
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

        // `runCommand` 内部 timeout: undefined 表示 execa 默认（无超时），
        // 与我们“0 = 不超时”语义一致。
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
                // 直接调 uninstall；`impl.uninstall` 自己处理“未安装”的幂等，
                // 不先 probe —— 避免竞态（probe 后在真正 uninstall 之间被外部改）。
                await impl.uninstall(spec);
                // 尽力清空 state 记录。
                this.state.delete(id);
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
     * 这是“已安装”的权威判断入口：`installedOnly=true` 时只返回 probe 成功项。
     * 注意：会为每个 spec 执行一次 probe，调用方应避免高频调用。
     */
    async listStatus(
        options: { installedOnly?: boolean } = {},
    ): Promise<Array<{
        spec: PackageSpec;
        state?: PackageStateRecord;
        status: PackageStatus;
    }>> {
        const specs = this.listSpecs();
        const rows = await Promise.all(
            specs.map(async (spec) => {
                const status = await this.resolve(spec.id);
                return {
                    spec,
                    state: this.state.get(spec.id),
                    status,
                };
            }),
        );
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
     * 的 Map 内存开销可忽略；如果将来软件 id 变成“每用户每会话都不同”，
     * 需要改成清理策略 —— 但那是不同场景。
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