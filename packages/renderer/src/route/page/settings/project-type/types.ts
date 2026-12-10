import type { clientProjectType } from "@app/main/types";

/**
 * 客户端只使用 `clientProjectType`——它在基础 ProjectType 上追加了
 * `path` 与 `system`：`system: true` 为内置（随应用提供），`false` 为用户安装。
 * 主进程的聚合入口 `@app/main/types` 已 re-export。
 */
export type { clientProjectType };

/** 团队模板列表的来源筛选（与技能页 SkillScope 语义一致）。 */
export type ScopeFilter = "all" | "builtin" | "user";

/** 在线团队模板：在本地字段基础上带安装态与统计信息。 */
export type RemoteProjectType = clientProjectType & {
    installed: boolean;
    downloads?: number;
    updatedAt?: string;
};