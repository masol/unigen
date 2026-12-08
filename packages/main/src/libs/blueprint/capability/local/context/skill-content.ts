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

import { loadSkillById } from "$libs/tooldb/tools/meta-tools/rag/index.js";
import Logger from "electron-log/main.js";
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
                if (relativePath) {
                    return result.text ?? "";
                }
                return [
                    `# ${result.name ?? candidate}`,
                    "",
                    result.description ?? "",
                    "",
                    result.text ?? "",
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