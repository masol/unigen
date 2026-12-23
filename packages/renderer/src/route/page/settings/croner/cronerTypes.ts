// packages/renderer/src/route/page/settings/croner/cronerTypes.ts
//
// 定时任务编辑对话框的类型（组件与调用方共用）。
//
// 拆成独立模块的原因（参照 kbTypes.ts）：
//   - `CronerEditDialog.svelte` 与 `croner.svelte` 都需要 `CronerEditResult` 类型；
//   - 放在 `.svelte` 之外的普通 .ts 文件，可避免 Svelte 组件对 `export type`
//     的支持差异（Svelte 5 虽然支持 `export type`，但 `.svelte` 内部导出类型
//     在编辑器 TS 推断上不稳定，外置更可靠）。

import type { CronerEntry } from "@app/main/types";

/**
 * 对话框编辑 / 删除操作的**成功结果**。
 *
 * 注意：`cronerStore` 的 create / update / remove 已在对话框内部完成
 * （见 CronerEditDialog 的 `submit()` / `performDelete()`）。返回值携带的
 * 信息主要用于：调用方埋点 / 未来若需要"成功后转跳 / 刷新"类行为。
 *
 * 取消路径**不进入**此类型：点「取消」/ Esc / backdrop 均走 `onCancel`
 * → `dialogStore.cancel` → `safeShow` 返回 `null`。
 */
export type CronerEditResult =
    | {
        /** 一次成功的保存；entry 是服务端返回的完整条目（含 id）。 */
        action: "save";
        entry: CronerEntry;
    }
    | {
        /** 一次成功的删除；id 是被删除条目的 id。 */
        action: "delete";
        id: string;
    };