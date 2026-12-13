import { safeApi } from "$lib/utils/api";

export interface McpCatalogItem {
    id: string;
    name: string;
    description?: string;
}

/**
 * MCP 内建目录缓存。
 *
 * 目录来自主进程 `mcpRoute.listCatalog()`，运行期不会变化，因此这里不采用
 * Svelte `$state`，只做一次性异步加载 + 进程内缓存。
 *
 * 使用 `Symbol.for` 作为全局单例键，避免多份模块副本或 tree-shake 后出现
 * 多个实例导致重复请求。
 */
class McpCatalogLibrary {
    #items: McpCatalogItem[] = [];
    #loaded = false;
    #pending: Promise<void> | null = null;

    get items(): readonly McpCatalogItem[] {
        return this.#items;
    }

    get loaded(): boolean {
        return this.#loaded;
    }

    async load(): Promise<readonly McpCatalogItem[]> {
        if (this.#loaded) return this.#items;

        if (this.#pending) {
            await this.#pending;
            return this.#items;
        }

        const pending = (async () => {
            const result = await safeApi().agent.listMcpCatalog();
            const seen = new Set<string>();
            const items: McpCatalogItem[] = [];

            for (const item of result?.items ?? []) {
                const id = item.id?.trim();
                if (!id || seen.has(id)) continue;
                seen.add(id);

                items.push({
                    id,
                    name: item.name?.trim() || id,
                    ...(item.description
                        ? { description: item.description }
                        : {}),
                });
            }

            this.#items = items;
            this.#loaded = true;
        })();

        this.#pending = pending;
        try {
            await pending;
        } finally {
            if (this.#pending === pending) this.#pending = null;
        }

        return this.#items;
    }

    /** 测试 / 热重载场景使用；正常运行时无需调用。 */
    reset(): void {
        this.#items = [];
        this.#loaded = false;
        this.#pending = null;
    }
}

const KEY = Symbol.for("unigen.renderer.mcpCatalogLibrary");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const mcpCatalog: McpCatalogLibrary = ((globalThis as any)[KEY] ??=
    new McpCatalogLibrary());
