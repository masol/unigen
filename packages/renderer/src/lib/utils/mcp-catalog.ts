import { safeApi } from "$lib/utils/api";

export interface McpCatalogItem {
    id: string;
    name: string;
    description?: string;
}

/** MCP 连接配置的摘要字段（仅描述文本需要）。 */
export interface McpTransportSummarySource {
    type: string;
    command?: string;
    url?: string;
}

/** 构造 MCP 选择项描述文本的输入。 */
export interface McpItemDescriptionInput {
    /** 首选介绍：服务器自身描述或 catalog 预置描述。 */
    description?: string;
    /** 仅已配置服务器传入；`false` 表示明确禁用。 */
    enabled?: boolean;
    /** 未配置的预置目录项。 */
    preset?: boolean;
    transport?: McpTransportSummarySource;
}

/**
 * 从服务器配置中防御性读取 description。
 *
 * 主进程类型若后续新增该字段，这里无需改类型即可生效；
 * 字段缺失或非字符串时返回 undefined，不影响既有逻辑。
 */
export function readMcpServerDescription(server: unknown): string | undefined {
    if (!server || typeof server !== "object") return undefined;
    const raw = (server as { description?: unknown }).description;
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed || undefined;
}

/** 生成传输方式的兜底文本；仅在缺少介绍时使用。 */
export function describeMcpTransport(
    transport: McpTransportSummarySource | undefined,
): string | undefined {
    if (!transport?.type) return undefined;

    if (transport.type === "stdio") {
        const command = transport.command?.trim();
        return command ? `stdio · ${command}` : "stdio";
    }

    const url = transport.url?.trim();
    return url
        ? `${transport.type.toUpperCase()} · ${url}`
        : transport.type.toUpperCase();
}

/**
 * 生成 MCP 选择项描述。
 *
 * 优先级：
 *   1. 介绍（服务器描述 / catalog 描述）；
 *   2. 无介绍时回退到 transport（stdio command / HTTP·SSE url）；
 *   3. 仍无描述则返回空字符串，由 UI 决定是否隐藏描述行。
 *
 * 禁用与预置状态作为附属信息追加在末尾，不抢占主描述位置。
 */
export function buildMcpItemDescription(
    input: McpItemDescriptionInput,
): string {
    const primary = input.description?.trim();
    const transport = input.transport
        ? describeMcpTransport(input.transport)
        : undefined;

    const parts: string[] = [];

    if (primary) {
        parts.push(primary);
    } else if (transport) {
        parts.push(transport);
    }

    if (input.preset) {
        parts.push("预置服务（使用时自动配置）");
    }

    if (input.enabled === false) {
        parts.push("已禁用（使用时将自动启用）");
    }

    return parts.join(" · ");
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
            const result = await safeApi().mcp.listMcpCatalog();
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