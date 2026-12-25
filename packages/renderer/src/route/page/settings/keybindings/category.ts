const CATEGORY_LABELS: Record<string, string> = {
    Navigation: "导航",
    Appearance: "外观",
    Project: "项目",
    Developer: "开发者",
    Chat: "对话",
};

export const ALL_CATEGORY = "全部";
export const UNCATEGORIZED_LABEL = "未分类";

export function getCategoryLabel(category?: string): string {
    if (!category) return UNCATEGORIZED_LABEL;
    return CATEGORY_LABELS[category] ?? category;
}

export function sortCategoryLabels(labels: string[]): string[] {
    return [...labels].sort((a, b) => a.localeCompare(b, "zh-CN"));
}