// packages/main/src/libs/coderuntime/manager/registrar.ts
//
// 工具注册 / 注销闭环。
//
// 一个引擎的 spec.tools[] 里可能有多条 tool；每条注册为独立的
// ToolDefinition。「注册成功」以 `globalToolDB.register` 返回为准；
// `unregister` 兼容 `unregister(name)` 与 `unregister(builtinId(name))`
// 两种命名（主进程/旧版混用）。

import { stableConfig } from "$libs/store/stable.js";
import { globalToolDB } from "$libs/tooldb/globaltooldb.js";
import { builtinId } from "$libs/tooldb/naming.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { buildUvEnv } from "$libs/toolspec/programmatic/python.runtime.js";
import { createToolsFromSpec } from "$libs/toolspec/tool-factory.js";
import Logger from "electron-log/main.js";
import type { ReadyRuntime } from "../types.js";
import type { SpecCache } from "./spec.js";
import type { RegisterToolFn } from "./types.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class ToolRegistrar {
    #registered = new Map<string, string[]>();

    constructor(
        private readonly specs: SpecCache,
        private readonly assertReady: (engineId: string) => Promise<ReadyRuntime>,
    ) { }

    async register(
        engineId: string,
        registerTool?: RegisterToolFn,
    ): Promise<void> {
        const cfg = stableConfig().get("codeRuntime");
        if (!cfg.engines?.[engineId]?.enabled) {
            Logger.log(
                `[CodeRuntime] ${engineId} 安装完成但用户已停用，跳过工具注册。`,
            );
            return;
        }

        const loaded = await this.specs.get(engineId);
        if (!loaded) {
            Logger.warn(
                `[CodeRuntime] ${engineId} 已就绪，但工具规范缺失；跳过注册。`,
            );
            return;
        }

        const hooks = assembleBuiltinHooks();
        const tools = createToolsFromSpec({
            spec: loaded.spec,
            resolveRuntime: () => this.assertReady(engineId),
            buildEnv: (provider) => {
                if (provider === "uv" || provider === "python") {
                    return buildUvEnv();
                }
                return {};
            },
            hooks,
        });

        const registered = this.#registered.get(engineId) ?? [];
        this.#registered.set(engineId, registered);

        const register =
            registerTool ??
            ((def: ToolDefinition<unknown, unknown>) =>
                globalToolDB.register(def));

        for (const tool of tools) {
            if (registered.includes(tool.name)) continue;
            try {
                await register(tool);
                registered.push(tool.name);
                Logger.log(
                    `[CodeRuntime] 工具 ${tool.name} 已注册（engine=${engineId}）。`,
                );
            } catch (error) {
                Logger.error(
                    `[CodeRuntime] 注册工具 ${tool.name} 失败：${errorMessage(error)}`,
                );
                throw error;
            }
        }
    }

    async unregister(engineId: string): Promise<void> {
        const names = this.#registered.get(engineId);
        if (!names || names.length === 0) return;
        this.#registered.delete(engineId);
        for (const name of names) {
            try {
                const removed = await globalToolDB.unregister(name);
                if (!removed) {
                    await globalToolDB.unregister(builtinId(name));
                }
                Logger.log(
                    `[CodeRuntime] 工具 ${name} 已注销（engine=${engineId}）。`,
                );
            } catch (error) {
                Logger.warn(
                    `[CodeRuntime] 注销工具 ${name} 失败：${errorMessage(error)}`,
                );
            }
        }
    }
}