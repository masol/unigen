import Logger from "electron-log/main.js";
import { z } from "zod";
import { INPUT_VAR } from "../context/index.js";
import { resolveSettings } from "../settings.js";
import type { CompiledPacAgent } from "../type.js";

/**
 * 构造直通 agent:无系统提示词、无工具,userTemplate 为 {{input}}。
 * 等价于把用户原始录入直送 LLM。
 *
 * `userTemplateSource: "default"` 告诉运行期:当 `useTemplate` 关闭时(本 agent 的
 * `resolveSettings({})` 默认就是关闭),应当直接通过 `loadInputVar` 抽取用户输入,
 * 而不是把字面量 `{{input}}` 送进 LLM。
 */
export function buildPassthroughAgent(prjType: string, base: string[]): CompiledPacAgent {
    const name = prjType || "passthrough";

    Logger.warn(`[PAC] 未找到入口文件,构造直通 agent "${name}"`);

    return {
        id: `__passthrough__/${prjType || "default"}`,
        name,
        description: `PAC agent "${name}" (直通模式,未找到入口文件)`,
        passthrough: true,
        config: {},
        systemTemplate: "",
        userTemplate: `{{${INPUT_VAR}}}`,
        userTemplateSource: "default",
        inputSchema: z.object({}),
        outputSchema: null,
        // 直通 agent 无结构化 inputs（无 front matter）× 无 x-file 字段
        fileFields: [],
        toolRefs: [],
        toolDoc: "_当前 agent 未声明任何工具。_",
        ownDefaults: Object.freeze({}),
        settings: resolveSettings({}),
        base,
        rootBase: base,
        sourcePath: `<passthrough:${prjType}>`,
    };
}