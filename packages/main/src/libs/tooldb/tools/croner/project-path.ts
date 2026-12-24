// packages/main/src/libs/tooldb/tools/croner/project-path.ts
//
// 解析 croner 工具的目标项目路径。
//
// 约定：
// - `project` 省略 / 空字符串：使用当前运行项目（ctx.prj.path）；
// - `project` 非空：视为项目根目录绝对路径，经 projectManager 解析拿到
//   规范化后的 project.path，与 croner 中 `agentDir` 的分类口径一致。

import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { projectManager } from "$libs/project/manager.js";

export async function resolveCronerProjectPath(
    project?: string,
): Promise<string> {
    const input = project?.trim();
    if (input) {
        const prj = await projectManager.ensureProjectByPath(input);
        return prj.path;
    }
    return getRunnerContext().prj.path;
}