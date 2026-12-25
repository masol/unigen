// packages/main/src/libs/blueprint/capability/local/file-fields.ts
//
// 文件字段（x-file）语义：由 JSON Schema vendor extension 承载。
//
// 为什么需要它：
//   子 agent 常常需要"读取一个或多个文件"作为输入。若让 LLM 直接把文件
//   内容塞进 JSON 字符串（base64 / 长文本），既浪费 token，又可能超出
//   上下文窗口；若让 LLM 走一次 read_file 工具调用，多一轮 round-trip 也
//   增加延迟。
//
//   x-file 方案：作者在 JSON Schema 的某个 string / string[] 字段上打
//   `x-file: true` 标记，告诉编译期/运行期"这个字段的值是项目内的文件
//   路径（相对项目根）"。
//   运行期：
//     1. 编译期识别：`parseFileFields` 扫顶层 properties，把 x-file 字段
//        记录到 CompiledPacAgent.fileFields；
//     2. 运行期执行：`extractFileInputs` 在 inputs 校验通过后，把 x-file
//        字段值从 inputs 中摘除（避免 `{{input}}` 里出现路径字符串），
//        同时返回路径列表；
//     3. attachments.ts 复用 `buildAttachmentUserPartsFromPaths` 把这些路径
//        转成 user message 的多模态 content——模型"直接看到"文件内容，
//        行为等价于用户上传。
//
// **string 兼容（"UI 只允许 file 的情况"）**：
//   某些图形界面只允许用户选**一个**文件（`<input type="file">` 无
//   `multiple`，或只有一个文本输入框），无法直接产出 `string[]`；用户
//   可能把多个路径用换行符拼进同一条字符串。为兼容这种场景，**无论字段
//   声明为单文件还是文件数组**，只要 `extractFileInputs` 收到的值是
//   string，就按行拆分（`/\r?\n/`）→ trim → 滤空行，作为路径数组加入。
//   单行 string 拆分后仍是单路径，行为与既有逻辑完全等价。
//
// 只限制在顶层字段：
//   为简化实现与避免过度设计，v1 只处理顶层 `properties` 中的字段
//   （path.length === 1）。嵌套对象里的 x-file 暂不生效（若未来需要，
//   可递归 scan 并扩展 `path` 段数组；v1 保持最小可用）。若检测到嵌套
//   x-file，会 warning 一次（提示"未生效"），避免静默失效。
//
// 字段类型约束：
//   - `type: "string"`（单个文件路径）；
//   - `type: "array"` + `items.type: "string"`（多文件路径）。
//   其它类型（object / number / array-of-object …）忽略并 Logger.warn。
//
// 未知 / 非 x-file 的处理：
//   未标 `x-file: true` 的字段行为不受影响。即便 schema 顶层没有
//   `properties`（或整个 schema 非 object），parseFileFields 也返回 `[]`，
//   不抛错、不告警。
//
// 与 zod 的关系：
//   `jsonSchemaToZod`（`z.fromJSONSchema`）会容忍未知 vendor extension，
//   `x-file: true` 会被忽略、字段仍按 `type: string` / `array<string>`
//   校验；这样 zod 校验阶段**仍能校验 LLM 传的是字符串**（而不是任意
//   类型），同时运行期再从 inputs 中摘除字段 —— 两个阶段各自职责清晰。
//
//   **已知副作用（保留容忍）**：`array: true` 字段收到 string 时 zod
//   会先报"类型不符"的 warn（信息性日志，不影响功能——`inputs` 保留原值
//   后由 extractFileInputs 的 string 预处理兜住）。若想彻底消除这条
//   warn，需要在 zod 校验前把 array 字段的 string 预转为数组（见
//   execution.ts），本次刻意不改：改动扩散面更大、且需重建 ZodObject
//   的 shape（有丢失 metadata / refinements 的风险）。
//
// run_agent 边界（重要）：
//   run_agent 的 user_message 是**纯文本**，经 `scopeRunnerContext` 落到
//   `ctx.cmd.body`（`PacAgent.inputsFromCtx` 遇 body 非空返回 `{}`），
//   不走结构化 inputs。因此 run_agent 派生的子 agent 若声明了 x-file
//   字段，普通纯文本 user_message **不会触发 x-file**（`extractFileInputs
//   ({}, fileFields)` 找不到 key → 无路径）。用法边界：
//     - run_agent.files：走 `ctx.files` 路径（与用户上传一致），**推荐**；
//     - x-file 字段：走 buildAgentTool / runSubAgent 派生路径（父 agent
//       tool call 传结构化 `{ image: "path.png" }`），**推荐**；
//     - 若转换非常明确要在 run_agent 走 x-file（不推荐）：user_message
//       以 `/cmd` 开头 + `--image path.png`，`--image` 进 `ctx.cmd.args`；
//       `inputsFromCtx` 在"args 非空 + body 空"时把 args 当 inputs 透传，
//       语义上仍可行但路径来源与普通 args 混淆。

import Logger from "electron-log/main.js";
import { isPlainObject } from "radashi";

/**
 * 单个文件字段的描述。
 *
 * `path` 目前恒为 1 段（`[字段名]`）；未来支持嵌套时可能变长，但运行期
 * 提取器会按 path 逐段下钻。v1 只做长度 1 的直接下钻。
 */
export interface FileFieldSpec {
    path: string[];
    /** 是否数组字段（多个文件路径）。 */
    array: boolean;
}

interface SchemaLike {
    type?: unknown;
    properties?: unknown;
    items?: unknown;
}

/**
 * 遍历 schema 时忽略的深度上限：防御畸形 / 循环引用。JSON Schema 正常
 * 引用深度远小于此值。
 */
const MAX_WALK_DEPTH = 20;

/**
 * 一次遍历，提示嵌套 x-file（不生效）。
 *
 * 目的是让用户/模型知道"你写的 x-file 在 v1 不会生效"，避免静默失效。
 * 只警告一次（去重）；不中断解析。
 *
 * **深度判定（修复过的 bug）**：
 *   - `depth === 0`：当前节点是顶层 schema（一般没有 x-file 字段）；
 *   - `depth === 1`：当前节点是顶层 `properties.<key>`（或 `items` /
 *     `anyOf[i]` 位置）。**顶层 `properties.<key>` 是受支持的 x-file**
 *     （由 `parseFileFields` 主循环扫描），**不视为"嵌套"**，不应 warning；
 *   - `depth >= 2`：明确经过了至少一层 properties/items/anyOf 的嵌套，
 *     **不受支持**，触发 warning。
 *
 *   早前版本误用 `depth > 0`，会把顶层 x-file 也推入 nestedPaths ——
 *   虽然 `parseFileFields` 仍正常收集（功能未损），但日志会误导为
 *   "嵌套层级暂不支持"。改为 `depth >= 2`。
 *
 *   对 `items` / `anyOf[i]` 在无 properties 包装、直接处于 `depth === 1`
 *   的形态（如 `{ type: "array", items: { x-file: true } }`），由于 trail
 *   元素 `"items"` 与一个叫 "items" 的 property 撞名、无法区分，v1 **接受
 *   漏报**（不 warning、也不处理）。该形态极罕见；若未来需精确甄别，
 *   可给 trail 元素带上来源类型（property / items / anyOf）。
 *
 * 支持遍历：`properties`、`items`（array 项）、`anyOf` / `oneOf`（联合，
 * 常见于可选字段形式）。不含 `allOf`/`not`/`if-then` 等（v1 复杂度不建议
 * 覆盖；这些场景不会 X 出现 x-file 语义）。
 */
function warnNestedFileFields(schema: unknown, source?: string): void {
    const nestedPaths: string[] = [];

    const walk = (node: unknown, depth: number, trail: string[]): void => {
        if (depth > MAX_WALK_DEPTH) return;
        if (!isPlainObject(node)) return;

        const obj = node as Record<string, unknown>;
        // depth >= 2 才是真正嵌套；depth === 1 是顶层 property / items /
        // anyOf[i]（顶层 property 受支持，items/anyOf 形态接受漏报）。
        if (obj["x-file"] === true && depth >= 2) {
            nestedPaths.push(trail.join("."));
        }

        const props = obj.properties;
        if (isPlainObject(props)) {
            for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
                walk(v, depth + 1, [...trail, k]);
            }
        }

        const items = obj.items;
        if (isPlainObject(items)) {
            walk(items, depth + 1, [...trail, "items"]);
        }

        for (const key of ["anyOf", "oneOf"] as const) {
            const arr = obj[key];
            if (Array.isArray(arr)) {
                arr.forEach((sub, i) =>
                    walk(sub, depth + 1, [...trail, `${key}[${i}]`]),
                );
            }
        }
    };

    walk(schema, 0, []);

    if (nestedPaths.length > 0) {
        Logger.warn(
            `[PAC][file-fields] 嵌套层级的 x-file 暂不支持（v1 只识别顶层 properties）：` +
            `${nestedPaths.join(", ")}${source ? `（${source}）` : ""}`,
        );
    }
}

/**
 * 从 JSON Schema 中识别 `x-file: true` 字段。
 *
 * 只扫顶层 `properties`；返回的顺序与 properties 中的 key 顺序一致
 * （`Object.entries` 遍历 deterministic）。
 *
 * 遇到不支持的形态（例如 x-file 标在 object / number 上，或 array 的
 * items 不是 string）时，记 `Logger.warn` 并跳过，延续"可运行优先"原则。
 * warning 里会带上 `source`（供调用方传入 schema 来源路径），让用户能回溯
 * 到 PAC 文件的 front matter。
 *
 * @param jsonSchema front matter 原始 JSON Schema（**不是**转换后的 zod）
 * @param source 可选，仅用于日志（如 `agent.md front matter.inputs`）
 */
export function parseFileFields(
    jsonSchema: unknown,
    source?: string,
): FileFieldSpec[] {
    const raw = isPlainObject(jsonSchema) ? (jsonSchema as SchemaLike) : undefined;
    if (!raw) return [];

    const props = raw.properties;
    if (!isPlainObject(props)) {
        // schema 无 properties 但仍可能标了 x-file 在其它位置（如顶层
        // type=array 时有 items）——v1 不做，但可以照常 warning 提示。
        warnNestedFileFields(jsonSchema, source);
        return [];
    }

    const out: FileFieldSpec[] = [];
    const where = source ? `（${source}）` : "";

    for (const [key, val] of Object.entries(props as Record<string, unknown>)) {
        if (!isPlainObject(val)) continue;
        const field = val as SchemaLike & Record<string, unknown>;

        if (field["x-file"] !== true) continue;

        if (field.type === "string") {
            out.push({ path: [key], array: false });
            continue;
        }

        if (field.type === "array") {
            const items = isPlainObject(field.items)
                ? (field.items as SchemaLike)
                : undefined;
            if (items?.type === "string") {
                out.push({ path: [key], array: true });
                continue;
            }
            Logger.warn(
                `[PAC][file-fields] x-file 标在数组字段但 items.type 不是 string` +
                `，已忽略: ${key}${where}`,
            );
            continue;
        }

        Logger.warn(
            `[PAC][file-fields] x-file 只能标在 string 或 string[] 字段` +
            `，已忽略: ${key} (type=${String(field.type)})${where}`,
        );
    }

    // 顺便提示嵌套 x-file（v1 不生效）。即便 properties 存在，也可能有
    // 嵌套 x-file 的地方（properties 内部 object item 等）。
    warnNestedFileFields(jsonSchema, source);

    return out;
}

/**
 * 从 inputs 中提取文件路径并移除对应字段。
 *
 * **执行时机（关键）**：
 *   - zod 校验（`executeAgent` 入口）看的是**原始** inputs；zod 保留
 *     `x-file` 字段（如 `z.string()`），所以 LLM 传的路径字符串会先
 *     通过类型校验；
 *   - 本函数在校验**之后**调用 —— 此时已经拿到可信的（或至少通过类型
 *     检查的）inputs，从中摘除文件路径，避免污染 `{{input}}` 与 trace；
 *   - 若 zod 校验失败（`success=false`）导致本函数以 rawInputs 跑，仍
 *     然能提取（保证附件不丢失）。extractFileInputs 本身不依赖 zod 的
 *     结果，是纯函数。
 *
 * **string 预处理（核心逻辑）**：
 *   收到**字符串**值（与 `array` 标志无关）时，先做：
 *
 *       split(/\r?\n/) → trim 每一项 → 过滤空行 → 逐项作为路径加入
 *
 *   这是为兼容"图形界面只允许 file（一次一个）"的场景：UI 无法直接
 *   产出 `string[]`，传入的是单个字符串（可能用换行符表达多路径）。
 *   单行 string 经拆分后仍是单路径，与既有语义**完全等价**；`array: false`
 *   字段收到多行时记一条 warn 但不拒绝（宽容处理为多文件）。
 *
 * **返回值**：
 *   - `inputs`：移除 fileFields 之后的新对象（不 mutate 原对象）；
 *   - `paths`：提取到的全部路径（字符串数组），顺序：先按 spec 顺序、
 *     再按字段内数组顺序 / 行内顺序。
 *
 * 若某个 spec 对应的字段在 inputs 中不存在，或类型不符（既不是 string 也
 * 不是预期数组），记 warn 并跳过，不阻断整个流程（同时**仍从 result 中
 * 删除该 key**，保证 `{{input}}` 干净）。
 *
 * 只支持 `path.length === 1`（顶层）；v1 不处理嵌套。
 */
export function extractFileInputs(
    inputs: Record<string, unknown>,
    specs: readonly FileFieldSpec[],
): { inputs: Record<string, unknown>; paths: string[] } {
    // 先浅克隆一层，避免修改调用方持有引用。
    // v1 只处理顶层 key，浅克隆足够（不需要深克隆）。
    const result: Record<string, unknown> = { ...inputs };
    const paths: string[] = [];

    for (const spec of specs) {
        if (spec.path.length !== 1) {
            // 理论上 parseFileFields 只生成 path.length===1，但作为防御保留。
            Logger.debug(
                `[PAC][file-fields] 跳过嵌套路径 spec: ${spec.path.join(".")}`,
            );
            continue;
        }

        const key = spec.path[0];
        if (!(key in result)) continue;

        const raw = result[key];
        // 无论值有效与否，均从 inputs 中删除（让 `{{input}}` 干净）。
        delete result[key];

        // ── 统一 string 预处理（核心改进）─────────────────────────────
        //
        // 需求："如果传入了 x-file，并且是一个 string，需要预处理 —— 按行
        //       拆分、trim、移除空行，剩下的作为文件数组加入。以应对图形
        //       界面下只允许 file 的情况。"
        //
        // 处理流程：
        //   - split:  /(\r?\n)/ 兼容 Windows / Unix / 混合换行；
        //   - trim:   去掉每行首尾空白（UI 输入框常见前导/尾随空格）；
        //   - filter: 过滤空行（连续换行 / 尾随换行 / 全空白行）；
        //   - push:   逐条作为路径加入。
        //
        // 无论是单文件字段（array=false）还是文件数组字段（array=true），
        // 只要收到 string 都走这条统一路径 —— 前者保持"单行仍是单路径"
        // 语义不变；后者把"UI 只允许框形式"的 string 兜成数组。
        if (typeof raw === "string") {
            const lines = raw
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter((s) => s.length > 0);

            if (lines.length === 0) {
                Logger.warn(
                    `[PAC][file-fields] 字段 "${key}" 收到空字符串（或全为空白行），已忽略`,
                );
                continue;
            }

            if (!spec.array && lines.length > 1) {
                // 单文件字段却收到多行 —— 属于"用户以多行表达多文件"的
                // 兼容场景，按需求统一处理为多路径，同时记 warn 让语义
                // 透明（schema 说单个、实际多个）。
                Logger.warn(
                    `[PAC][file-fields] 字段 "${key}" 声明为单个文件路径，` +
                    `但传入 ${lines.length} 行字符串；已按需求预处理为多文件（每行一条）`,
                );
            }

            for (const p of lines) paths.push(p);
            continue;
        }

        // ── 数组字段的非 string 分支（保留既有逻辑）───────────────────
        if (spec.array) {
            if (!Array.isArray(raw)) {
                Logger.warn(
                    `[PAC][file-fields] 字段 "${key}" 声明为文件数组，` +
                    `但实际值既不是数组也不是字符串，已忽略`,
                );
                continue;
            }
            for (const item of raw) {
                if (typeof item === "string" && item.trim().length > 0) {
                    paths.push(item.trim());
                } else {
                    Logger.warn(
                        `[PAC][file-fields] 字段 "${key}" 的数组包含非字符串项或空字符串，已忽略该项`,
                    );
                }
            }
            continue;
        }

        // ── 单文件字段收到非 string（string 已在上面分支消费）───────────
        Logger.warn(
            `[PAC][file-fields] 字段 "${key}" 声明为单个文件路径，` +
            `但实际值不是字符串，已忽略`,
        );
    }

    return { inputs: result, paths };
}