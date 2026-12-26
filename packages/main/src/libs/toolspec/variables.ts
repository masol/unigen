// packages/main/src/libs/toolspec/variables.ts
//
// argv 模板展开（`${input.xxx}` / `${exe}` / `${if:...}`）。
//
// 【支持的占位符】
//   - `${exe}`            ：主可执行文件绝对路径
//   - `${exe:<name>}`     ：具名可执行文件绝对路径
//   - `${code}`           ：inline 代码
//   - `${script}`         ：临时脚本路径
//   - `${script:scheme-load}`：Script-Fu `(load "path")` 表达式（用于 GIMP）
//   - `${args}`           ：input.args 展开（0..n 元素）
//   - `${env.NAME}`       ：input.env.NAME（缺失 → 省略该参数）
//   - `${input.NAME}`     ：input.NAME 的字符串表示（缺失 → 省略参数）
//   - `${input.NAME:dir}` ：dirname(input.NAME)
//   - `${input.NAME:name}`：basename(input.NAME)
//   - `${if:NAME}` … `${endif}`：条件块
//
// 【为什么条件块是「token 级」而不是「段级」】
//   如果 `${if}` 起止需要落在一整个 argv 项里（如 `--checksum ${input.checksum}`），
//   段级会更自然。但 `${if}` 也需要能包住**多个 argv**（如
//   `["${if:code}", "--code", "${code}", "${endif}"]`）。两种诉求都合理的
//   情况下，token 级展开 + 「`${if:...}` 与 `${endif}` 各自作为单独 token」
//   已能覆盖两者：
//     ${if:NAME}  ...  ${endif}
//   展开时若条件不成立，将**整块**丢弃（多个 token 一并丢弃）；条件成立时
//   保留块内所有 token（含其中的变量展开）。
//
// 【为什么不用模板引擎（handlebars 之类）】
//   - 依赖膨胀（一个模板引擎 ≈ 500KB+）；
//   - 语义污染：模板引擎默认支持循环、helper、partial，超出本场景所需；
//   - 本实现 token 化后**不可注入**：所有 ${} 替换都是"整段替换"，不是
//     字符串拼接，避免"输入含 ${exe} 结果被当变量"这类问题。
//
// 【安全】所有展开都基于 argv 数组的**元素级**替换，不会把字符串再拆分
// 成多个 argv（避免 shell 注入）。

import { basename, dirname } from "node:path";

export interface ExpandVars {
    /** 主可执行文件绝对路径。 */
    exe: string;
    /** 具名可执行文件（由 spec.executables 提供）。 */
    exeByName: Readonly<Record<string, string>>;
    /** inline 代码（inline-flag 模式）；无则 undefined。 */
    code?: string;
    /** 临时脚本路径（stdin-temp / script-file 模式）；无则 undefined。 */
    script?: string;
    /** input.args。 */
    args: readonly string[];
    /** input.env。 */
    env?: Record<string, string>;
    /** 完整 input 对象（供 `${input.NAME}` 展开）。 */
    input: Record<string, unknown>;
}

/**
 * 展开 argv 模板。
 *
 * 支持的变量见文件头注释；未识别的 `${...}` 语法**原样保留**（不报错），
 * 因为模板字符串里可能包含用户希望原样传递的东西（如 ffmpeg 的
 * `-vf "scale='min(320,iw)':-2"`）。
 */
export function expandArgvTemplate(
    template: readonly string[],
    vars: ExpandVars,
): string[] {
    // ① 条件块预处理：把 `${if:...}` / `${endif}` 之间的 token 组织成
    //    "条件段"。条件嵌套不支持（spec 也没必要嵌套）；遇到嵌套时抛出
    //    明确错误，避免静默行为差异。
    const segments = preprocessConditionals(template);

    // ② 逐段展开。
    const out: string[] = [];
    for (const segment of segments) {
        if (segment.kind === "conditional") {
            const truthy = isTruthy(segment.key, vars);
            if (!truthy) continue;
            for (const token of segment.tokens) {
                expandToken(token, vars, out);
            }
        } else {
            expandToken(segment.token, vars, out);
        }
    }
    return out;
}

interface PlainSegment { kind: "plain"; token: string; }
interface ConditionalSegment {
    kind: "conditional";
    key: string;
    tokens: string[];
}
type Segment = PlainSegment | ConditionalSegment;

function preprocessConditionals(template: readonly string[]): Segment[] {
    const out: Segment[] = [];
    let i = 0;
    while (i < template.length) {
        const token = template[i]!;
        if (token === "${endif}") {
            throw new Error(
                "[toolspec] 模板出现未配对的 `${endif}`（缺少 `${if:...}`）。",
            );
        }
        const ifMatch = token.match(/^\$\{if:([A-Za-z_][A-Za-z0-9_]*)\}$/);
        if (!ifMatch) {
            out.push({ kind: "plain", token });
            i += 1;
            continue;
        }
        const key = ifMatch[1]!;
        const inside: string[] = [];
        i += 1;
        let matched = false;
        while (i < template.length) {
            const t = template[i]!;
            if (t === "${endif}") {
                matched = true;
                i += 1;
                break;
            }
            if (/^\$\{if:[A-Za-z_][A-Za-z0-9_]*\}$/.test(t)) {
                throw new Error(
                    "[toolspec] 不支持条件块嵌套（${if:...} 内不允许再出现 ${if:...}）。",
                );
            }
            inside.push(t);
            i += 1;
        }
        if (!matched) {
            throw new Error(
                `[toolspec] 条件块 \${if:${key}} 缺少对应的 \${endif}。`,
            );
        }
        out.push({ kind: "conditional", key, tokens: inside });
    }
    return out;
}

/**
 * Scheme 字符串字面量转义（用于 GIMP Script-Fu 的 `(load "path")`）。
 */
function escapeSchemeString(text: string): string {
    return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * 展开单个 token。
 *
 * 支持的"整段替换"（整个 token 等于占位符）：
 *   - `${args}`   → 展开 0..n 元素；
 *   - 其它固定占位符 → 替换为单值。
 *
 * **部分嵌入**（如 `--out=${input.save_path}`）不支持；spec 作者应使用
 * 两元素形式（`"--out", "${input.save_path}"`）。这与"不做 shell 拼接"的
 * 安全语义一致。
 */
function expandToken(token: string, vars: ExpandVars, out: string[]): void {
    // 数组展开：必须是整段 token。
    if (token === "${args}") {
        out.push(...vars.args);
        return;
    }

    // 具名可执行文件。
    const exeNamed = token.match(/^\$\{exe:([A-Za-z_][A-Za-z0-9_]*)\}$/);
    if (exeNamed) {
        const name = exeNamed[1]!;
        const path = vars.exeByName[name];
        if (path === undefined) {
            throw new Error(
                `[toolspec] 模板引用了未声明的可执行文件 "${name}"（应在 install.executables 中声明）。`,
            );
        }
        out.push(path);
        return;
    }

    if (token === "${exe}") {
        out.push(vars.exe);
        return;
    }
    if (token === "${code}" && vars.code !== undefined) {
        out.push(vars.code);
        return;
    }
    if (token === "${script}" && vars.script !== undefined) {
        out.push(vars.script);
        return;
    }
    if (token === "${script:scheme-load}") {
        if (vars.script === undefined) {
            throw new Error(
                "[toolspec] 模板引用了 ${script:scheme-load}，但没有提供脚本路径（script-file 模式未生成 / 解析脚本）。",
            );
        }
        out.push(`(load "${escapeSchemeString(vars.script)}")`);
        return;
    }

    // env.NAME
    const envMatch = token.match(/^\$\{env\.([A-Za-z_][A-Za-z0-9_]*)\}$/);
    if (envMatch) {
        const name = envMatch[1]!;
        const value = vars.env?.[name];
        if (value !== undefined) out.push(value);
        // 未提供：省略参数（与 input.NAME 同语义）。
        return;
    }

    // input.NAME / input.NAME:dir / input.NAME:name
    const inputMatch = token.match(
        /^\$\{input\.([A-Za-z_][A-Za-z0-9_]*)(?::(dir|name))?\}$/,
    );
    if (inputMatch) {
        const [, name, op] = inputMatch;
        const raw = vars.input[name!];
        if (raw === undefined || raw === null) return;
        const str = String(raw);
        if (!str) return;
        try {
            if (op === "dir") out.push(dirname(str));
            else if (op === "name") out.push(basename(str));
            else out.push(str);
        } catch {
            // 极端情况下路径解析失败（如 null 字符）：省略。
        }
        return;
    }

    // 未识别的占位符：原样保留（可能是用户希望传给命令的字面量）。
    out.push(token);
}

/**
 * 条件值判定：`${input.NAME}` / `${env.NAME}` 二者取一。
 *
 * 支持 `${if:args}` 之类别名：
 *   - `args` → `input.args`；
 *   - `code` → `vars.code`；
 *   - `script` → `vars.script`；
 *   - 其它  → `input.<name>`，没有则 `env.<name>`。
 */
function isTruthy(key: string, vars: ExpandVars): boolean {
    if (key === "args") return vars.args.length > 0;
    if (key === "code") return Boolean(vars.code && vars.code.length > 0);
    if (key === "script") return Boolean(vars.script);
    if (key in vars.input) {
        return isTruthyValue(vars.input[key]);
    }
    if (vars.env && key in vars.env) {
        return isTruthyValue(vars.env[key]);
    }
    return false;
}

function isTruthyValue(v: unknown): boolean {
    if (v === null || v === undefined) return false;
    if (v === false) return false;
    if (v === 0) return false;
    if (v === "") return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "object") return Object.keys(v).length > 0;
    return true;
}