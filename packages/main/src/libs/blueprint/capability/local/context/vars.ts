// packages/main/src/libs/blueprint/capability/local/context/vars.ts

/**
 * PAC 模板 helper 命名空间。
 *
 * 内置能力统一以 Handlebars helper 形式提供，helper 名称即函数名：
 *   - 无参 helper：`{{input}}`、`{{history}}`、`{{tool}}`、`{{setting}}`、`{{packcode}}`；
 *   - 带参 helper：`{{history "root"}}`、`{{storage "key" "default"}}`、
 *     `{{fileContent "path"}}`、`{{skillContent "skill-id" ["path"]}}`、
 *     `{{packcode "path"}}`；
 *   - 所有 helper 通过闭包捕获 ctx / state / compiled，按 run / 按 agent 隔离。
 *
 * 本系统为全新系统，无历史模板需要兼容——因此统一使用裸名称，不保留
 * `_BI_*` / `_T` 旧前缀别名。
 *
 * ── 内置 helper 清单 ─────────────────────────────────────────────────────
 *   {{{input}}}                      用户当前录入(结构化 inputs 或 ctx.cmd.body)
 *   {{{history}}}                    当前 agent 历史 ModelMessage[]
 *                                    (根 agent 受 settings.history 约束;
 *                                     子 agent 受 resolveSubAgentHistoryLimit 约束)
 *   {{{history "root"}}}             根会话完整历史(排除本轮 user / assistant)
 *   {{{history "sub/foo"}}}          指定子 agent 的内存历史快照
 *   {{{tool}}}                       工具目录(编译期生成)
 *   {{{setting}}}                    当前 agent 的 ResolvedSettings
 *   {{{storage "key"}}}              读 KV 存储 key(缺省回退 setDefault)
 *   {{{storage "key" "default"}}}    都缺失时使用 fallback
 *   {{{fileContent "path"}}}         读取文件内容
 *                                     $xxx → 项目根；#xxx → PAC 根；
 *                                     /xxx → 文件系统绝对路径；
 *                                     xxx  → 相对当前 agent 源文件目录
 *   {{{skillContent "skill-id"}}}    直接装载指定 Skill 的完整内容
 *                                    (名称 + 描述 + 正文)到提示词
 *   {{{skillContent "skill-id" "path"}}}
 *                                    装载 Skill 目录下扩展文件的内容
 *   {{{packcode}}}                   打包默认 PAC 目录(meta/pac)到提示词
 *   {{{packcode "path"}}}            打包项目根下指定相对路径目录到提示词
 *
 * ── 调用注意事项(重要)──────────────────────────────────────────────────
 * 1) helper 作为另一个 helper 的参数时，**必须**使用 subexpression 括号:
 *        {{#if ( input )}} ... {{/if}}
 *        {{#each ( history )}} ... {{/each}}
 *        {{#each ( history "sub/foo" )}} ... {{/each}}
 *    无括号的 `{{#if input}}` 走 context 路径查找，不会显式调用 helper
 *    （虽然 PAC helper 无参时也把预计算值放入了 context，行为一致，但显式
 *    subexpression 的意图更清晰，且带参 helper 必须使用括号）。
 *
 * 2) `{{input.foo}}` 这类路径访问不会调用 helper，需改写为:
 *        {{lookup ( input ) "foo"}}
 *        {{#with ( input )}}{{foo}}{{/with}}
 *
 * 3) 模板转义:编译期统一 `noEscape: true`，单/双/三重大括号等价;
 *    官方推荐用三重大括号 `{{{ }}}` 显式表达"原始输出"语义。
 *
 * ── 与内置 helper 无关的纯数据变量(仍走 context)──────────────────────
 *   project / command / inputs / outputs / <front matter 非保留字段>
 */
export const INPUT_VAR = "input";
export const HISTORY_VAR = "history";
export const TOOL_DOC_VAR = "tool";
export const SETTING_VAR = "setting";

/** KV 存储读取 helper:`{{storage "key" ["default"]}}` */
export const STORAGE_HELPER = "storage";
/** 文件内容读取 helper:`{{fileContent "path"}}` */
export const FILE_CONTENT_HELPER = "fileContent";
/** Skill 内容读取 helper:`{{skillContent "skill-id" ["path"]}}` */
export const SKILL_CONTENT_HELPER = "skillContent";
/** 代码/文件打包 helper:`{{packcode ["path"]}}` */
export const PACKCODE_HELPER = "packcode";

// /**
//  * PAC 内置 helper 名集合(不包含 Handlebars 内置 helper)。
//  *
//  * 说明：本项目已不再依赖编译期变量扫描；`isPacHelper` / `isHandlebarsBuiltin`
//  * 仅作为对外查询接口保留（供宿主或插件按需判断某个名字是否为内置 helper）。
//  */
// const PAC_HELPERS: ReadonlySet<string> = new Set([
//     INPUT_VAR, HISTORY_VAR, TOOL_DOC_VAR, SETTING_VAR,
//     STORAGE_HELPER, FILE_CONTENT_HELPER, SKILL_CONTENT_HELPER, PACKCODE_HELPER,
// ]);

// /**
//  * Handlebars 自身注册的 helper。
//  */
// const HANDLEBARS_BUILTINS: ReadonlySet<string> = new Set([
//     "if", "unless", "each", "with", "lookup", "log",
//     "helperMissing", "blockHelperMissing",
// ]);

// /** 是否为 PAC 内置 helper */
// export function isPacHelper(name: string): boolean {
//     return PAC_HELPERS.has(name);
// }

// /** 是否为 Handlebars 内置 helper */
// export function isHandlebarsBuiltin(name: string): boolean {
//     return HANDLEBARS_BUILTINS.has(name);
// }