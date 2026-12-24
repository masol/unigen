// packages/renderer/src/lib/store/local/msg/approval.ts
//
// 项目级「AI 操作权限」的契约与纯函数。
//
// 真源：项目级存储的 approval（project.get/set），随项目切换而重载。
// 本模块只定义「合法 id 集合」+「归一化」两件语义，保持与后端 PERMITTYPE 对齐；
// 不引入任何图标 / 颜色 / 中文文案 —— 这些是 UI 元数据，留在 PermissionPicker 层。
// 类型为字面量联合（ApprovalId），store 与组件按枚举形式消费，不靠 magic string 传播。
//
// 后续扩展新级别的步骤：
//   1) 在 APPROVAL_IDS 里追加；
//   2) 后端 PERMITTYPE 同步；
//   3) PermissionPicker 的 PERMISSION_META 里补一条（Record<ApprovalId, ...>
//      会在编译期强制补全）。

export const APPROVAL_IDS = ["default", "config", "code", "all"] as const;

export type ApprovalId = (typeof APPROVAL_IDS)[number];

export const DEFAULT_APPROVAL: ApprovalId = "default";

 
const APPROVAL_ID_SET: ReadonlySet<string> = new Set(APPROVAL_IDS);

/**
 * 将项目里任意存储值收敛为合法 ApprovalId。
 *
 * 兼容场景：
 *   - 首次打开项目（approval 尚未写入）→ 返回 default；
 *   - 旧版本 / 手工修改写过非法值 → 返回 default，不回写；
 *   - value 非 string（对象 / number / null）→ default。
 *
 * 不回写：展示层只做归一化，不主动清洗用户数据，避免误伤。
 */
export function normalizeApproval(value: unknown): ApprovalId {
    if (typeof value !== "string") return DEFAULT_APPROVAL;
    return APPROVAL_ID_SET.has(value)
        ? (value as ApprovalId)
        : DEFAULT_APPROVAL;
}