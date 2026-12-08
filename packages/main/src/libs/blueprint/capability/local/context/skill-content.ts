// packages/main/src/libs/blueprint/capability/local/context/skill-content.ts
//
// `{{skillContent "skill-id" ["path"]}}` helper 的实现。
//
// 与 `load_skill` 工具的区别：
//   - load_skill 是运行期工具调用，需要额外一轮 LLM round-trip；
//   - skillContent 是模板渲染期的静态注入，Skill 正文直接出现在提示词里，
//     一次 LLM 调用即可看到全部内容。
//
// 语义：
//   1) 传入 id（带或不带 `skill:` 前缀均可）→ 返回 Skill 正文；
//   2) 传入 id + path → 返回 Skill 目录下指定扩展文件的内容（同样是 Markdown）。
//
// 失败处理：
//   - 当前 helper 层（见 template.ts）会 catch 本函数抛出的异常并渲染为
//     `[skillContent 错误: ...]`，不中断模板渲染；
//   - 因此本文件不需要内联 Logger.warn，除跨候选回退外不吞异常。
//
// 前缀回退：
//   - 与 context-tools.ts 的 resolveSkillRef 行为保持一致的候选回退，
//     允许作者写 `{{skillContent "foo"}}` 而不是每次都写 `skill:foo`。
//
// 定位/占位符：
//   - 本函数是"异步 I/O 底层"；占位符填充由 helper 层（template.ts 的
//     skillContentHelper）负责，与 `{{fileContent}}` 共用同一套机制。
//     因此这里只需按正常 async 函数实现，不需要在函数内部处理占位符。
//
// 正文注入说明：
//   - 注入 Skill 正文时，会在正文前附加一段面向模型的说明：当前内容是静态
//     拷贝、给出规范 skill id、明确无需再次 load_skill 加载主体；正文引用的
//     reference / extension 文件仍应使用同一 id + relative path 动态加载。
//   - 仅当技能目录下确实存在 `reference/` 或 `references/` 内的 Markdown
//     文件时才附加说明，并用真实的 reference 相对路径作为示例；否则保持
//     原始输出（仅标题 + 描述 + 正文），不引入任何多余提示。
//   - 该说明只用于“注入正文”场景；显式注入扩展文件时保持原行为。

import { getRunnerContext } from "$libs/project/controllers/runner.js";
import { loadSkillById } from "$libs/tooldb/tools/meta-tools/rag/index.js";
import Logger from "electron-log/main.js";
import fs from "node:fs";
import path from "node:path";
import { getErrorMessage } from "radashi";

/** 与 context-tools.ts 保持一致的 id 候选回退：带 / 不带 `skill:` 前缀。 */
function skillIdCandidates(id: string): string[] {
    const trimmed = id.trim();
    if (!trimmed) return [];

    const candidates = [trimmed];
    if (trimmed.startsWith("skill:")) {
        const bare = trimmed.slice("skill:".length);
        if (bare) candidates.push(bare);
    } else {
        candidates.push(`skill:${trimmed}`);
    }
    return [...new Set(candidates)];
}

// ---------------------------------------------------------------------------
// 技能目录解析
//
// 与 `$libs/tooldb/tools/meta-tools/rag/skill.ts` 中的
// `resolveExistingPath` / `resolveSkillBaseDir` 保持相同语义：
// 数据库里存的 path 可能是绝对路径，也可能是项目相对路径；可能是技能
// 目录本身，也可能是 SKILL.md 文件。这里统一解析为“技能所在目录”。
//
// 不直接 import skill.ts 的私有函数，避免为了复用而改动 skill.ts 的
// 导出面；两处逻辑都很小，且语义一致，复制是当前最小改动方案。
// ---------------------------------------------------------------------------

function resolveExistingPath(raw: string): string {
    if (path.isAbsolute(raw)) return raw;
    try {
        const ctx = getRunnerContext();
        return ctx.prj.getPath(raw);
    } catch {
        return path.resolve(raw);
    }
}

function resolveSkillDir(skillPath: string): string | null {
    const trimmed = skillPath.trim();
    if (!trimmed) return null;

    const abs = resolveExistingPath(trimmed);
    let stat: fs.Stats;
    try {
        stat = fs.statSync(abs);
    } catch {
        return null;
    }

    return stat.isDirectory() ? abs : path.dirname(abs);
}

// ---------------------------------------------------------------------------
// reference 探测
//
// 约定参考目录名为 `reference` 或 `references`，仅扫描一层文件（不递归），
// 且只把 Markdown 文件作为示例——`load_skill` 的 path 分支返回的是 Markdown
// 内容，用非 Markdown 文件做示例容易误导模型去加载二进制或不可解析的文件。
// ---------------------------------------------------------------------------

const REFERENCE_DIR_NAMES = ["reference", "references"] as const;
const REFERENCE_FILE_EXTENSIONS = [".md", ".markdown"] as const;

function isReferenceTextFile(fileName: string): boolean {
    const lower = fileName.toLowerCase();
    return REFERENCE_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * 返回技能目录下 reference 文件的相对路径（相对技能目录），按名称排序。
 * 找不到时返回空数组；读取失败按“不存在”处理，避免影响模板渲染。
 */
function findReferenceExamples(skillDir: string): string[] {
    const examples: string[] = [];

    for (const dirName of REFERENCE_DIR_NAMES) {
        const dirPath = path.join(skillDir, dirName);

        let entries: fs.Dirent[];
        try {
            if (!fs.statSync(dirPath).isDirectory()) continue;
            entries = fs.readdirSync(dirPath, { withFileTypes: true });
        } catch {
            continue;
        }

        const files = entries
            .filter((entry) => entry.isFile())
            .map((entry) => entry.name)
            .filter(isReferenceTextFile)
            .sort();

        for (const fileName of files) {
            examples.push(`${dirName}/${fileName}`);
        }
    }

    return examples;
}

/**
 * 构造正文注入说明。
 *
 * 目的：模板层只静态注入 Skill 正文，不会把 skill id 暴露给模型；
 * 但正文引用的 reference 文件仍需要模型在运行期用 `load_skill(id, path)`
 * 动态加载。因此在正文前显式给出规范 id 与真实 reference 路径示例，
 * 并明确“正文已注入，无需重复加载主体”。
 *
 * 说明使用英文，与 `load_skill` 工具描述语言保持一致，便于模型在工具
 * 调用语境下直接关联。
 */
function buildSkillContentNotice(
    skillName: string,
    skillId: string,
    referenceExample: string,
): string {
    const exampleArgs = JSON.stringify({
        id: skillId,
        path: referenceExample,
    });

    return [
        "> **Skill content is already injected below.**",
        `> This section is a static copy of the skill body for ${JSON.stringify(skillName)} (skill id: \`${skillId}\`).`,
        "> Do **not** call `load_skill` only to load this skill body again; the body is already included below.",
        `> If the body refers to extension or reference files, load them with \`load_skill\` using this same id and a path relative to the skill directory, for example: \`load_skill(${exampleArgs})\`.`,
        "> The `path` must be relative to the skill directory; do not use an absolute path.",
        "",
        "---",
    ].join("\n");
}

/**
 * 加载 Skill 内容。
 *
 * @param skillId      Skill id（带或不带 `skill:` 前缀）
 * @param relativePath 可选：Skill 目录下的扩展文件相对路径；省略时返回 Skill 正文
 * @returns 格式化后的 Markdown 字符串；均找不到时抛出异常
 */
export async function loadSkillContent(
    skillId: string,
    relativePath?: string,
): Promise<string> {
    const candidates = skillIdCandidates(skillId);
    if (candidates.length === 0) {
        Logger.warn(`[PAC] skillContent: 空 id 参数,无法解析 ("${skillId}")`);
        throw new Error("skillContent 的 id 参数为空");
    }

    Logger.debug(
        `[PAC] skillContent: id="${skillId}", ` +
        `path="${relativePath ?? "<none>"}", ` +
        `candidates=${JSON.stringify(candidates)}`,
    );

    let lastError: string | undefined;
    for (const candidate of candidates) {
        try {
            const result = await loadSkillById(candidate, relativePath);

            Logger.debug(
                `[PAC] skillContent candidate="${candidate}" ` +
                `found=${result.found}` +
                `${result.error ? `, error="${result.error}"` : ""}`,
            );

            if (result.found) {
                // 显式注入扩展文件：保持原行为，只返回文件内容。
                if (relativePath) {
                    return result.text ?? "";
                }

                // 优先使用 loadSkillById 返回的规范 id（本地数据库 id 或
                // webskill 安装后的本地 id），而不是模板作者传入的候选 id，
                // 避免把不可靠的原始字符串交给模型去调用 load_skill。
                const resolvedSkillId =
                    (result.id ?? "").trim() || candidate;
                const resolvedSkillName =
                    (result.name ?? "").trim() || candidate;

                const body = [
                    `# ${resolvedSkillName}`,
                    "",
                    result.description ?? "",
                    "",
                    result.text ?? "",
                ].join("\n");

                // 只有确实存在 reference Markdown 文件时才附加说明；
                // 否则保持原始输出，不引入任何多余提示。
                const skillDir = resolveSkillDir(result.path ?? "");
                const referenceExamples = skillDir
                    ? findReferenceExamples(skillDir)
                    : [];

                if (referenceExamples.length === 0) {
                    return body;
                }

                return [
                    buildSkillContentNotice(
                        resolvedSkillName,
                        resolvedSkillId,
                        referenceExamples[0],
                    ),
                    "",
                    body,
                ].join("\n");
            }

            if (result.error) lastError = result.error;
        } catch (e) {
            lastError = getErrorMessage(e);
            // 单个 candidate 抛错时继续尝试下一个 candidate；
            // 所有候选都失败时由外层统一转成错误字符串。
            Logger.warn(
                `[PAC] skillContent candidate="${candidate}" 抛错: ${lastError}`,
                e,
            );
        }
    }

    Logger.warn(
        `[PAC] skillContent: 全部候选失败 id="${skillId}", ` +
        `lastError="${lastError ?? "<none>"}"`,
    );
    throw new Error(lastError ?? `本地技能不存在: ${skillId}`);
}