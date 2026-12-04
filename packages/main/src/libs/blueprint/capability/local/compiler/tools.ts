import type { IProjectContext } from "$libs/project/type.js";
import Logger from "electron-log/main.js";
import { basename } from "node:path";
import { loadExternalTools } from "../loader.js";
import type {
    CompiledPacAgent,
    PacToolConfig,
    ToolRef,
} from "../type.js";
import { resolveProjectPath, uniqueKey } from "./paths.js";

export type CompileSubAgent = (segments: string[]) => Promise<CompiledPacAgent>;

/** 从 mcp_local 的 transport 中尽量提取一个可读标识。 */
function describeTransport(transport: unknown): string | undefined {
    if (typeof transport === "string") return transport;
    if (!transport || typeof transport !== "object") return undefined;

    const t = transport as Record<string, unknown>;
    for (const field of ["name", "serverName", "url", "command"]) {
        const v = t[field];
        if (typeof v === "string" && v) return v;
        if (Array.isArray(v) && v.length > 0 && typeof v[0] === "string") {
            return v.join(" ");
        }
    }
    return undefined;
}

/** 提取失败工具的展示名，带 type 前缀，避免消息里出现 [object Object]。 */
function describeTool(cfg: PacToolConfig): string {
    switch (cfg.type) {
        case "builtin":
            return `builtin:${cfg.alias ?? cfg.id}`;
        case "search": {
            const q = cfg.query.trim();
            const shown = q.length > 40 ? `${q.slice(0, 40)}…` : q;
            return `search:${shown}`;
        }
        case "agent":
            return `agent:${cfg.alias ?? cfg.path}`;
        case "mcp_local": {
            const label = cfg.alias ?? describeTransport(cfg.transport);
            return label ? `mcp_local:${label}` : "mcp_local";
        }
    }
}

export async function loadToolRefs(
    configs: PacToolConfig[],
    rootBase: string[],
    prj: IProjectContext,
    currentBase: string[],
    sourcePath: string,
    taken: Set<string>,
    compileSubAgent: CompileSubAgent,
    pacRoot?: string,
): Promise<ToolRef[]> {
    const refs: ToolRef[] = [];
    const failed: string[] = [];

    for (const cfg of configs) {
        Logger.debug("cfg", cfg)
        try {
            if (cfg.type === "agent") {
                const resolved = resolveProjectPath(
                    prj,
                    rootBase,
                    currentBase,
                    cfg.path,
                    ".md",
                    pacRoot,
                );
                const sub = await compileSubAgent(resolved.segments);
                const key = uniqueKey(cfg.alias ?? sub.name, taken);
                taken.add(key);
                refs.push({ key, origin: "agent", meta: null, agent: sub, declaredAs: cfg });
                continue;
            }

            const loaded = await loadExternalTools(cfg);

            if (loaded.kind === "mcp_local") {
                const prefix = loaded.config.alias ? `${loaded.config.alias}_` : "";
                for (const info of loaded.tools) {
                    const key = uniqueKey(`${prefix}${info.name}`, taken);
                    taken.add(key);
                    refs.push({
                        key,
                        origin: "mcp_local",
                        meta: null,
                        agent: null,
                        mcpLocal: { config: loaded.config, tool: info },
                        declaredAs: cfg,
                    });
                }
                continue;
            }

            const origin = cfg.type;
            for (const [rawKey, meta] of Object.entries(loaded.tools)) {
                const key = uniqueKey(rawKey, taken);
                taken.add(key);
                refs.push({ key, origin, meta, agent: null, declaredAs: cfg });
            }
        } catch (e) {
            failed.push(describeTool(cfg));
            Logger.warn(
                `[PAC] ${sourcePath}: 加载工具失败 ${JSON.stringify(cfg)}`,
                e,
            );
        }
    }

    if (failed.length > 0) {
        prj.notify("toast", {
            type: "warning",
            msg: `${failed.length} 个工具加载失败：${failed.join("、")}`,
            from: basename(sourcePath)
        });
    }

    return refs;
}