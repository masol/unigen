<!-- packages/renderer/src/route/page/settings/croner/CronerSessionBadge.svelte -->
<!--
  定时任务条目 `session` 字段的只读徽章。

  语义（与 main 侧 CronerEntry.session 的说明对齐）：
    - 省略 / 空字符串 → 触发时使用目标项目当前的 active 会话
    - "new"          → 每次触发新建会话后执行
    - 其他字符串       → 指定的会话 ID

  设计约束（对应用户口径）：
    - **不可修改**：永远 <span>，无交互、无 onClick，不包裹 button/a/input
    - **不抢夺焦点**：无 tabIndex —— 不进入 Tab 序、不拦滚轮/键盘
    - **区分有无值**：三态视觉（未指定 / new / 具体 ID）在颜色与边框上区分
    - **hover 展示完整值**：title 属性（原生 tooltip）里写入 `session = <全值>`

  为什么不放在对话框里：
    - session 是服务端托管、客户端只读，在编辑器里展示容易让用户误以为
      可以改；列表里展示"这是这条任务当前绑定的会话"更符合只读语义。
-->
<script lang="ts">
  import { cn } from "$lib/utils";

  let {
    session,
    class: className = "",
  }: {
    /** 来自 CronerEntry.session（只读，接受 undefined）。 */
    session?: string;
    /** 外部追加的 class（例如 shrink-0 / 宽度约束）。 */
    class?: string;
  } = $props();

  /** 归一化：undefined / 空白 → ""（无值） */
  const normalized = $derived(
    typeof session === "string" ? session.trim() : "",
  );

  type BadgeKind = "current" | "new" | "explicit";

  /**
   * 三态语义：
   *   current  → 未指定（undefined / 空字符串）：触发时使用当前 active 会话
   *   new      → 字面量 "new"：每次触发新建会话
   *   explicit → 其他字符串：指定的会话 ID
   */
  const kind = $derived.by((): BadgeKind => {
    if (!normalized) return "current";
    if (normalized === "new") return "new";
    return "explicit";
  });

  /** 徽章上展示的短文案 */
  const label = $derived.by(() => {
    if (kind === "current") return "当前会话";
    if (kind === "new") return "新建会话";
    // 会话 ID 通常很长（UUID / nanoid 等）；只显示前 8 位，
    // 完整值在 title 里（用户 hover 即可确认）。
    return normalized.length > 8 ? `${normalized.slice(0, 8)}…` : normalized;
  });

  /**
   * hover 文案 —— **必须携带完整 session 值**，方便用户确认。
   * 用 `session = <完整值>` 的字面形式，让"值本身是什么"一目了然，
   * 不必再解读。
   */
  const tooltip = $derived.by(() => {
    if (kind === "current") {
      return "触发时使用目标项目当前的 active 会话（session 未指定）";
    }
    if (kind === "new") {
      return "session = new（每次触发新建会话后执行）";
    }
    return `session = ${normalized}`;
  });

  /** 三态视觉：弱 → 强调 → 中性；都保持低饱和，不喧宾夺主。 */
  const styles = $derived.by(() => {
    switch (kind) {
      case "current":
        return "border-border/40 bg-muted/50 text-muted-foreground/80";
      case "new":
        return "border-primary/40 bg-primary/10 text-primary";
      case "explicit":
        return "border-border/60 bg-background text-foreground/80";
    }
  });
</script>

<!--
  必须是 <span> —— 无 tabIndex、无 role="button"、无任何点击交互。
  纯展示元素，不会进入键盘焦点流，也不会和卡片的按钮抢焦点。
-->
<span
  class={cn(
    "inline-flex max-w-40 items-center truncate rounded-md border px-1.5 py-0.5 text-[11px] leading-none",
    styles,
    className,
  )}
  title={tooltip}
>
  {label}
</span>
