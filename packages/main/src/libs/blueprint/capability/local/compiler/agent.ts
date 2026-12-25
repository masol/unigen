import type { IProjectContext } from "$libs/project/type.js";
import { throwPrecondition } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { basename } from "node:path";
import { z } from "zod";
import { INPUT_VAR } from "../context/index.js";
import { parseFileFields, type FileFieldSpec } from "../file-fields.js";
import { buildToolDoc, jsonSchemaToZod, renderOutputSemantics } from "../schema.js";
import { resolveOwnDefaults, resolveSettings } from "../settings.js";
import type {
    CompileCache,
    CompiledPacAgent,
    JsonValue,
} from "../type.js";
import { extractFrontMatter } from "./frontmatter.js";
import {
    buildAgentId,
    getAbsPath,
    sameSegments,
} from "./paths.js";
import { loadToolRefs } from "./tools.js";
import { resolveUserTemplate } from "./user-template.js";

export async function compileFile(
    cc: CompileCache,
    sourceSegments: string[],
    prj: IProjectContext,
): Promise<CompiledPacAgent> {
    const key = sourceSegments.join("/");

    const hit = cc.compiled.get(key);
    if (hit) return hit;

    if (cc.compiling.has(key)) {
        throwPrecondition(`[PAC] 检测到循环引用: ${key}`);
    }
    cc.compiling.add(key);

    try {
        const compiled = await compileOne(cc, sourceSegments, prj);
        cc.compiled.set(key, compiled);
        return compiled;
    } finally {
        cc.compiling.delete(key);
    }
}

async function compileOne(
    cc: CompileCache,
    sourceSegments: string[],
    prj: IProjectContext,
): Promise<CompiledPacAgent> {
    // Stage 1: 定位并读取源文件、抽取 front matter。
    const sourcePath = getAbsPath(prj, sourceSegments, cc.pacRoot);
    const { fm, body } = await extractFrontMatter(sourcePath);

    const isRoot = !!cc.rootEntry && sameSegments(sourceSegments, cc.rootEntry);

    // Stage 2: 正文处理。
    // 当前直接使用原文；未来如需 LLM 介入（例如检查正文是否可转化为纯代码），
    // 应通过显式注入的模型/上下文实现，不在此处隐式调用。
    let systemTemplate = body;
    if (systemTemplate.length === 0) {
        Logger.warn(`[PAC] 正文为空，将以空系统提示词编译: ${sourcePath}`);
        // if (isRoot) {
        //     prj.notify("toast", {
        //         type: "warning",
        //         msg: "Agent 正文为空，将以无系统提示词方式运行",
        //     });
        // }
    }

    const name = fm.name ?? basename(sourcePath, ".md");
    const relSrc = sourceSegments.slice(cc.rootBase.length).join("/");
    const description =
        fm.description ?? `PAC agent "${name}" (${relSrc})`;
    const base = sourceSegments.slice(0, -1);
    const id = buildAgentId(cc.rootBase, sourceSegments);

    Logger.debug(`[PAC] 编译 ${name} [id=${id}, root=${isRoot}] ← ${relSrc}`);

    // 根 agent 不应该声明 inputs/outputs——它的输入是用户的原始录入(文本/文档/语音…),
    // 输出是直接回复给用户的内容,无需结构化契约。
    if (isRoot) {
        if (fm.inputs && Object.keys(fm.inputs).length > 0) {
            Logger.warn(
                `[PAC] 根 agent 不应声明 inputs,已忽略 (${relSrc})。` +
                `根 agent 的输入是用户原始录入,通过 {{${INPUT_VAR}}} 展开。`,
            );
        }
        if (fm.outputs && Object.keys(fm.outputs).length > 0) {
            Logger.warn(
                `[PAC] 根 agent 不应声明 outputs,已忽略 (${relSrc})。` +
                `根 agent 直接响应用户,无结构化输出契约。`,
            );
        }
    }

    // Stage 3: 构建输入/输出契约。
    const inputSchema = isRoot
        ? z.object({})
        : jsonSchemaToZod(fm.inputs, "inputs", sourcePath);
    const outputSchema = isRoot
        ? null
        : (fm.outputs ? jsonSchemaToZod(fm.outputs, "outputs", sourcePath, true) : null);

    // x-file 文件字段（v1 只扫顶层 properties）：从**原始** fm.inputs 读，
    // 不走 zod 转换路径 —— `z.fromJSONSchema` 会忽略 vendor extension，
    // 往返转换无法恢复 `x-file` 语义。根 agent 不参与（其输入不是结构化
    // inputs，见上方"根 agent 不应声明 inputs"注释）。
    const fileFields: readonly FileFieldSpec[] = isRoot
        ? []
        : parseFileFields(fm.inputs, `${relSrc} front matter.inputs`);

    // Stage 4: 工具引用。
    const taken = new Set<string>();
    const compileSubAgent = (segments: string[]) => compileFile(cc, segments, prj);
    const toolRefs = await loadToolRefs(
        fm.tools ?? [],
        cc.rootBase,
        prj,
        base,
        sourcePath,
        taken,
        compileSubAgent,
        cc.pacRoot,
    );

    // Stage 5: 工具目录。
    const toolDoc = await buildToolDoc(toolRefs);

    // Stage 6: 用户模板与默认值。
    const {
        template: userTemplate,
        extraDefaults: utExtraDefaults,
        source: userTemplateSource,
    } = await resolveUserTemplate(
        fm,
        cc.rootBase,
        prj,
        base,
        sourcePath,
        cc.pacRoot,
    );

    const mainDefaults = resolveOwnDefaults(fm);
    for (const k of Object.keys(utExtraDefaults)) {
        if (k in mainDefaults) {
            Logger.warn(
                `[PAC] ${relSrc}: ` +
                `用户模板 setDefault.${k} 被主 agent setDefault.${k} 覆盖`,
            );
        }
    }
    const ownDefaults: Readonly<Record<string, JsonValue>> = Object.freeze({
        ...utExtraDefaults,
        ...mainDefaults,
    });

    // Stage 7: 输出要点补全。
    //
    // 编译期不再扫描模板变量：所有内置能力（input / history / tool / setting /
    // storage / fileContent）均已切换为 Handlebars helper，由 Handlebars 在
    // 渲染期按需被动调用，无需 AST 预扫描即可工作。
    //
    // 工具目录不再自动追加：只有模板显式引用 {{tool}} 时，运行期
    // buildRenderBundle 才会把 toolDoc 放入渲染上下文；工具定义本身由 AI SDK
    // 在调用时提供给模型。
    if (outputSchema) {
        const semantics = await renderOutputSemantics(outputSchema);
        if (semantics) {
            systemTemplate =
                `${systemTemplate}\n\n## 最终回复要点\n\n` +
                `你的最终回复应清楚覆盖以下要点,供上游读者直接理解:\n\n${semantics}\n`;
        }
    }

    return {
        id,
        name,
        description,
        passthrough: false,
        config: fm,
        systemTemplate,
        userTemplate,
        userTemplateSource,
        inputSchema,
        outputSchema,
        fileFields,
        toolRefs,
        toolDoc,
        ownDefaults,
        settings: resolveSettings(fm),
        base,
        rootBase: cc.rootBase,
        sourcePath,
    };
}