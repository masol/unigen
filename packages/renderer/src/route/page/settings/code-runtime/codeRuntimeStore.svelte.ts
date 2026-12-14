import { safeApi } from '$lib/utils/api';
import type {
    CodeRuntimeEntry,
    CodeRuntimeTab,
    InstalledFromFileResult,
    PackageRow,
    ToolspecRow,
} from './types';

function toolspecRowToEntry(row: ToolspecRow): CodeRuntimeEntry {
    return {
        info: {
            id: row.id,
            name: row.name,
            kind: row.kind,
            tagline: row.tagline,
            icon: row.icon,
            badge: row.badge,
            approximateDownloadMB: row.approximateDownloadMB,
            testSnippet: row.testSnippet,
            available: true,
        },
        state: row.state,
        removable: row.removable,
    };
}

class CodeRuntimeStore {
    /** 软件列表：listRuntimes + listToolspecs 中未出现在 listRuntimes 的部分。 */
    software = $state.raw<CodeRuntimeEntry[]>([]);

    /** 包列表：由 uv / npm 管理，无启用状态。 */
    packages = $state.raw<PackageRow[]>([]);

    activeTab = $state<CodeRuntimeTab>('software');

    loadingSoftware = $state(false);
    loadingPackages = $state(false);
    installing = $state(false);
    error = $state('');

    /** 首次成功加载标记：后续每次进入页面不再重复拉取。 */
    #initialized = false;
    #softwareSeq = 0;
    #packageSeq = 0;
    #softwareRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    #packageRefreshTimer: ReturnType<typeof setTimeout> | null = null;

    #pendingEnabled = $state<Record<string, boolean>>({});
    #removingSoftwareIds = $state<string[]>([]);
    #removingPackageIds = $state<string[]>([]);

    /**
     * 页面首次挂载时调用。
     *
     * 只成功加载一次；后续进入页面不再重复请求服务器。
     *
     * **不带 force** —— 首次 `listPackages` 走 server 端 probe + 缓存，
     * 后续若用户不点刷新则一直用 server 端缓存。
     */
    async init(): Promise<void> {
        if (this.#initialized) return;
        await this.refreshAll();
        if (!this.error) {
            this.#initialized = true;
        }
    }

    /**
     * 主动刷新。
     *
     * **force 语义**：
     *   - 未传 / false → `listPackages` 使用 server 端缓存
     *                    （首次 init 走这里，先 probe 一次填缓存）；
     *   - true → 跳过缓存，全量 probe（用户点「刷新」按钮走这里）。
     *
     * `loadSoftware` 不涉及缓存（`listRuntimes` / `listToolspecs` 本身足够便宜）。
     */
    async refreshAll(opts: { force?: boolean } = {}): Promise<void> {
        this.error = '';
        await Promise.all([
            this.loadSoftware(),
            this.loadPackages({ force: opts.force }),
        ]);
    }

    async loadSoftware(): Promise<void> {
        const seq = ++this.#softwareSeq;
        this.loadingSoftware = true;
        try {
            const [runtimes, toolspecs] = await Promise.all([
                safeApi().code.listRuntimes(),
                safeApi().code.listToolspecs(),
            ]);

            if (seq !== this.#softwareSeq) return;

            if (runtimes === null && toolspecs === null) {
                this.error = this.error || '加载软件列表失败，请重试。';
                return;
            }

            const base = (runtimes ?? ([] as CodeRuntimeEntry[]));
            const seen = new Set(base.map((entry) => entry.info.id));
            const extra = (toolspecs ?? ([] as ToolspecRow[]))
                .filter((row) => !seen.has(row.id))
                .map(toolspecRowToEntry);

            this.software = [...base, ...extra];
        } finally {
            if (seq === this.#softwareSeq) {
                this.loadingSoftware = false;
            }
        }
    }

    /**
     * 加载包列表。
     *
     * **force 语义**（与 server 端 listPackages 一致）：
     *   - 未传 / false → 使用 server 端缓存（不 probe）；
     *   - true → 跳过缓存，全量 probe。
     */
    async loadPackages(opts: { force?: boolean } = {}): Promise<void> {
        const seq = ++this.#packageSeq;
        this.loadingPackages = true;
        try {
            const result = await safeApi().code.listPackages({
                installedOnly: true,
                force: opts.force,
            });

            if (seq !== this.#packageSeq) return;

            if (result === null) {
                this.error = this.error || '加载包列表失败，请重试。';
                return;
            }

            this.packages = result as PackageRow[];
        } finally {
            if (seq === this.#packageSeq) {
                this.loadingPackages = false;
            }
        }
    }

    async setEnabled(
        entry: CodeRuntimeEntry,
        enabled: boolean,
    ): Promise<boolean> {
        const id = entry.info.id;
        if (this.#pendingEnabled[id]) return false;

        this.#pendingEnabled[id] = true;
        try {
            const updated = await safeApi().code.setRuntimeEnabled({
                id,
                enabled,
            });
            if (!updated) return false;

            this.software = this.software.map((row) =>
                row.info.id === id ? (updated as CodeRuntimeEntry) : row,
            );
            return true;
        } finally {
            this.#pendingEnabled[id] = false;
        }
    }

    /**
     * 从本地 JSON 导入工具规范或包。
     *
     * 返回值本身已经包含新条目的完整数据，直接合并进对应列表即可，不需要
     * 重新拉取。同时切换到对应 tab，让用户立刻看到结果。
     */
    async installFromFile(): Promise<InstalledFromFileResult | null> {
        if (this.installing) return null;

        this.installing = true;
        try {
            const result = await safeApi().code.installFromFile();
            if (result === null) return null;

            if (result.type === 'toolspec') {
                const entry = result.value as CodeRuntimeEntry;
                const index = this.software.findIndex(
                    (row) => row.info.id === entry.info.id,
                );
                if (index >= 0) {
                    this.software = this.software.map((row, i) =>
                        i === index ? entry : row,
                    );
                } else {
                    this.software = [...this.software, entry];
                }
                this.activeTab = 'software';
            } else {
                const pkg = result.value as PackageRow;
                const index = this.packages.findIndex(
                    (row) => row.spec.id === pkg.spec.id,
                );
                if (index >= 0) {
                    this.packages = this.packages.map((row, i) =>
                        i === index ? pkg : row,
                    );
                } else {
                    this.packages = [...this.packages, pkg];
                }
                this.activeTab = 'packages';
            }

            return result as InstalledFromFileResult;
        } finally {
            this.installing = false;
        }
    }

    async removeToolspec(id: string): Promise<{
        ok: boolean;
        reason?: string;
    }> {
        if (this.#removingSoftwareIds.includes(id)) {
            return { ok: false };
        }

        this.#removingSoftwareIds = [...this.#removingSoftwareIds, id];
        try {
            const result = await safeApi().code.removeToolspec({ id });
            if (result === null) return { ok: false };
            if (result.deleted) {
                this.software = this.software.filter(
                    (row) => row.info.id !== id,
                );
                return { ok: true };
            }
            return { ok: false, reason: result.reason };
        } finally {
            this.#removingSoftwareIds = this.#removingSoftwareIds.filter(
                (item) => item !== id,
            );
        }
    }

    async uninstallPackage(id: string): Promise<{
        ok: boolean;
        error?: string;
    }> {
        if (this.#removingPackageIds.includes(id)) {
            return { ok: false };
        }

        this.#removingPackageIds = [...this.#removingPackageIds, id];
        try {
            const result = await safeApi().code.uninstallPackage({ id });
            if (result === null) return { ok: false };
            if (result.removed) {
                this.packages = this.packages.filter(
                    (row) => row.spec.id !== id,
                );
                return { ok: true };
            }
            return { ok: false, error: result.error };
        } finally {
            this.#removingPackageIds = this.#removingPackageIds.filter(
                (item) => item !== id,
            );
        }
    }

    async openDirectory(): Promise<boolean> {
        const result = await safeApi().system.showItemInFolder({
            path: '::code-runtime',
        });

        return result !== null;
    }

    isSoftwarePending(id: string): boolean {
        return this.#pendingEnabled[id] === true;
    }

    isSoftwareRemoving(id: string): boolean {
        return this.#removingSoftwareIds.includes(id);
    }

    isPackageRemoving(id: string): boolean {
        return this.#removingPackageIds.includes(id);
    }

    /**
     * 由 `code-runtime:*` 任务结束事件触发的 software 范围轻量刷新。
     *
     * 存在的意义：`setRuntimeEnabled(id, true)` 的返回值立即返回，只表示
     * “已进入准备中”；真正的 ready / failed 状态由主进程的安装任务在后台
     * 完成。`task:update` 事件会通知任务结束，但事件本身不携带最终的
     * runtime state，因此这里做一次仅针对 software 的重载来收敛状态。
     *
     * **只刷新 software** —— packages 由 install/uninstall 返回值直接合并
     * 到列表，不依赖事件驱动（且包状态不与 coderuntime 任务耦合）。
     */
    scheduleSoftwareRefresh(): void {
        if (this.#softwareRefreshTimer) return;
        this.#softwareRefreshTimer = setTimeout(() => {
            this.#softwareRefreshTimer = null;
            void this.loadSoftware();
        }, 120);
    }

    cancelScheduledRefresh(): void {
        if (!this.#softwareRefreshTimer) return;
        clearTimeout(this.#softwareRefreshTimer);
        this.#softwareRefreshTimer = null;
    }

    /**
     * 由 `packages:*` 任务（安装 / 卸载）事件触发的 packages 范围轻量刷新。
     *
     * 事件 payload（`TaskSnapshot`）只携带进度信息，不含完整 `PackageRow`
     * （spec / version / status）。客户端要渲染“安装中”或“已安装”的包
     * 卡片，就必须回到主进程重新拉一次 `listPackages`。
     *
     * **不加 force**：主进程 `PackageManager.#statusCache` 会随安装进度
     * 同步刷新（安装结束后也会刷新），因此这一次缓存拉取已经能拿到
     * 实时状态；真正需要全量 probe 的只有用户手动点「刷新」按钮。
     */
    schedulePackageRefresh(): void {
        if (this.#packageRefreshTimer) return;
        this.#packageRefreshTimer = setTimeout(() => {
            this.#packageRefreshTimer = null;
            void this.loadPackages();
        }, 120);
    }

    cancelScheduledPackageRefresh(): void {
        if (!this.#packageRefreshTimer) return;
        clearTimeout(this.#packageRefreshTimer);
        this.#packageRefreshTimer = null;
    }
}

const KEY = Symbol.for('unigen.renderer.codeRuntimeStore');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const codeRuntimeStore: CodeRuntimeStore = ((globalThis as any)[KEY] ??=
    new CodeRuntimeStore());