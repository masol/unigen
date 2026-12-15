class SettingsPanelStore {
  searchQuery = $state("");

  /**
   * 设置侧栏分组展开状态（按 `SettingsGroup.id` 索引）。
   *
   * 设计要点：
   *  · 存于模块级单例而非组件局部 —— 设置页在不同路由间切换时会重新挂载，
   *    组件局部的 `$state` 会丢失；用户希望「上次我把 AI 能力收起了」这件事
   *    能跨页面记住，直到进程重启。这与本需求「进程内跨页面记住用户选择」一致。
   *  · 未显式列出的分组按「展开」兜底（`?? true`），未来新增分组时无需同步
   *    修改本文件也能获得合理默认值。
   *  · 「AI 能力」（id = "api"）默认收起：低频入口，折叠后侧栏首屏更清爽。
   */
  openGroups = $state<Record<string, boolean>>({
    general: true,
    runtime: true,
    api: false,
  });

  clearSearch() {
    this.searchQuery = "";
  }

  /**
   * 某个分组当前是否展开。
   * 未在 `openGroups` 中登记过的分组一律视为展开。
   */
  isGroupOpen(id: string): boolean {
    return this.openGroups[id] ?? true;
  }

  /**
   * 记录用户对某个分组的展开/收起选择。
   * 直接写 proxy 属性即可触发 Svelte 5 的响应式（`$state` 是深响应代理）。
   */
  setGroupOpen(id: string, open: boolean): void {
    this.openGroups[id] = open;
  }
}

const KEY = Symbol.for("unigen.renderer.settingsPanelStore");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const settingsPanelStore: SettingsPanelStore = ((globalThis as any)[KEY] ??=
  new SettingsPanelStore());