// packages/main/src/libs/coderuntime/manager/registrar.ts
//
// 工具注册 / 注销闭环。
//
// 【本次改造背景】
//
// 历史上 `ToolRegistrar` 是内建引擎 tool 的唯一注册入口：
// `ensureEngine(id)` 走完安装流水线后调用 `register(id)`，把 spec.tools
// 逐个塞进 `globalToolDB`。用户 `enabled === false` 时不同步注册。
//
// 本次改造后，五个内建引擎（python / nodejs / bash / aria2 / ffmpeg）
// 的 tool 由 `tooldb/tools/proc/index.ts` 的 `registerBuiltinProcTools()`
// 在启动期**无条件**注册（"AI 随时可调用"）。如果 `ToolRegistrar` 仍
// 按老逻辑注册一遍，会产生**同名重复注册**：
//   - 后者覆盖前者 → 内存中 tool 数量不变，但记账错位；
//   - `unregister(engineId)` 只清得掉自己注册的那一份，
//     `tooldb/tools/proc` 侧仍留有旧实现 → "停用"不生效。
//
// 【为什么不用 spec 上的"禁止内部注册"标记】
//
//   备选方案 A：在 ToolSpec.install 上新增 `noAutoRegister: boolean`。
//   缺点：
//     1. 外部 JSON 工具若忘写此标记，就会与 proc 层撞名，形成**静默**
//        双重注册；错误要等 tool 调用时才暴露（甚至不暴露，因为 proc 层
//        的实现在前、覆盖在后）；
//     2. 内建 spec / 外部 spec 需各自维护标记，语义不统一；
//     3. 加载器、校验器、schema 都要感知这个字段 —— 改动面大，且这个
//        字段对"引擎级配置"没有概念价值。
//
//   备选方案 B（本文件采用）：`ToolRegistrar.register` 在真正 `globalToolDB
//   .register` 之前，先通过 `globalToolDB.listBuiltinTools()` 拿一份
//   "已注册内建工具 name 集合"快照，逐个跳过已存在的 name。
//   优点：
//     1. 零新增字段、零 spec 变更 —— 外部 JSON 与内建 spec 走同一条路；
//     2. 判定依据是**运行时真值**（`globalToolDB` 当前状态），不依赖任何
//        用户手写数据的正确性；
//     3. `proc` 优先、`ToolRegistrar` 补漏 —— 与"内建工具永久可用"目标
//        精确对齐；
//     4. 幂等：重复调用 `ensureEngine` 时，内建 tool 会被快照命中而跳过。
//
//   已知取舍：如果未来某个外部 JSON 刻意想**覆盖** proc 层同名的 tool，
//   本方案会跳过、不覆盖。这是**有意的**：proc 层是内建能力的权威来源，
//   外部想覆盖应另起 tool 名（如 `run_python_alt`），而不是复用内建名。
//
// 【关于 unregister】
//
//   本类不维护 `#registered` 记账表。`unregister(engineId)` 的做法是：
//   从 spec 重新生成 tools，对每个 tool 先查 `globalToolDB` 当前内建
//   tool 快照（`listBuiltinTools().name` 集合）：
//     - 命中 → 该 tool 属于 proc 层内建实现，**跳过**，不注销；
//     - 未命中 → 该 tool 是本 registrar 注册的（或从未注册），执行注销。
//
//   与"停用 = 只清磁盘，不封工具"的产品语义一致：proc 层内建 tool 永不
//   被 `unregister` 清理；本 registrar 为引擎补漏注册的非内建 tool 则
//   随引擎停用而注销。
//
// 【PATH 注入 —— `getReadyBinDirs` 回传】
//
//   `createToolsFromSpec` 产出的 `ToolDefinition.execute()` 在运行期需要
//   一组"已就绪工具运行时的 bin 目录"以合成 PATH（让 bash / node / python
//   的子进程能直接调用 npm / uv / ffmpeg 等）。
//
//   `getReadyBinDirs` 由 manager 注入（历史背景：manager 持有权威 status，
//   带 5 秒 TTL 缓存——bash 调用极其频繁，每次 execute 都扫一遍 engine
//   列表成本可忽略但没必要）。
//
//   本类只是**转发**，不感知缓存策略：
//     - `register` 时把回传包进 ToolFactoryContext（供 execute 用）；
//     - `unregister` 只用到 `tool.name`，但为保持 createToolsFromSpec 调用
//       路径一致（同一份 context 结构），仍传入回传；不影响 init / 卸载。

import { stableConfig } from "$libs/store/stable.js";
import { builtinId } from "$libs/tooldb/naming.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { assembleBuiltinHooks } from "$libs/toolspec/builtin-hooks.js";
import { buildUvEnv } from "$libs/toolspec/programmatic/python.runtime.js";
import { createToolsFromSpec } from "$libs/toolspec/tool-factory.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import type { ReadyRuntime, RegisterToolFn } from "../types.js";
import type { SpecCache } from "./spec.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class ToolRegistrar {
    constructor(
        private readonly specs: SpecCache,
        private readonly assertReady: (engineId: string) => Promise<ReadyRuntime>,
        /**
         * 已就绪工具运行时的 bin 目录清单回传（透传到 tool-factory 的
         * execute 阶段；由 manager 注入，带 TTL 缓存）。
         *
         * 若 manager 端实现变化，本类无需修改 —— 只是转发，不感知缓存。
         */
        private readonly getReadyBinDirs: () => Promise<string[]>,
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
            // 透传：tool-factory 的 execute 会借此把已就绪运行时的 bin 目录
            // 前置到 PATH（bash 等「调度器」可直接按裸名调用 npm / uv /
            // ffmpeg 等，无需绝对路径）。
            getReadyBinDirs: () => this.getReadyBinDirs(),
        });

        // ── 注册前先取一份"已注册内建 name 快照" ──
        //
        // 为什么在循环里取一次、而不是构造时取一次：
        //   `ToolRegistrar` 是单例，但 `globalToolDB` 的注册顺序受启动
        //   编排影响（`registerBuiltinProcTools()` 与 `ensureEngine()`
        //   谁先都可能）；构造期快照会 stale。
        //
        // 为什么用 `listBuiltinTools().name` 而不是 id / llmName：
        //   `ToolDefinition.name → builtinId(name) → id`、
        //   `ToolDefinition.name → sanitizeToolName(name) → llmName`；
        //   `createToolsFromSpec` 产出的 `ToolDefinition` 也只带 name。
        //   按 name 判等是唯一无歧义的方式。
        //
        // 注意：`listBuiltinTools()` 只返回 proc 层注册的内建 tool，**不
        // 包含**本 registrar 自己注册的 tool。因此本快照只用于"跳过内建
        // 同名 tool"，不承担"本 registrar 历史注册去重"的职责。
        const alreadyRegistered = new Set(
            appLife.globalToolDB.listBuiltinTools().map((m) => m.name),
        );

        const register =
            registerTool ??
            ((def: ToolDefinition<unknown, unknown>) =>
                appLife.globalToolDB.register(def));

        for (const tool of tools) {
            // 已由 proc 层注册过：跳过。
            //
            // 这里**不**额外记账 —— 该 tool 不属于本 registrar 的管辖
            // 范围；后续 `unregister` 也不应对它做任何假设。
            if (alreadyRegistered.has(tool.name)) {
                Logger.debug(
                    `[CodeRuntime] 工具 ${tool.name} 已由 proc 层注册，` +
                    `ToolRegistrar 跳过（engine=${engineId}）。`,
                );
                continue;
            }

            // 真正注册。
            try {
                await register(tool);
                // 同步更新快照：避免本 engine 内多 tool 中
                // 有重名（理论上不可能，但防御性一致）。
                alreadyRegistered.add(tool.name);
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
        const loaded = await this.specs.get(engineId);
        if (!loaded) return;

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
            // unregister 只取 `tool.name`（走 `globalToolDB.unregister`），
            // 不执行任何 tool 逻辑，因此 env / PATH 注入不会发生。
            // 仍传入真实的 `getReadyBinDirs` 回调，保持 createToolsFromSpec
            // 调用参数一致；不会触发任何副作用（execute 未被调用）。
            getReadyBinDirs: () => this.getReadyBinDirs(),
        });

        // ── 注销前先取一份"已注册内建 name 快照" ──
        //
        // `listBuiltinTools()` 只返回 proc 层注册的内建 tool，不包含本
        // registrar 自己注册的 tool。因此：
        //   - 命中 → 属于内建 proc 层，跳过注销（内建 tool 与引擎生命
        //     周期解耦，"停用"不封工具）；
        //   - 未命中 → 本 registrar 注册的（或从未注册），执行注销。
        const alreadyRegistered = new Set(
            appLife.globalToolDB.listBuiltinTools().map((m) => m.name),
        );

        for (const tool of tools) {
            if (alreadyRegistered.has(tool.name)) {
                Logger.debug(
                    `[CodeRuntime] 工具 ${tool.name} 属于内建 proc 层，` +
                    `跳过注销（engine=${engineId}）。`,
                );
                continue;
            }

            try {
                const removed = await appLife.globalToolDB.unregister(tool.name);
                if (!removed) {
                    await appLife.globalToolDB.unregister(builtinId(tool.name));
                }
                Logger.log(
                    `[CodeRuntime] 工具 ${tool.name} 已注销（engine=${engineId}）。`,
                );
            } catch (error) {
                Logger.warn(
                    `[CodeRuntime] 注销工具 ${tool.name} 失败：${errorMessage(error)}`,
                );
            }
        }
    }
}