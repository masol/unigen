// packages/main/src/libs/blueprint/capability/local/template.ts

import {
    HISTORY_SERVICE_TYPE,
    type IHistoryService,
} from "$libs/blueprint/services/history/service.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import Logger from "electron-log/main.js";
import Handlebars, {
    type HelperDelegate,
    type TemplateDelegate,
} from "handlebars";
import { randomUUID } from "node:crypto";
import { getErrorMessage } from "radashi";
import {
    buildHistoriesMap,
    loadFullHistoryFromPrjDB,
    loadHistoryForTemplate,
} from "./agent/history.js";
import type { PacRunState } from "./agent/types.js";
import {
    FILE_CONTENT_HELPER,
    HISTORY_VAR, INPUT_VAR,
    PACKCODE_HELPER,
    SETTING_VAR, SKILL_CONTENT_HELPER, STORAGE_HELPER, TOOL_DOC_VAR,
    loadInputVar, loadPackCode, loadSkillContent, loadStorageValue,
    readFileContent, resolveContentPath,
} from "./context/index.js";
import { PAC_GLOBAL_HELPERS } from "./helpers.js";
import type { CompiledPacAgent, JsonValue } from "./type.js";

/* ------------------------------------------------------------------ *
 * 编译缓存
 * ------------------------------------------------------------------ */

// 编译期统一关闭转义:模板输出是发给 LLM 的纯文本,不是 HTML。
const COMPILE_OPTS: CompileOptions = { noEscape: true };

const cache = new WeakMap<CompiledPacAgent, {
    system?: TemplateDelegate;
    user?: TemplateDelegate;
}>();

function getDelegates(c: CompiledPacAgent) {
    let e = cache.get(c);
    if (!e) {
        e = {};
        if (c.systemTemplate) e.system = Handlebars.compile(c.systemTemplate, COMPILE_OPTS);
        if (c.userTemplate) e.user = Handlebars.compile(c.userTemplate, COMPILE_OPTS);
        cache.set(c, e);
    }
    return e;
}

/* ------------------------------------------------------------------ *
 * 异步占位符机制
 * ------------------------------------------------------------------ *
 *
 * 背景：Handlebars 4.7 是**同步**模板引擎。helper 一旦返回 Promise，会被
 * 直接 `String(promise)` 化为 "[object Promise]" 并进入最终文本——外层无法
 * 通过 thenable 检测补救。但有些 helper（典型是 `{{fileContent}}` 与
 * `{{skillContent}}`）天然是异步的 I/O，若为了兼容模板引擎而同步读盘 / 读库，
 * 会阻塞 Electron 主进程。
 *
 * 方案：
 *   1. helper 被调用时立即生成唯一占位符（前缀 + UUID + 后缀）并**同步返回**；
 *   2. 将真正的异步任务及其占位符推入本轮渲染专属的 `pending` 数组；
 *   3. 模板渲染完成后，`await Promise.all(pending)`；
 *   4. 用每个占位符对应的最终字符串替换正文；
 *   5. 失败时不抛出：错误信息本身取代占位符，保证一次失败不打断整个渲染，
 *      同时把具体路径 / 错误原因暴露给 LLM 和阅读模板的人。
 *
 * 占位符包裹字符使用 `\u0001`(SOH)，几乎不可能出现在普通源文件里，
 * 且 `noEscape: true` 下 Handlebars 会原样透传，不会被 HTML 转义破坏。
 */

const ASYNC_TOKEN_PREFIX = "\u0001PAC-ASYNC:";
const ASYNC_TOKEN_SUFFIX = ":PAC-END\u0001";

interface PendingReplacement {
    token: string;
    promise: Promise<string>;
}

function makeAsyncToken(): string {
    return `${ASYNC_TOKEN_PREFIX}${randomUUID()}${ASYNC_TOKEN_SUFFIX}`;
}

/**
 * 用占位符对应的异步结果替换正文。
 *
 * - 无占位符时零成本短路；
 * - `pending` 里的每个 promise 都在 helper 内部 `.catch` 过（失败时返回
 *   `[xxx 错误: ...]` 字符串），因此这里不需要再包一层 try/catch，也不需要
 *   把内层 map 写成 async；直接 `Promise.all` 等待全部完成即可。
 * - 使用 split/join 而非 `replaceAll`，避免替换值中的 `$&` / `$1` 触发正则替换语义。
 */
async function resolveAsyncPlaceholders(
    rendered: string,
    pending: PendingReplacement[],
): Promise<string> {
    if (pending.length === 0 || rendered.length === 0) return rendered;

    Logger.debug(
        `[PAC] resolveAsyncPlaceholders: pending=${pending.length}, rendered.length=${rendered.length}`,
    );

    const values = await Promise.all(pending.map((p) => p.promise));

    let out = rendered;
    for (let i = 0; i < pending.length; i++) {
        const token = pending[i].token;
        // 正常情况占位符只出现一次；若因某种极端情况出现多次，也全部替换。
        if (!out.includes(token)) continue;
        out = out.split(token).join(values[i]);
    }
    return out;
}

/* ------------------------------------------------------------------ *
 * 渲染上下文 / helper 构建
 * ------------------------------------------------------------------ */

/**
 * FM 中已被框架消费的字段,渲染时不再暴露到模板上下文根。
 *
 * **必须 strip 的原因（按字段）**：
 *  - `inputs` / `outputs`：`renderContext` 里已有同名的运行期字段
 *    （`inputs` = 结构化输入值；`outputs` = 编译期 schema）。若不 strip，
 *    `...stripReserved(fm)` 会以 fm 原始 schema 覆盖运行期输入值，
 *    这是真实的数据丢失 bug。
 *  - settings 字段（maxSteps / streaming / reasoning / persist / history /
 *    timeout / temperature / maxOutputTokens / toolCallConcurrency / strict）：
 *    已由 `resolveSettings` 归一化，直接 expose 原始 fm 值会让"模板作者看到的值"
 *    与"运行期实际使用的值"不一致；应统一通过 `{{setting}}` 访问。
 *  - `name` / `description` / `tools` / `skills` / `knowledgeBases` /
 *    `userTemplate` / `userTemplatePath` / `useTemplate` / `setDefault` /
 *    `requireModel` / `model`：编译期 / 运行期配置，暴露给模板容易误导
 *    （例如 `{{tools}}` 期望是工具描述，实际是原始数组）。
 *
 * 若未来要让 `name` / `description` 可直接引用，建议**显式**加入 renderContext
 * （如 `[NAME_VAR]: c.name`），而不是取消 strip。
 */
const RESERVED = new Set([
    "name", "description", "inputs", "outputs",
    "tools", "skills", "knowledgeBases", "maxSteps",
    "userTemplate", "userTemplatePath", "useTemplate",
    "setDefault", "streaming", "reasoning", "persist", "history",
    "timeout", "temperature", "maxOutputTokens", "toolCallConcurrency", "strict",
    "requireModel", "model",
]);

function stripReserved(fm: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fm)) {
        if (!RESERVED.has(k)) out[k] = v;
    }
    return out;
}

/**
 * 单次模板渲染专属的 helpers + pending 占位符队列。
 *
 * system 与 user 模板各自调用一次 `createHelpers()`，两边的异步占位符队列
 * 相互隔离：`fileContent` / `skillContent` / `packcode` 在 system 里返回的
 * token 只在 system 的 pending 中，替换时互不干扰，也避免"用一个模板的
 * pending 去替换另一个模板正文"的荒谬。
 */
interface RenderHelpers {
    helpers: Record<string, HelperDelegate>;
    pending: PendingReplacement[];
}

/**
 * 跨两份模板共享的渲染资源：一次 `buildRenderBundle` 只产生一份 context，
 * 其中 I/O（`loadInputVar` / `loadHistoryForTemplate` / `buildHistoriesMap` /
 * `loadFullHistoryFromPrjDB`）只发生一次。system / user 各自 `createHelpers()`
 * 得到独立的 pending。
 */
interface RenderBundle {
    context: Record<string, unknown>;
    createHelpers(): RenderHelpers;
}

/**
 * `useTemplate` 开关的唯一真相源：
 *   编译期 `front matter.useTemplate` → `CompiledPacAgent.settings.useTemplate`。
 *
 * 客户端的"切换模板"语义是**直接修改源文件并重新编译**，
 * 不通过 `ctx.settings` 动态注入——`resolveEffectiveSettings` 已将
 * `useTemplate` 列入 `NON_OVERRIDABLE`，保证此处值始终是编译期产物。
 */
function isUseTemplate(c: CompiledPacAgent): boolean {
    return c.settings.useTemplate;
}

const FULL_HISTORY_HELPER = "fullHistory";

/**
 * 读取当前会话的 history 服务（若存在）。
 *
 * 语义：
 *   - 服务未注册 → 返回 null，调用方按"无限制"处理（保持既有行为）；
 *   - 服务已注册 → 返回实例，调用方可读取 `nohist` / `nofullhist` 控制历史输出。
 *
 * 该函数只做**查询**，不改变服务状态；异常时静默降级为 null（服务异常不应
 * 阻断模板渲染）。
 */
function getHistoryService(ctx: IRunnerContext): IHistoryService | null {
    try {
        if (!ctx.services?.has(HISTORY_SERVICE_TYPE)) return null;
        return ctx.services.get<IHistoryService>(HISTORY_SERVICE_TYPE);
    } catch (e) {
        Logger.warn(`[PAC] 读取 history 服务失败，按无限制处理:`, e);
        return null;
    }
}

/**
 * 构建一次模板渲染所需的共享资源（context）与 helpers 工厂。
 *
 * 关键设计:
 *  1. **预计算无参 helper 值**：input / history / tool / setting 在进入
 *     Handlebars 之前完成 await，再以同步 helper（返回已算好的值）注入；
 *     不依赖 Handlebars 的任何异步路径。
 *  2. **history 支持 scope 参数**：预计算阶段已把「当前历史」「全部 histories 快照」
 *     准备好，helper 仅做按 key 分派。
 *  3. **history 服务拦截（关键）**：
 *     - 若 `ctx.services` 中存在 history 服务且 `nohist === true`，
 *       **所有** `{{history ...}}` 变体（含 `{{history "root"}}` / `{{history "sub/foo"}}`）
 *       一律输出空数组；跳过 `loadHistoryForTemplate` / `buildHistoriesMap` 的昂贵 I/O。
 *     - 若 `nofullhist === true`，`{{fullHistory ...}}`（含 `{{fullHistory "root"}}`）
 *       输出空数组；跳过 `loadFullHistoryFromPrjDB` 的 withTraces 慢查询。
 *     - 服务缺失时按"无限制"处理，保持既有行为。
 *  4. **fullHistory 惰性预计算**：仅当模板源码里出现 `fullHistory` 字面量时，
 *     才读 PrjDB withTraces；否则保持空数组，避免每次渲染都多一次慢查询。
 *     该判断为字符串匹配（可能有 false positive，但 false positive 只是多读
 *     一次数据，不影响正确性）。
 *  5. **storage helper 同步化**：底层 PrjDB 读取本就同步（见 context/storage.ts），
 *     helper 直接返回 JsonValue。
 *  6. **fileContent / skillContent / packcode 异步占位符**：
 *     - 路径解析 / 参数校验为同步，失败直接返回错误字符串；
 *     - 读取走异步 I/O，先同步返回占位符并推入当前渲染的 pending，
 *       渲染完成后统一替换；
 *     - 每个模板渲染用独立 pending（见 `RenderHelpers`）。
 *  7. 同时把预计算值放入 context（同名键），作为极端情况下 helper 未注册的
 *     兜底（例如模板作者使用了 `{{#with input}}` 而非 subexpression 调用）。
 *
 * 编译期**不再**扫描模板变量：helper 是运行期被动调用的；未定义变量在
 * Handlebars 中本就渲染为空串，不会阻断渲染。
 */
async function buildRenderBundle(
    c: CompiledPacAgent,
    ctx: IRunnerContext,
    state: PacRunState,
    inputs: Record<string, unknown>,
    effectiveDefaults: Record<string, JsonValue>,
    isRoot: boolean,
    allowBodyFallback: boolean,
): Promise<RenderBundle> {
    const fm = c.config as Record<string, unknown>;

    // history 服务拦截：控制 {{history ...}} / {{fullHistory ...}} 的输出。
    // 服务缺失时按无限制处理（保持既有行为）。
    const historyService = getHistoryService(ctx);
    const nohist = historyService?.nohist === true;
    const nofullhist = historyService?.nofullhist === true;

    if (historyService && (nohist || nofullhist)) {
        Logger.debug(
            `[PAC] history 服务已生效: agent="${c.name}", ` +
            `nohist=${nohist}, nofullhist=${nofullhist}`,
        );
    }

    // 预计算无参 helper 值（任何失败/降级逻辑已在各 loader 内部处理）。
    const inputVal = await loadInputVar(ctx, inputs, allowBodyFallback);

    // 当前 agent 历史（受 settings.history 约束）。
    // 与 `{{history}}` 无参调用一致。
    // 若 nohist=true，跳过 I/O 直接置空。
    const currentHistory = nohist
        ? []
        : await loadHistoryForTemplate(ctx, state, c, isRoot);

    // 按 scope 查找的历史快照：
    //   - "root"     → 根会话完整历史（PrjDB，不受 settings.history 约束）
    //   - "<sub/id>" → 指定子 agent 的内存历史（浅拷贝）
    // 供 `{{history "root"}}` / `{{history "sub/foo"}}` 使用。
    // 若 nohist=true，跳过 I/O 直接置空对象。
    const historiesMap: Record<string, unknown[]> = nohist
        ? {}
        : await buildHistoriesMap(ctx, state);

    // fullHistory 惰性预计算：
    //   - nofullhist=true 时强制置空（不关心模板是否引用）；
    //   - 否则仅在两份模板源码出现 "fullHistory" 字面量时读取 PrjDB withTraces。
    const needFullHistory = !nofullhist && (
        c.systemTemplate.includes(FULL_HISTORY_HELPER) ||
        c.userTemplate.includes(FULL_HISTORY_HELPER)
    );
    const fullHistoryVal = needFullHistory
        ? await loadFullHistoryFromPrjDB(
            ctx,
            [ctx.msgId, state.messageId].filter(
                (id): id is string => typeof id === "string" && id.length > 0,
            ),
        )
        : [];

    const toolDocVal = c.toolDoc;
    const settingVal = c.settings;

    /**
     * `{{history}}` / `{{history "<scope>"}}` 的运行时实现。
     *
     * 参数形态：
     *   - 无参：Handlebars 传入 [HelperOptions]，pop 后长度 0 → scope=undefined
     *   - "root"：scope="root"，命中 historiesMap.root
     *   - "sub/foo"：scope="sub/foo"，命中 historiesMap["sub/foo"]
     *
     * nohist 拦截在此层**不再单独处理**：预计算阶段已把 currentHistory 与
     * historiesMap 置空，本 helper 的返回值自然为空数组。
     */
    const historyHelper: HelperDelegate = (...args: unknown[]) => {
        void args.pop(); // 丢弃 HelperOptions
        const rawScope = args.length > 0 ? args[0] : undefined;
        const scope = typeof rawScope === "string" ? rawScope.trim() : "";

        if (!scope) return currentHistory;
        return historiesMap[scope] ?? [];
    };

    /**
     * `{{fullHistory}}` / `{{fullHistory "root"}}` 的运行时实现。
     *
     * 语义：
     *   - 无参 / "root"：全量会话历史（assistant 已替换为 transcript）；
     *   - 其它 scope：暂不支持，返回空数组（未来如需支持从 subAgentHistories
     *     生成 transcript，可在此扩展）。
     *
     * 注意：即使模板中未出现 fullHistory，本 helper 也注册；返回空数组是安全
     * 的（用 {{#each}} 遍历空数组没有输出）。
     * nofullhist 拦截在此层**不再单独处理**：预计算阶段已把 fullHistoryVal
     * 置空，本 helper 的返回值自然为空数组。
     */
    const fullHistoryHelper: HelperDelegate = (...args: unknown[]) => {
        void args.pop(); // 丢弃 HelperOptions
        const rawScope = args.length > 0 ? args[0] : undefined;
        const scope = typeof rawScope === "string" ? rawScope.trim() : "";
        if (!scope || scope === "root") return fullHistoryVal;
        return [];
    };

    const renderContext: Record<string, unknown> = {
        project: ctx.prj,
        command: ctx.cmd,
        inputs,
        outputs: c.config.outputs ?? null,
        // 预计算值入 context：既可被 helper 覆盖，又能在 helper 缺失时兜底。
        [INPUT_VAR]: inputVal,
        [HISTORY_VAR]: currentHistory,
        [FULL_HISTORY_HELPER]: fullHistoryVal,
        [TOOL_DOC_VAR]: toolDocVal,
        [SETTING_VAR]: settingVal,
        ...stripReserved(fm),
    };

    const createHelpers = (): RenderHelpers => {
        const pending: PendingReplacement[] = [];

        const storageHelper: HelperDelegate = (...args: unknown[]): JsonValue => {
            void args.pop(); // 丢弃 HelperOptions
            const key = String(args[0] ?? "").trim();
            const fallback = args.length > 1 ? (args[1] as JsonValue) : undefined;

            if (!key) {
                Logger.warn(
                    `[PAC] ${c.sourcePath}: {{${STORAGE_HELPER}}} 缺少 key 参数,渲染为空串`,
                );
                return "";
            }
            return loadStorageValue(key, ctx, effectiveDefaults, fallback);
        };

        /**
         * `{{fileContent "path"}}`。
         *
         * 路径解析是同步的，失败立即返回错误字符串；读取是异步的，先同步返回占位符，
         * 渲染完成后由 resolveAsyncPlaceholders 统一回填。任何读取异常都会被捕获并
         * 以错误信息的形式取代占位符，不打断模板渲染/主进程。
         */
        const fileContentHelper: HelperDelegate = (...args: unknown[]) => {
            void args.pop(); // 丢弃 HelperOptions

            const raw = args[0];
            if (typeof raw !== "string" || raw.trim().length === 0) {
                Logger.warn(
                    `[PAC] ${c.sourcePath}: {{${FILE_CONTENT_HELPER}}} 缺少 path 参数或参数不是字符串字面量,渲染为空串。` +
                    `正确写法示例: {{${FILE_CONTENT_HELPER} "$test.txt"}}（路径必须加引号）`,
                );
                return "";
            }

            const rawPath = raw.trim();

            // 路径解析是纯同步计算，失败直接以错误字符串落入正文。
            try {
                resolveContentPath(rawPath, c, ctx.prj);
            } catch (e) {
                Logger.warn(
                    `[PAC] ${c.sourcePath}: {{${FILE_CONTENT_HELPER} "${rawPath}"}} 路径解析失败`,
                    e,
                );
                return `[fileContent 错误: ${getErrorMessage(e)}]`;
            }

            // 异步读取：立即返回占位符，稍后统一替换。
            Logger.debug(
                `[PAC] ${c.sourcePath}: fileContent 占位符注入: path="${rawPath}"`,
            );
            const token = makeAsyncToken();
            const promise = readFileContent(rawPath, c, ctx.prj).catch((e) => {
                Logger.warn(
                    `[PAC] ${c.sourcePath}: {{${FILE_CONTENT_HELPER} "${rawPath}"}} 读取失败`,
                    e,
                );
                return `[fileContent 错误: ${getErrorMessage(e)}]`;
            });
            pending.push({ token, promise });
            return token;
        };

        /**
         * `{{skillContent "skill-id" ["path"]}}`。
         *
         * 与 `fileContent` 完全同构：先同步返回占位符，渲染完成后回填。
         * 第一个参数是 Skill id（带 / 不带 `skill:` 前缀均可）；第二个参数可选，
         * 是 Skill 目录内的扩展文件相对路径。
         *
         * 语义与 `load_skill` 工具对齐：
         *   - 只传 id → 返回「名称 + 描述 + 正文」；
         *   - id + path → 返回该扩展文件的 Markdown 内容。
         */
        const skillContentHelper: HelperDelegate = (...args: unknown[]) => {
            void args.pop(); // 丢弃 HelperOptions

            const rawId = args[0];
            if (typeof rawId !== "string" || rawId.trim().length === 0) {
                Logger.warn(
                    `[PAC] ${c.sourcePath}: {{${SKILL_CONTENT_HELPER}}} 缺少 id 参数或参数不是字符串字面量,渲染为空串。` +
                    `正确写法示例: {{${SKILL_CONTENT_HELPER} "skill:my-skill"}}（id 必须加引号）`,
                );
                return "";
            }

            const rawPathArg = args[1];
            const relativePath =
                typeof rawPathArg === "string" && rawPathArg.trim().length > 0
                    ? rawPathArg.trim()
                    : undefined;

            const skillId = rawId.trim();

            Logger.debug(
                `[PAC] ${c.sourcePath}: skillContent 占位符注入: id="${skillId}"` +
                `${relativePath ? `, path="${relativePath}"` : ""}`,
            );

            const token = makeAsyncToken();
            const promise = loadSkillContent(skillId, relativePath).catch((e) => {
                const msg = getErrorMessage(e);
                Logger.warn(
                    `[PAC] ${c.sourcePath}: {{${SKILL_CONTENT_HELPER} "${skillId}"${relativePath ? ` "${relativePath}"` : ""}}} 读取失败: ${msg}`,
                    e,
                );
                return `[skillContent 错误: ${msg}]`;
            });
            pending.push({ token, promise });
            return token;
        };

        /**
         * `{{packcode}}` / `{{packcode "path"}}`。
         *
         * 与 `fileContent` / `skillContent` 同构：同步返回占位符，渲染完成后回填。
         * 无参时扫描默认 PAC 目录（meta/pac），有参时扫描项目根下的指定相对路径。
         */
        const packcodeHelper: HelperDelegate = (...args: unknown[]) => {
            void args.pop(); // 丢弃 HelperOptions

            let relativePath: string | undefined;
            if (args.length > 0) {
                const raw = args[0];
                if (typeof raw !== "string") {
                    Logger.warn(
                        `[PAC] ${c.sourcePath}: {{${PACKCODE_HELPER}}} 的参数必须是字符串字面量,渲染为空串。` +
                        `正确写法示例: {{${PACKCODE_HELPER} "some/path"}}`,
                    );
                    return "";
                }
                const trimmed = raw.trim();
                relativePath = trimmed.length > 0 ? trimmed : undefined;
            }

            const token = makeAsyncToken();
            const promise = loadPackCode(relativePath, ctx.prj).catch((e) => {
                const msg = getErrorMessage(e);
                Logger.warn(
                    `[PAC] ${c.sourcePath}: {{${PACKCODE_HELPER}${relativePath ? ` "${relativePath}"` : ""}}} 执行失败: ${msg}`,
                    e,
                );
                return `[packcode 错误: ${msg}]`;
            });
            pending.push({ token, promise });
            return token;
        };

        return {
            helpers: {
                [INPUT_VAR]: () => inputVal,
                [HISTORY_VAR]: historyHelper,
                [FULL_HISTORY_HELPER]: fullHistoryHelper,
                [TOOL_DOC_VAR]: () => toolDocVal,
                [SETTING_VAR]: () => settingVal,
                [STORAGE_HELPER]: storageHelper,
                [FILE_CONTENT_HELPER]: fileContentHelper,
                [SKILL_CONTENT_HELPER]: skillContentHelper,
                [PACKCODE_HELPER]: packcodeHelper,
            },
            pending,
        };
    };

    return { context: renderContext, createHelpers };
}

/* ------------------------------------------------------------------ *
 * 缺失 helper / 变量：原样回吐的兜底（per-render，非全局注册）
 * ------------------------------------------------------------------ *
 *
 * 背景：
 *   Handlebars 在 `{{...}}` 找不到 helper、且不是一个存在性的 context 属性时，
 *   会走它自己内置的 `helperMissing` / `blockHelperMissing`：
 *     - 无参 `{{unknown}}`：默认 helperMissing 返回 undefined（静默丢失）；
 *     - 带参 `{{unknown arg}}` / `{{unknown a=1}}`：默认 helperMissing **抛错**
 *       `Missing helper: "unknown"`，整轮模板渲染直接中断，任务无法继续。
 *
 *   PAC 的模板从不假设作者一定写对 helper 名，且**不能修改源文件**（比如用户
 *   在上游的下发里带错了名字），因此必须容错：把误写原文原样回吐给 LLM，
 *   让它自己感知「这里有个未知 helper」并决定怎么处理。
 *
 * 实现约束：
 *   1. **不做全局 `Handlebars.registerHelper`**：Handlebars 4.7 下通过
 *      `delegate(context, { helpers })` 的**局部注入**（merged）才是靠得住
 *      的覆盖方式；本次沿用同一机制，绝不写全局注册。
 *   2. **绝不抛错**：所有重建过程都 try/catch；渲染块内容失败时走空字符串并
 *      Logger.warn，把失败限制在「这一个误写」而不影响整轮渲染。
 *   3. **近似还原**：Handlebars 不向 helper 暴露源码文本（无 `options.loc`
 *      源码），参数只能从**求值后的值**近似重建；能保证同一个字面量写法
 *      （字符串/数字/布尔/null/对象/数组）还原出语义等价的表达式。这是
 *      可以接受的目标——让 LLM 看见自己写错了，而不是逐字节比对。
 *   4. **`blockHelperMissing` 谨慎介入**：只拦截「命中了 context 里不存在的名字，
 *      值 `undefined`」这一典型误写场景；其余情况（falsy / 数组 / 对象 /
 *      字符串）一律委托 Handlebars 默认实现，避免破坏 `{{#each foo}}` 等语义。
 *   5. **日志去重**：per-render 用 Set 去重，防止误写出现在 `{{#each}}` 里
 *      被循环刷屏。
 *
 * 未处理（风险较高、留待后续评估）：
 *   - unknown **partial**（`{{> foo}}`）：Handlebars 运行时抛
 *     `The partial foo could not be found`，没有类似 `helperMissing` 的 hook。
 *     需要用 `options.partials` 做 Proxy 才能拦截，与内部 `hasOwnProperty`
 *     检查可能冲突，本次不改。
 */

interface MissingHelperOptions {
    name?: string;
    hash?: Record<string, unknown>;
    fn?: (ctx: unknown, options?: unknown) => unknown;
    inverse?: (ctx: unknown, options?: unknown) => unknown;
}

/** 把「求值后的实参」近似 λ 化为一个模板字面量。 */
function serializeMissingArg(value: unknown): string {
    if (typeof value === "string") return JSON.stringify(value);
    if (
        typeof value === "number" ||
        typeof value === "boolean" ||
        value === null
    ) {
        return String(value);
    }
    if (value === undefined) return "undefined";
    // Handlebars.SafeString 等含 `.string` 的包装：取回内部原文
    if (
        typeof value === "object" &&
        value !== null &&
        "string" in value &&
        typeof (value as { string?: unknown }).string === "string"
    ) {
        return JSON.stringify((value as { string: string }).string);
    }
    try {
        const json = JSON.stringify(value);
        return typeof json === "string" ? json : String(value);
    } catch {
        return String(value);
    }
}

/** 组装 `name arg1 arg2 k=v …` 形式的表达式头部（不带外层花括号）。 */
function buildMissingTagHead(
    name: string,
    params: readonly unknown[],
    hash: Record<string, unknown> | undefined,
): string {
    const parts: string[] = [name];
    for (const p of params) parts.push(serializeMissingArg(p));
    if (hash) {
        for (const [k, v] of Object.entries(hash)) {
            parts.push(`${k}=${serializeMissingArg(v)}`);
        }
    }
    return parts.join(" ");
}

/** 还原 `{{name arg k=v}}`。 */
function renderMissingMustache(
    name: string,
    params: readonly unknown[],
    options: MissingHelperOptions | undefined,
): string {
    const head = buildMissingTagHead(name, params, options?.hash);
    return `{{${head}}}`;
}

/**
 * 还原 `{{#name arg k=v}}…{{/name}}`。
 *
 * 块内容会被**递归渲染**：让块里的其他误写也能被 helperMissing 继续兜底，
 * 同时正常的 `{{project}}` 之类的引用仍能取到值。**任何异常都吞掉**，
 * 绝不把错误传播到外层。
 */
function renderMissingBlock(
    name: string,
    params: readonly unknown[],
    options: MissingHelperOptions | undefined,
    outerCtx: unknown,
): string {
    const head = buildMissingTagHead(name, params, options?.hash);
    const open = `{{#${head}}}`;
    const close = `{{/${name}}}`;

    let inner = "";
    if (typeof options?.fn === "function") {
        try {
            const r = options.fn(outerCtx);
            inner = typeof r === "string" ? r : String(r ?? "");
        } catch (e) {
            Logger.warn(
                `[PAC] 渲染误写块级 helper "${name}" 的内容失败，已用空内容替代:`,
                e,
            );
        }
    }

    let inverse = "";
    if (typeof options?.inverse === "function") {
        try {
            const r = options.inverse(outerCtx);
            inverse = typeof r === "string" ? r : String(r ?? "");
        } catch (e) {
            Logger.warn(
                `[PAC] 渲染误写块级 helper "${name}" 的 inverse 分支失败:`,
                e,
            );
        }
    }

    // 有 inverse 内容（模板里出现过 `{{else}}`）就带出来，但 `{{else}}` 的语义
    // 已经无法精确还原为「原来的 else 分支」——这里只保证把中间块塞回去。
    const body = inverse ? `${inner}{{else}}${inverse}` : inner;
    return `${open}${body}${close}`;
}

/**
 * 渲染单个模板为字符串。
 *
 * **Helpers 合并策略**：
 *   Handlebars 4.7 的 `runtime.js` 在 `options.helpers` 存在时，会把
 *   `container.helpers` 整体替换为 `extend({}, container.helpers, options.helpers)`
 *   的副本 —— 而 `container.helpers` 在首次 `_setup` 不显式带上
 *   `env.helpers`（即 `Handlebars.helpers`）。其后果是：
 *     - 内置 block helper（`if` / `unless` / `each` / `with` / `lookup`）失效，
 *       `{{#if}}` 退化为 `blockHelperMissing`、`{{#each}}` 只调用一次 block；
 *     - 仅存在于 `Handlebars.helpers` 的 helper 完全不在作用域内。
 *
 *   因此这里**显式三层合并**（后者覆盖前者）：
 *     1. `Handlebars.helpers`：内置 helper 底座（if / each / with / lookup / ...）；
 *     2. `PAC_GLOBAL_HELPERS`：helpers.ts 中定义的纯函数 helper（isTruthyFlag）；
 *     3. `helpers`：本次渲染专属的业务 helper（storage / history / fileContent ...）；
 *     4. **最后** 补充 `helperMissing` / `blockHelperMissing`：覆盖 Handlebars
 *        自带默认实现，让「误写的 helper / 变量」原样回吐而不是抛错。
 *
 *   per-render 业务 helper 拥有最高优先级，同时内置 helper 与 PAC 全局 helper
 *   始终可见。PAC 全局 helper 通过显式合并而非 `registerHelper` 注入，避免
 *   模块加载期副作用与 tree-shake 下的重复注册。
 *   本次的 `helperMissing` / `blockHelperMissing` 也**不写全局注册**，只进
 *   本函数的局部 `merged`，与 `helpers.ts` 遵循同一原则。
 *
 * Handlebars 4.7 是同步模板引擎，因此这里只负责同步渲染；占位符替换由
 * `resolveAsyncPlaceholders` 在渲染完成后执行。
 */
function renderTemplate(
    delegate: TemplateDelegate,
    context: Record<string, unknown>,
    helpers: Record<string, HelperDelegate>,
): string {
    // per-render 去重：同一个误写名在一次渲染里出现多次（典型 `{{#each}}` 循环
    // 内部）时，只 warn 一次，避免日志刷屏。
    const warnedMissingNames = new Set<string>();
    const warnOnce = (name: string, rendered: string): void => {
        if (warnedMissingNames.has(name)) return;
        warnedMissingNames.add(name);
        Logger.warn(
            `[PAC] 模板中引用了不存在的 helper 或变量 "${name}"，已原样输出: ${rendered}`,
        );
    };

    /**
     * 缺失 helper 的兜底（替代 Handlebars 默认的 `helperMissing`）。
     *
     * 使用普通 function（非 arrow），因为块级分支要用 `this` 作为块外 context
     * 去渲染 `options.fn` / `options.inverse`。
     */
    const helperMissingDelegate = function (
        this: unknown,
        ...args: unknown[]
    ) {
        const options = args[args.length - 1] as MissingHelperOptions | undefined;
        const name = typeof options?.name === "string" ? options.name : "";
        if (!name) {
            // Handlebars 内部偶尔会以空名字来调用；给出空串，不抛错。
            Logger.warn(`[PAC] helperMissing 被以空 name 触发，已跳过`);
            return "";
        }

        const params = args.slice(0, -1);
        const hasBlock = typeof options?.fn === "function";

        const rendered = hasBlock
            ? renderMissingBlock(name, params, options, this)
            : renderMissingMustache(name, params, options);
        warnOnce(name, rendered);

        return new Handlebars.SafeString(rendered);
    } as HelperDelegate;

    // 先拿到 Handlebars 默认的 blockHelperMissing 实现（从全局 env 取，
    // 不受 merged 覆盖影响），用于「context 值正常」的场景兜底。
    const originalBlockHelperMissing = (
        Handlebars as unknown as {
            helpers?: Record<string, unknown>;
        }
    )?.helpers?.blockHelperMissing;

    /**
     * 块级 missing 的兜底。仅拦截「context 值为 `undefined`」这一典型误写场景；
     * 其余场景（falsy / 数组 / 对象 / 字符串）走 Handlebars 默认实现，保证
     * `{{#each foo}}`、`{{#foo}}`（with 简写）、`{{#if}}` 的标准语义不受影响。
     */
    const blockHelperMissingDelegate = function (
        this: unknown,
        ...args: unknown[]
    ) {
        const options = args[args.length - 1] as MissingHelperOptions | undefined;
        const contextValue = args.length >= 2 ? args[0] : undefined;

        if (
            contextValue === undefined &&
            options &&
            typeof options.name === "string"
        ) {
            const name = options.name;
            // 防御式切片：官方签名通常是 `(context, options)`，但不排除某些
            // 版本会塞入额外实参；只有多于 2 个参数时才把它们当作 params。
            const params = args.length > 2 ? args.slice(1, -1) : [];
            const rendered = renderMissingBlock(name, params, options, this);
            warnOnce(name, rendered);
            return new Handlebars.SafeString(rendered);
        }

        if (typeof originalBlockHelperMissing === "function") {
            return (originalBlockHelperMissing as (...a: unknown[]) => unknown).apply(
                this,
                args,
            );
        }
        // 理论上 Handlebars 一定提供默认实现；走到这里时退化为最小语义。
        if (options && typeof options.fn === "function" && contextValue) {
            return options.fn(this);
        }
        if (options && typeof options.inverse === "function") {
            return options.inverse(this);
        }
        return "";
    } as HelperDelegate;

    const merged: Record<string, HelperDelegate> = {
        // 必须显式展开内置 helper，否则 block helper 在 options.helpers 存在时失效。
        ...(Handlebars.helpers as Record<string, HelperDelegate>),
        // PAC 全局纯函数 helper（isTruthyFlag 等）：显式合并，不做全局注册。
        ...PAC_GLOBAL_HELPERS,
        // per-render 业务 helper，拥有最高优先级。
        ...helpers,
        // 放在最后：覆盖 Handlebars 自带的 helperMissing / blockHelperMissing 默认实现。
        // 只进本次渲染的 merged，绝不写全局注册。
        helperMissing: helperMissingDelegate,
        blockHelperMissing: blockHelperMissingDelegate,
    };
    const rendered = delegate(context, { helpers: merged }) as unknown;
    return typeof rendered === "string" ? rendered : String(rendered ?? "");
}

/**
 * 在共享 bundle 上渲染一个具体模板：分配独立 pending，渲染，替换占位符。
 *
 * 注意：这里是**同步渲染 + 异步替换**的边界。`renderTemplate` 同步返回带占位符
 * 的字符串，`resolveAsyncPlaceholders` 异步回填真实内容。`await` 只应该出现在
 * 后者，不应在渲染内部额外 await —— 模板引擎本身是同步的。
 */
async function renderWithBundle(
    delegate: TemplateDelegate,
    bundle: RenderBundle,
    label: "system" | "user",
): Promise<string> {
    const { helpers, pending } = bundle.createHelpers();
    const rendered = renderTemplate(delegate, bundle.context, helpers);
    Logger.debug(
        `[PAC] renderWithBundle(${label}): rendered.length=${rendered.length}, pending=${pending.length}`,
    );
    return resolveAsyncPlaceholders(rendered, pending);
}

/* ------------------------------------------------------------------ *
 * 对外入口
 * ------------------------------------------------------------------ */

/**
 * 一次性渲染系统提示词与用户提示词。
 *
 * 与分别调用 `renderSystemPrompt` + `buildUserPrompt` 相比：
 * - 只构建一次 render bundle（`loadInputVar` / `loadHistoryForTemplate` /
 *   `buildHistoriesMap` / `loadFullHistoryFromPrjDB` 这些 I/O 只做一次）；
 * - system 与 user 各自持有独立的 `pending` 占位符队列，互不干扰；
 * - `useTemplate=false` 时按短路语义直接返回，不构建 render bundle ——
 *   该路径下 user 若为兜底 `{{input}}`，直接调用 `loadInputVar` 注入输入值。
 *
 * **同步渲染 + 异步替换**：`renderWithBundle` 内 `renderTemplate` 是同步的；
 * 两段模板的 `resolveAsyncPlaceholders` 互不依赖，可并行等待以减少总耗时。
 * 二者共享的只有只读的 `bundle.context`，各自的 `createHelpers()` 产生的
 * pending 独立，因此并行安全。
 *
 * 建议新代码用本入口；`renderSystemPrompt` / `buildUserPrompt` 保留给外部
 * 单独需要某一份模板的场景（内部会走相同的构建流程，但仅用于那一份）。
 */
export async function renderPrompts(
    c: CompiledPacAgent,
    ctx: IRunnerContext,
    state: PacRunState,
    inputs: Record<string, unknown>,
    effectiveDefaults: Record<string, JsonValue>,
    isRoot: boolean,
    allowBodyFallback: boolean,
): Promise<{ system: string; user: string }> {
    // 判定 useTemplate 的真实值 —— 排查 `useTemplate: "true"`（字符串被
    // parseBoolean 忽略回落默认 false）导致 {{xxx}} 原样进 prompt 的典型事故。
    Logger.debug(
        `[PAC] renderPrompts: agent="${c.name}", useTemplate=${isUseTemplate(c)}, ` +
        `systemTemplate.length=${c.systemTemplate.length}, ` +
        `userTemplate.length=${c.userTemplate.length}, userTemplateSource=${c.userTemplateSource}`,
    );

    // useTemplate=false：模板原文直接送入 LLM，完全不进入 Handlebars。
    // 兜底模板 `{{input}}` 由 loadInputVar 精确注入输入，显式声明的
    // inline/file 模板尊重作者关闭模板的选择，原样返回。
    if (!isUseTemplate(c)) {
        const system = c.systemTemplate;
        const user = c.userTemplateSource === "default"
            ? await loadInputVar(ctx, inputs, allowBodyFallback)
            : c.userTemplate;
        return { system, user };
    }

    const delegates = getDelegates(c);
    const bundle = await buildRenderBundle(
        c, ctx, state, inputs, effectiveDefaults, isRoot, allowBodyFallback,
    );

    const systemPromise = delegates.system
        ? renderWithBundle(delegates.system, bundle, "system")
        : Promise.resolve("");

    const userPromise = (async (): Promise<string> => {
        if (!delegates.user) {
            Logger.warn(`[PAC] ${c.sourcePath}: userTemplate 为空,返回空用户提示词`);
            return "";
        }
        return renderWithBundle(delegates.user, bundle, "user");
    })();

    // system / user 只在异步占位符回填阶段等待；同步渲染部分按调用顺序直接跑完。
    // 二者共享的 bundle.context 只读、pending 独立，并行 await 是安全的。
    const [system, user] = await Promise.all([systemPromise, userPromise]);
    return { system, user };
}

/**
 * 渲染系统提示词。
 *
 * 单入口便捷方法：内部通过 `renderPrompts` 走完整流程；`useTemplate=false`
 * 时短路返回模板原文，不构建 render bundle。
 *
 * 可用能力:
 *   纯数据       : `{{project}}` `{{command}}` `{{inputs}}` `{{outputs}}`
 *                  + front matter 非保留字段(自动成为 context 根成员)
 *   PAC helper   : `{{input}}` `{{history}}` `{{history "root"}}`
 *                  `{{history "sub/foo"}}` `{{fullHistory}}` `{{fullHistory "root"}}`
 *                  `{{tool}}` `{{setting}}`
 *                  `{{storage "key" "default"}}` `{{fileContent "path"}}`
 *                  `{{skillContent "skill-id"}}` `{{skillContent "skill-id" "path"}}`
 *                  `{{packcode}}` `{{packcode "path"}}`
 *   全局 helper  : `{{isTruthyFlag value}}`（见 helpers.ts 的 PAC_GLOBAL_HELPERS，
 *                  随每次渲染合并，对所有 agent / 所有模板可见）
 *   Handlebars   : `if` / `unless` / `each` / `with` / `lookup` 等
 *
 * **缺失 helper / 变量**：
 *   未注册的 helper 或路径（`{{unknown}}` / `{{unknown a=1}}` /
 *   `{{#unknown}}…{{/unknown}}`）**不再抛错**：被本文件的局部 `helperMissing`
 *   / `blockHelperMissing` 兜底，原样回吐文本并 `Logger.warn`（per-render 去重）。
 *   详见文件内「缺失 helper / 变量：原样回吐的兜底」一节的说明。
 *
 * **history 服务拦截**：
 *   若 `ctx.services` 中注册了 history 服务，则：
 *     - `nohist: true`  → `{{history ...}}` 全族（含 `{{history "root"}}` /
 *                         `{{history "sub/foo"}}`）输出空数组，且跳过历史读取 I/O；
 *     - `nofullhist: true` → `{{fullHistory ...}}` 全族输出空数组，且跳过
 *                            withTraces 慢查询。
 *   服务缺失时按无限制处理，行为与既有版本一致。
 *
 * **调用注意**:helper 作为另一个 helper 的参数时必须用 subexpression 括号,
 * 例如 `{{#if ( input )}}`、`{{#each ( history )}}`、
 * `{{#each ( history "sub/foo" )}}`;
 * 无括号的 `{{#if input}}` 走 context 路径查找，带参 helper 必须使用括号。
 */
export async function renderSystemPrompt(
    c: CompiledPacAgent,
    ctx: IRunnerContext,
    state: PacRunState,
    inputs: Record<string, unknown>,
    effectiveDefaults: Record<string, JsonValue>,
    isRoot: boolean,
    allowBodyFallback: boolean,
): Promise<string> {
    if (!isUseTemplate(c)) return c.systemTemplate;
    return (await renderPrompts(
        c, ctx, state, inputs, effectiveDefaults, isRoot, allowBodyFallback,
    )).system;
}

/**
 * 渲染用户提示词。可用变量/helper 与 {@link renderSystemPrompt} 完全一致。
 *
 * 当 `useTemplate=false` 时:
 *   - `userTemplateSource === "inline"` / `"file"`: 作者显式声明了模板,
 *     尊重其关闭模板的选择,原文返回(即使内容恰好是 `{{input}}`)。
 *   - `userTemplateSource === "default"`: 模板来自兜底 `{{input}}`,
 *     此时直接调用 `loadInputVar` 取出输入值 —— 完全绕开 Handlebars,
 *     避免把字面量 `{{input}}` 送入 LLM。
 *
 * 这一分支专门解决"模板默认关闭,但 `userTemplate` 默认依赖模板子系统"
 * 引发的管线问题:直通 agent 与未声明 userTemplate 的 agent 都能拿到
 * 真实的用户录入。
 */
export async function buildUserPrompt(
    c: CompiledPacAgent,
    ctx: IRunnerContext,
    state: PacRunState,
    inputs: Record<string, unknown>,
    effectiveDefaults: Record<string, JsonValue>,
    isRoot: boolean,
    allowBodyFallback: boolean,
): Promise<string> {
    if (!isUseTemplate(c)) {
        // 兜底模板 `{{input}}` 不进入 Handlebars,直接注入输入值。
        // 显式声明的 inline/file 模板仍原样返回,尊重作者关闭模板的选择。
        if (c.userTemplateSource === "default") {
            return await loadInputVar(ctx, inputs, allowBodyFallback);
        }
        return c.userTemplate;
    }

    return (await renderPrompts(
        c, ctx, state, inputs, effectiveDefaults, isRoot, allowBodyFallback,
    )).user;
}