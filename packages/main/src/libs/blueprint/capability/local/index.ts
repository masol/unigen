// file: index.ts
import { IProjectContext } from "$libs/project/type.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import { scopeRunnerContext } from "../run-env.js";
import type { CapaRunInput, ICapaFunctor } from "../type.js";
import { PacAgent } from "./agent/index.js";
import { compilePacAgent } from "./compiler/index.js";
import type { CompiledPacAgent } from "./type.js";

/**
 * PAC 编译状态机。
 *
 *   idle       : 尚未编译(初始状态;或 failed 后允许重试时被重置)
 *   compiling  : 编译进行中,inflight 持有当前 Promise
 *   ready      : 编译成功,agent 可用
 *   failed     : 编译失败,compileError 记录原因;再次调用 compile 会重置为 idle 并重试
 */
export type CompileStatus = "idle" | "compiling" | "ready" | "failed";

/**
 * PAC (Prompt-as-Code) 本地能力运行环境。
 *
 * 一份 markdown = 一个 agent:
 *   - front matter 声明 name / description / inputs / outputs(JSON Schema)/
 *     tools / maxSteps / userTemplate(内联)/ userTemplatePath(外部文件)/
 *     setDefault / streaming / reasoning / persist / history / timeout /
 *     temperature / maxOutputTokens / toolCallConcurrency / strict / useTemplate
 *   - 正文是 Handlebars 系统提示词模板（仅当 useTemplate === true）。
 *
 * **模板能力体系(helper 模式)**:所有内置能力均以 Handlebars helper 提供,
 * 编译期统一 `noEscape: true`,推荐三重大括号 `{{{ }}}` 显式表达原始输出。
 * 编译期不再对模板做 AST 变量扫描:helper 是运行期按需被动调用的,预扫描在
 * helper 体系下既冗余又对动态访问漏报;未定义变量由 Handlebars 渲染为空串。
 *
 *   纯数据(来自渲染 context,不是 helper):
 *     {{project}} {{command}} {{inputs}} {{outputs}}
 *     + front matter 中未保留的字段
 *
 *   PAC 内置 helper:
 *     {{{input}}}                      用户当前录入(结构化 inputs 或 ctx.cmd.body)
 *     {{{history}}}                    当前 agent 历史 ModelMessage[]
 *     {{{history "root"}}}             根会话完整历史(排除本轮 user / assistant)
 *     {{{history "sub/foo"}}}          指定子 agent 的内存历史快照
 *     {{{tool}}}                       工具目录(编译期生成)
 *     {{{setting}}}                    当前 agent 的 ResolvedSettings
 *     {{{storage "key"}}}              读 KV 存储 key(缺省回退 setDefault)
 *     {{{storage "key" "default"}}}    都缺失时使用 default
 *     {{{fileContent "path"}}}         读取文件内容
 *        $xxx      → 相对项目根
 *        #xxx      → 相对 PAC 根
 *        /xxx      → 文件系统绝对路径
 *        xxx       → 相对当前 agent 源文件所在目录
 *
 * **必须使用 subexpression 语法的场景**:
 *     helper 作为另一个 helper 的参数,需要写成 `( helperName ... )`:
 *       {{#if ( input )}} ... {{/if}}
 *       {{#each ( history )}} ... {{/each}}
 *       {{#each ( history "sub/foo" )}} ... {{/each}}
 *       {{lookup ( setting ) "maxSteps"}}
 *     无括号的 `{{#if input}}` 走 context 路径查找（预计算值同时也放入了
 *     context 作为兜底，因此简单 if 场景仍然工作）；带参 helper 必须使用括号。
 *
 * **fileContent 的异步语义**:模板引擎是同步的，`{{fileContent}}` 在渲染时
 * 先返回占位符，渲染完成后由 `template.ts` 统一 await 异步读取并替换。任何
 * 读取/路径错误都以 `[fileContent 错误: ...]` 形式取代占位符，不会打断渲染，
 * 也不会打断主进程。
 *
 * **路径机制**:入口由 entry 分段路径显式定位;所有相对路径文件统一通过
 * prj.getPath([...base, ...relPaths]) 解析;prj.getPath 只返回路径,不检查存在性。
 *
 * prj 不在编译期缓存:编译期通过函数参数沿调用链传递;运行期一律使用 ctx.prj
 * (如技能工具的 Tool 在 materializeTools 时用 ctx.prj 完成构建)。
 *
 * **根 agent 的输入/输出**:根 agent 不接受结构化 inputs/outputs——其输入是用户原始录入
 * (文本/文档/语音…),输出直接响应用户。编译期若根文件声明了 inputs/outputs,告警并忽略。
 *
 * **常用开关(settings.ts 统一处理,全部给默认值):**
 *   streaming          默认 true,根 agent 流式输出,ctx.notify("stream", chunk)
 *   reasoning          默认 "provider-default";可选 none/minimal/low/medium/high/xhigh/max
 *   persist            默认 true;false 时运行期不写 messages 表(仅 trace 汇报)
 *   history            默认 null（根 agent 全部；子 agent 等效 0）;0 禁用;N>0 最多最近 N 条
 *   maxSteps           默认 30
 *   timeout            默认 provider 默认;可写数字(总超时毫秒)或对象
 *                      { totalMs?, stepMs?, firstChunkMs?, chunkMs? }
 *   temperature        可选;非负数
 *   maxOutputTokens    可选;正整数
 *   toolCallConcurrency 可选;正整数
 *   strict             可选;布尔值,启用 strict tool calling
 *   useTemplate        默认 false；**编译期真相源**，不可被 ctx.settings 动态覆盖，
 *                        如需切换请直接修改源文件并重新编译：
 *                        - true :正文与 userTemplate 均走 Handlebars 渲染；
 *                        - false:系统提示词与作者显式声明的 userTemplate 原样返回；
 *                                但 userTemplate 若来自兜底 `{{input}}`
 *                                (userTemplateSource="default")，运行期直接通过
 *                                loadInputVar 注入输入值，完全绕开模板子系统。
 *
 * **历史管理(事务化)**:每个 PAC 文件以 compiled.id(相对源文件路径)识别。
 * HistoryStore 的实际存取由宿主通过 registerHistoryStore() 注入,复合键为
 * `${ctx.sessId}:${compiled.id}`。
 *
 * **Trace 体系**:全链路汇报进度——root agent 节点为树根,工具/子 agent/推理分别为树节点。
 * Trace 节点 id 编码规范见 traceid.ts。消息与 trace 通过 messageId 关联持久化到 PrjDB。
 *
 * **流式消息**:根 agent 流式生成时,每个 delta 通过 ctx.notify("stream", chunk) 实时汇报,
 * 并定期落库到 messages 表 content 列;thinking 部分通过 message.thinking.delta 独立汇报。
 *
 * 调用流程:
 *   1. 读取 N 条历史(调用前,不含本轮)
 *   2. 读取时若末尾是孤立 user(进程崩溃或旧数据遗留),自动追加 SYSTEM_FAILURE_MARKER
 *      占位 assistant 并持久化
 *   3. 在内存里组装 [历史..., 本轮 user] 作为 messages 传给 agent
 *   4. 同步创建 root agent trace 节点 (status=running)
 *   5. 开始调用——流式汇报:
 *      - 每条 tool 调用创建 tool trace 节点(或 agent 子调用的 agent 节点)
 *      - thinking 内容创建 reasoning trace 节点,detail 增量追加
 *      - 文本 delta 通过 stream 通道汇报,同时定期落库 message content
 *   6. 调用成功 → 更新 agent 节点 status=success,完成 message 落库；
 *      → 写入一对 (user, assistant 结果) 到 history store
 *      调用失败 → 更新 agent 节点 status=error；
 *      → 写入一对 (user, SYSTEM_FAILURE_MARKER) 到 history store 并抛出原始错误
 *      中断场景 → 不写历史,静默返回空字符串
 *
 * 工具型子 agent(被父 agent 反复调用的无状态工具)应在 front matter 中显式声明
 * `history: 0`,避免结构化 JSON user 消息无限累积在自己的历史里。
 *
 * **中断与超时**:ctx.signal 透传给 agent.generate/stream,provider 请求可被即时中断;
 * settings.timeout 透传为 SDK 的 timeout 参数。
 *
 * **模型选择:**
 *   运行期每一层(含子 tools)读取 prjdb.get("model") 决定使用哪个模型。
 *   字符串 → modelPattern;对象 → getSmartModel 的 options 透传。
 *   模型 id (providerId/modelId) 在 trace 节点 description 与 message.meta 中汇报。
 *
 * **文件缺失:** entry 不存在时不报错,构造一个"直通 agent"
 * (无系统提示词、无工具,userTemplate = {{input}}),等价于把用户原始录入直送 LLM。
 *
 * 编译期一次性构建整棵树(纯函数,与 ctx 无关);
 * 运行期按 ctx 物化 ToolSet,并为每个步骤分配 stepPath(如 "1.2.1"),
 * 通过 ctx.debug 上报进入/完成及输入/输出,通过 ctx.notify("usage", ...) 上报 token 用量。
 *
 * **CapaRunInput 作用域**:
 *   run(ctx, input) 会在 input 非空时把 ctx 包装成一个作用域视图，
 *   使得本次运行内部读取 ctx.cmd / ctx.files 时得到 view，而非外层原值。
 *   input 为空时直接走原 ctx，与旧版完全一致。
 *   典型用途：agent 通过 run_cap 调用子能力时，用 input 指定本轮用户消息，
 *   而不污染外层会话的 ctx。
 *
 *   input.isRoot 显式提供时，在本轮 run 中切换 root / sub-agent 语义
 *   （run_cap 固定传 false，避免污染会话历史）；未提供时保持构造期默认。
 */
export class PACFunctor implements ICapaFunctor {
    private status: CompileStatus = "idle";
    private agent: PacAgent | null = null;
    private compileError: string | null = null;
    private inflight: Promise<void> | null = null;
    private isRootAgent: boolean;

    constructor(
        readonly type: string,
        /** 入口文件相对项目根的分段路径；必须显式传入，不提供默认入口。 */
        private entry: string[],
        /**
         * 是否以根 agent 身份运行。默认 true（与当前行为一致）。
         *
         * 运行期动态创建并被外部 agent 调用时，应设为 false。此时其内部根 agent
         * 的 isRoot 恒为 false：正文与生命周期事件走 trace，不发送
         * message.start / message.delta / message.end，不写 message 表，
         * 也不会创建空的 assistant 占位消息。
         *
         * 也可在 run 时通过 CapaRunInput.isRoot 临时覆盖（见 run 内部实现）。
         */
        isRootAgent = true,
    ) {
        this.isRootAgent = isRootAgent;
    }

    /**
     * 设置是否以根 agent 身份运行。
     *
     * 可在 run 之前调用，也可在编译后调用；若 agent 已编译完成，会同步到内部
     * PacAgent。默认值为 true，保持现有行为不变。
     */
    setRoot(isRoot: boolean): void {
        this.isRootAgent = isRoot;
        this.agent?.setRunAsRoot(isRoot);
    }

    /** 便捷方法：标记为子 agent（等价于 setRoot(false)） */
    setAsSubAgent(): void {
        this.setRoot(false);
    }

    get id() {
        return `localAgent:${this.type}`;
    }

    getReqModels(): string[] {
        return this.agent?.getRequireModels() ?? [];
    }

    /**
     * 编译入口。entry 为定位入口文件的分段路径。
     * - ready:    幂等返回
     * - compiling: 返回同一 Promise
     * - failed:   清空状态后重试
     * - idle:     开始编译
     */
    compile(prj: IProjectContext): Promise<void> {
        switch (this.status) {
            case "ready":
                return Promise.resolve();
            case "compiling":
                return this.inflight ?? Promise.resolve();
            case "failed":
                // 失败后允许重试：清空状态再编译
                this.status = "idle";
                this.agent = null;
                this.compileError = null;
                break;
            case "idle":
                break;
        }

        this.inflight = this.doCompile(prj, this.entry);
        return this.inflight;
    }

    get hasAgent() {
        return this.status === "ready" && this.agent !== null;
    }

    private async doCompile(prj: IProjectContext, entry: string[]): Promise<void> {
        this.status = "compiling";
        this.compileError = null;

        let nextAgent: PacAgent | null = null;
        let nextError: string | null = null;

        try {
            const compiled = await compilePacAgent(this.type, entry, undefined, prj);
            nextAgent = new PacAgent(compiled, this.isRootAgent);

            Logger.debug(
                `[PAC] 编译完成 ${compiled.name} [id=${compiled.id}]` +
                ` (passthrough=${compiled.passthrough}, 工具 ${compiled.toolRefs.length},` +
                ` 子agent ${countSub(compiled)})`,
            );
        } catch (e) {
            nextError = getErrorMessage(e);
            Logger.error(`[PAC] 编译失败(${this.type}): ${nextError}`, e);
        } finally {
            this.inflight = null;
            this.agent = nextAgent;
            this.compileError = nextError;
            this.status = nextAgent ? "ready" : "failed";
        }
    }

    async run(ctx: IRunnerContext, input?: CapaRunInput): Promise<string> {
        if (ctx.isAborted) return "";

        // input.isRoot 显式提供时切换 root / sub-agent 语义；未提供时保持构造期默认。
        // 放在 compile 之前，保证首次编译就以正确的 isRoot 构造 PacAgent。
        if (input?.isRoot !== undefined) {
            this.setRoot(input.isRoot);
        }

        if (this.status !== "ready") await this.compile(ctx.prj);

        if (this.status !== "ready" || !this.agent) {
            ctx.error(`[PAC] agent 未就绪(${this.type}): ${this.compileError ?? "未知原因"}`);
            return "";
        }

        // 编译可能发生在设置标志之前（如先 compile 再 run 且 run 中通过 input.isRoot 覆盖），
        // 这里再同步一次。
        this.agent.setRunAsRoot(this.isRootAgent);

        // input 为空时直接返回原 ctx；有 input 时得到作用域视图。
        const scopedCtx = scopeRunnerContext(ctx, input);

        try {
            // allowBodyFallback 通过 RunOptions 透传到 executeAgent，
            // 与 isRoot 解耦：run_cap 可以 isRoot=false + allowBodyFallback=true，
            // 从而在不写会话历史的前提下让 user_message 进入 {{input}}。
            const runOptions =
                input?.allowBodyFallback !== undefined
                    ? { allowBodyFallback: input.allowBodyFallback }
                    : undefined;

            const result = await this.agent.run(scopedCtx, runOptions);
            ctx.debug(`[PAC] 运行结果(${this.type}):`, result);
            return result;
        } catch (e) {
            if (!this.isRootAgent) throw e;

            const msg = `[PAC] 运行失败(${this.type}): ${getErrorMessage(e)}`;
            ctx.prj.notify("toast", {
                type: "error",
                msg: msg,
            });
            ctx.error(msg);
            return "";
        }
    }
}

function countSub(c: CompiledPacAgent): number {
    let n = 0;
    for (const r of c.toolRefs) if (r.agent) n += 1 + countSub(r.agent);
    return n;
}

/* ────────────────────────────────────────────────────────── */

export { buildAgentTool, PacAgent, type PacRunState } from "./agent/index.js";
export { buildAgentId, compilePacAgent, createCompileCache, resolveProjectPath } from "./compiler/index.js";
export {
    FILE_CONTENT_HELPER,
    HISTORY_VAR, INPUT_VAR,
    loadInputVar, loadStorageValue,
    readFileContent, resolveContentPath,
    SETTING_VAR, STORAGE_HELPER, TOOL_DOC_VAR
} from "./context/index.js";
export { loadExternalTools } from "./loader.js";
export { connectLocalMcp, probeMcpMetadata, type LocalMcpClient } from "./mcp.js";
export { buildToolDoc, jsonSchemaToZod } from "./schema.js";
export {
    REASONING_LEVELS,
    resolveEffectiveSettings,
    resolveModelOptions,
    resolveOwnDefaults,
    resolveSettings
} from "./settings.js";
export { buildUserPrompt, renderPrompts, renderSystemPrompt } from "./template.js";
export {
    agentTraceId, nextSeq, reasoningTraceId, stepTraceId, toolTraceId
} from "./traceid.js";
export type {
    CompileCache, CompiledPacAgent, IPacAgent, JsonValue, LocalMcpConfig, LocalToolSpec,
    ModelSelectOptions, PacFrontMatter, PacTimeoutConfig, PacToolConfig, ReasoningLevel,
    ResolvedSettings, ToolOrigin, ToolRef, UserTemplateSource
} from "./type.js";

