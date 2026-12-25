// file: index.ts
import type { TraceContext } from "$libs/blueprint/trace-context.js";
import { IProjectContext } from "$libs/project/type.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import { scopeRunnerContext } from "../run-env.js";
import type { CapaRunInput, ICapaFunctor } from "../type.js";
import { RunTraceCollector } from "./agent/collector.js";
import { explainModelError } from "./agent/errors.js";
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
 *     {{{fullHistory}}}                带 trace(思考/工具)信息的会话全量历史转录
 *     {{{fullHistory "root"}}}         目前与 {{{fullHistory}}} 等价
 *     {{{tool}}}                       工具目录(编译期生成)
 *     {{{setting}}}                    当前 agent 的 ResolvedSettings
 *     {{{storage "key"}}}              读 KV 存储 key(缺省回退 setDefault)
 *     {{{storage "key" "default"}}}    都缺失时使用 default
 *     {{{fileContent "path"}}}         读取文件内容
 *        $xxx      → 项目根
 *        #xxx      → PAC 根
 *        /xxx      → 文件系统绝对路径
 *        xxx       → 相对当前 agent 源文件所在目录
 *
 * **必须使用 subexpression 语法的场景**:
 *     helper 作为另一个 helper 的参数,需要写成 `( helperName ... )`:
 *       {{#if ( input )}} ... {{/if}}
 *       {{#each ( history )}} ... {{/each}}
 *
 * **fileContent 的异步语义**:模板引擎是同步的，`{{fileContent}}` 在渲染时
 * 先返回占位符，渲染完成后由 `template.ts` 统一 await 异步读取并替换。
 *
 * **fullHistory 的语义**:从 PrjDB 读全量历史（withTraces），把 assistant
 * 消息的 content 换成 transcript 格式（参考 renderer/.../transcript.ts）。仅
 * 有持久化的会话才有数据；未启用 persist 时返回空数组。token 消耗大，慎用。
 *
 * **路径机制**:入口由 entry 分段路径显式定位;所有相对路径文件统一通过
 * prj.getPath([...base, ...relPaths]) 解析;prj.getPath 只返回路径,不检查存在性。
 *
 * **根 agent 的输入/输出**:根 agent 不接受结构化 inputs/outputs——其输入是用户原始录入
 * (文本/文档/语音…),输出直接响应用户。编译期若根文件声明了 inputs/outputs,告警并忽略。
 *
 * **常用开关(settings.ts 统一处理,全部给默认值):**
 *   streaming          默认 true
 *   reasoning          默认 "provider-default"
 *   persist            默认 true
 *   history            默认 null（根 agent 全部；子 agent 等效 0）
 *   maxSteps           默认 30
 *   timeout            默认 provider 默认
 *   temperature        可选
 *   maxOutputTokens    可选
 *   toolCallConcurrency 可选
 *   strict             可选
 *   useTemplate        默认 false；**编译期真相源**
 *
 * **历史管理(事务化)**:每个 PAC 文件以 compiled.id(相对源文件路径)识别。
 *
 * **Trace 体系**:全链路汇报进度。Trace 节点 id 编码规范见 traceid.ts。
 *
 * **流式消息**:根 agent 流式生成时,每个 delta 通过 ctx.notify("stream", chunk) 实时汇报。
 *
 * 调用流程:
 *   1. 读取 N 条历史(调用前,不含本轮)
 *   2. 组装 [历史..., 本轮 user] 作为 messages
 *   3. 同步创建 root agent trace 节点
 *   4. 流式汇报 tool / agent / reasoning / text
 *   5. 成功/失败/中断分别汇报 trace.end 完成 message 落库
 *
 * 工具型子 agent(被父 agent 反复调用的无状态工具)应在 front matter 中显式声明
 * `history: 0`,避免结构化 JSON user 消息无限累积在自己的历史里。
 *
 * **模型选择:**
 *   运行期每一层(含子 tools)读取 prjdb.get("model") 决定使用哪个模型。
 *
 * **文件缺失:** entry 不存在时不报错,构造一个"直通 agent"。
 *
 * **CapaRunInput 作用域**:
 *   run(ctx, input) 会在 input 非空时把 ctx 包装成一个作用域视图，
 *   使得本次运行内部读取 ctx.cmd / ctx.files 时得到 view，而非外层原值。
 *   input 为空时直接走原 ctx，与旧版完全一致。
 *
 *   input.isRoot 显式提供时，在本轮 run 中切换 root / sub-agent 语义
 *   （run_cap 固定传 false，避免污染会话历史）；未提供时保持构造期默认。
 *
 *   input.traceCtx 显式提供时（典型由 run_cap 从 toolCallId 查表的 trace 上下文），
 *   子能力 agent 节点会挂到对应 tool 节点下，形成 "tool → agent" 的层级；
 *   若未提供，则独立 run 且屏蔽 trace.* IPC，避免客户端噪音。
 *
 *   input.returnFullInfo 显式提供且为 true 时，通过改写 ctx.report 拦截本次 run
 *   产生的全部 trace 事件，组装为 transcript 格式的纯文本返回；不依赖持久化，
 *   persist=false 时也能在内存级收集。详见 agent/collector.ts。
 *
 *   input.files 显式提供时，会经 scopeRunnerContext 覆盖到作用域内 ctx.files；
 *   本类是 root 与 run_agent 的统一入口，会**无条件**把 `allowAttachment` 传为
 *   true，让 executeAgent 消费 scopedCtx.files —— 这样 run_agent 的附件也会被
 *   转成 user message 的多模态 content。对应地，buildAgentTool 走
 *   runSubAgent → runWithInputs 路径，不传 allowAttachment，由 executeAgent 的
 *   `?? isRoot` 兜底（子 agent 不注入父的附件）。
 *
 * **x-file 文件字段**（子 agent 的 schema 内）：
 *   front matter.inputs 的顶层 properties 中，若标 `x-file: true`，编译期会由
 *   `parseFileFields` 收集到 `compiled.fileFields`；运行期 executeAgent 会把
 *   这些字段从 inputs 中**摘除**（`extractFileInputs`），让 `{{input}}` 保持
 *   干净，同时把路径交给 `buildAttachmentUserPartsFromPaths` 转成 user message
 *   多模态 content —— 模型直接"看到"文件内容，而不是看到路径字符串。
 */
export class PACFunctor implements ICapaFunctor {
    private status: CompileStatus = "idle";
    private agent: PacAgent | null = null;
    private compileError: string | null = null;
    private inflight: Promise<void> | null = null;
    private isRootAgent: boolean;

    constructor(
        readonly type: string,
        /**
         * 入口文件分段路径。默认相对项目根；调用 compile(prj, pacRoot) 传入 pacRoot 时，
         * 相对 pacRoot。必须显式传入，不提供默认入口。
         */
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
     *
     * pacRoot 可选：
     * - 未提供：entry 相对项目根，沿用原有 prj.getPath 行为；
     * - 提供：entry / userTemplatePath / 子 agent 等 PAC 定义文件统一以 pacRoot 为根解析，
     *   支持全局命令、项目外 PAC 目录、Windows 跨磁盘等场景。
     *
     * pacRoot 只影响编译期定位 PAC 定义文件。
     *
     * 状态机：
     * - ready:     幂等返回
     * - compiling: 返回同一 Promise
     * - failed:    清空状态后重试
     * - idle:      开始编译
     */
    compile(prj: IProjectContext, pacRoot?: string): Promise<void> {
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

        this.inflight = this.doCompile(prj, this.entry, pacRoot);
        return this.inflight;
    }

    get hasAgent() {
        return this.status === "ready" && this.agent !== null;
    }

    private async doCompile(
        prj: IProjectContext,
        entry: string[],
        pacRoot?: string,
    ): Promise<void> {
        this.status = "compiling";
        this.compileError = null;

        let nextAgent: PacAgent | null = null;
        let nextError: string | null = null;

        try {
            const compiled = await compilePacAgent(
                this.type,
                entry,
                undefined,
                prj,
                pacRoot,
            );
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

        // 全信息收集：默认不启用，零侵入；仅在 returnFullInfo=true 时启动。
        // sink 通过 RunOptions.traceSink 传入 PacAgent.run，由 PacAgent 内部
        // 决定是"包装原 report 并转发+同步 sink"还是"屏蔽 trace.* IPC + 同步 sink"，
        // 二者都不会干扰既有 trace 转发路径。
        const collector = input?.returnFullInfo ? new RunTraceCollector() : undefined;

        try {
            // traceCtx 通过 CapaRunInput 的交叉扩展字段进入（见 run_cap.execute）：
            // - 不改 CapaRunInput 定义，保持"非侵入式"；
            // - 未提供时走原逻辑，向后兼容。
            const traceCtx = (input as { traceCtx?: TraceContext } | undefined)?.traceCtx;

            const result = await this.agent.run(scopedCtx, {
                allowBodyFallback: input?.allowBodyFallback,
                // **allowAttachment: true** 固定为真：
                //
                // PACFunctor.run 同时是 root agent 与 run_agent 子能力（isRoot=false）
                // 的统一入口。二者的 scopedCtx.files 都是有语义的附件：
                //   - root：`ctx.files`（用户上传）；
                //   - run_agent：`CapaRunInput.files` 经 scopeRunnerContext 覆盖到
                //     scopedCtx.files。
                // 只看 isRoot 会让 run_agent 漏处理附件（这是历史 bug）。而
                // buildAgentTool 子 agent 走 runSubAgent → runWithInputs 路径，
                // 不传 allowAttachment，走 executeAgent 的 `?? isRoot` 兜底（false）
                // 已经做到"父附件不重复注入到使用结构化 inputs 的子 agent"。
                allowAttachment: true,
                traceCtx,
                traceSink: collector?.onEvent,
            });

            ctx.debug(`[PAC] 运行结果(${this.type}):`, result);

            if (collector) {
                return collector.buildTranscript(scopedCtx, result);
            }
            return result;
        } catch (e) {
            if (!this.isRootAgent) throw e;

            Logger.debug(e);

            const msg = explainModelError(e, { from: this.type });
            ctx.prj.notify("toast", {
                type: "error",
                msg,
                from: this.type,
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
    loadInputVar, loadSkillContent, loadStorageValue,
    readFileContent, resolveContentPath,
    SETTING_VAR, SKILL_CONTENT_HELPER, STORAGE_HELPER, TOOL_DOC_VAR
} from "./context/index.js";
export {
    extractFileInputs, parseFileFields,
    type FileFieldSpec
} from "./file-fields.js";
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

