<!-- 消息导航 Minimap · 显示条件由父级 visible 控制（可滚动即可显示，含"一条长消息"场景）-->
<!-- role 图标/高亮条双色区分 · 命令消息用琥珀色描边/徽章强化焦点 · scrollspy 高亮 · 点击平滑跳转 · pointer-events 分层避免截断下层点击 -->
<!--
  数据源：
  - 由父级显式传入 `visibleMessages`，用于确保与虚拟列表使用同一份过滤结果；
  - 这样即便 commandsVisible 关闭导致部分消息隐藏，minimap 跳转也不会指向
    DOM 中不存在的锚点（否则 scrollToMessageSettled 会陷入 timeout 分支）。
-->
<script lang="ts">
  import type { ChatMessage } from "$lib/store/local/chat.types";
  import autoAnimate from "@formkit/auto-animate";
  import { IconRobot, IconUser } from "@tabler/icons-svelte";

  let {
    visibleMessages = [],
    activeId = undefined,
    visible = false,
    onSelect = () => {},
  }: {
    /** 已由父级过滤后的消息（含 commandsVisible 判断）。 */
    visibleMessages?: ChatMessage[];
    /** 由父级按"内容可滚动"决定是否渲染（一条长消息也显示） */
    visible?: boolean;
    /** 由外部 scrollspy 计算的当前可视消息 id */
    activeId?: string;
    /** 点击某条消息时回调其 id */
    onSelect?: (id: string) => void;
  } = $props();

  // 受控展开：由鼠标进入 / 离开 / 焦点进入 / 移出 / ESC 五个路径驱动
  let expanded = $state(false);

  /**
   * 命令类消息判定。
   *
   * `mode === "cmd"` 是服务端与客户端共同认可的“此行是命令触发”的权威快照；
   * 这里只做展示增强，不改变消息的业务语义。
   */
  function isCommandMessage(m: ChatMessage): boolean {
    return m.mode === "cmd";
  }

  /**
   * 只要消息在界面中「能够被定位 / 看到」，就应出现在导航里：
   * - 有正文；
   * - 正在流式生成（streaming，且 TypingDots 已渲染）；
   * - 已有 traces（AI 思考 / 工具段，正文尚未产出）。
   *
   * 关键修复：原先仅凭 content 非空判定，会导致
   * 「AI 思考已可见、正文未输出」的短暂窗口里 minimap 无条目。
   */
  function isRenderable(m: ChatMessage): boolean {
    if ((m.content ?? "").trim().length > 0) return true;
    if (m.streaming === true) return true;
    if (Array.isArray(m.traces) && m.traces.length > 0) return true;
    return false;
  }

  let renderable = $derived(visibleMessages.filter(isRenderable));

  const PREVIEW_MAX = 60;

  /**
   * 无正文时的占位文案按状态区分，使 minimise 展开后仍能识别消息进度。
   */
  function previewOf(m: ChatMessage): string {
    const flat = (m.content ?? "").replace(/\s+/g, " ").trim();
    if (flat) {
      return flat.length > PREVIEW_MAX
        ? flat.slice(0, PREVIEW_MAX) + "…"
        : flat;
    }
    if (m.streaming === true) return "…（AI 思考中）";
    if (Array.isArray(m.traces) && m.traces.length > 0) {
      return "…（AI 思考记录）";
    }
    return m.role === "user" ? "（空消息）" : "（AI 回复）";
  }

  function ariaLabelOf(m: ChatMessage): string {
    const role = m.role === "user" ? "用户" : "AI";
    const kind = isCommandMessage(m) ? "命令" : "普通";
    return `跳转到${kind}${role}消息：${previewOf(m)}`;
  }

  /** 用户 = primary（蓝），AI = emerald（绿）；命令消息由描边/徽章额外标注。 */
  function iconClass(role: string, active: boolean): string {
    if (role === "user") {
      return active ? "text-primary" : "text-primary/60";
    }
    return active
      ? "text-emerald-500 dark:text-emerald-400"
      : "text-emerald-500/60 dark:text-emerald-400/60";
  }

  /**
   * 折叠态仅显示小横条时，也必须同时表达两个维度：
   * 1. 角色：蓝 = 用户，绿 = AI；
   * 2. 命令：琥珀色 ring 描边 + 更宽横条。
   *
   * 命令消息不改变角色主色，避免“命令色”覆盖“用户/AI”信息；
   * 而是在主色外增加一层高对比描边，使折叠态也有足够辨识度。
   */
  function barClass(
    role: string,
    active: boolean,
    expanded: boolean,
    command: boolean,
  ): string {
    const width = command ? (active ? "w-5" : "w-4") : active ? "w-4" : "w-3";

    const commandFocus = command
      ? "ring-2 ring-amber-500/80 dark:ring-amber-300/80"
      : "";

    if (role === "user") {
      if (active) return `${width} bg-primary ${commandFocus}`;
      return `${width} ${
        expanded ? "bg-primary/60" : "bg-primary/50"
      } ${commandFocus}`;
    }

    if (active) {
      return `${width} bg-emerald-500 dark:bg-emerald-400 ${commandFocus}`;
    }
    return `${width} ${
      expanded
        ? "bg-emerald-500/60 dark:bg-emerald-400/60"
        : "bg-emerald-500/50 dark:bg-emerald-400/50"
    } ${commandFocus}`;
  }

  function handleFocusOut(event: FocusEvent) {
    const container = event.currentTarget as HTMLElement;
    // focusout 会冒泡（blur 不会）；只有新焦点离开容器才收起
    if (container.contains(event.relatedTarget as Node)) return;
    expanded = false;
  }

  // 仅在展开时监听 ESC；收起后自动卸载监听
  $effect(() => {
    if (!expanded || typeof window === "undefined") return;
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") expanded = false;
    };
    window.addEventListener("keydown", onKeydown);
    return () => window.removeEventListener("keydown", onKeydown);
  });

  function handleClick(id: string) {
    onSelect(id);
  }
</script>

{#if visible}
  <div
    class="pointer-events-none absolute right-2 top-1/2 z-20 -translate-y-1/2"
  >
    <div
      class="pointer-events-auto overflow-hidden rounded-xl border transition-all duration-200 {expanded
        ? 'max-h-[60vh] w-72 border-border/50 bg-popover/95 shadow-xl backdrop-blur-md'
        : 'w-8 border-transparent'}"
      role="navigation"
      aria-label="消息导航"
      onmouseenter={() => (expanded = true)}
      onmouseleave={() => (expanded = false)}
      onfocusin={() => (expanded = true)}
      onfocusout={handleFocusOut}
    >
      <div
        class="flex max-h-[60vh] flex-col gap-0.5 overflow-y-auto overflow-x-hidden py-2"
        use:autoAnimate
      >
        {#each renderable as msg (msg.id)}
          {@const isActive = msg.id === activeId}
          {@const command = isCommandMessage(msg)}
          {@const isAI = msg.role === "assistant"}
          <button
            type="button"
            onclick={() => handleClick(msg.id)}
            aria-label={ariaLabelOf(msg)}
            aria-current={isActive ? "true" : undefined}
            title={ariaLabelOf(msg)}
            class="flex w-full items-center justify-end gap-2 rounded-lg py-1 pl-1.5 pr-1 transition-colors {command
              ? 'bg-amber-500/5 hover:bg-amber-500/10 dark:bg-amber-300/5 dark:hover:bg-amber-300/10'
              : 'hover:bg-accent'}"
          >
            {#if expanded}
              <span
                class="flex size-5 shrink-0 items-center justify-center {iconClass(
                  msg.role,
                  isActive,
                )}"
              >
                {#if msg.role === "user"}
                  <IconUser size={12} stroke={1.5} />
                {:else}
                  <IconRobot size={12} stroke={1.5} />
                {/if}
              </span>
              {#if command && isAI}
                <span
                  class="shrink-0 rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-amber-700 ring-1 ring-inset ring-amber-500/30 dark:bg-amber-300/10 dark:text-amber-300 dark:ring-amber-300/30"
                >
                  外援
                </span>
              {/if}
              <span
                class="min-w-0 flex-1 truncate whitespace-nowrap text-left text-xs transition-colors {isActive
                  ? 'font-medium text-foreground'
                  : 'text-muted-foreground'}"
              >
                {previewOf(msg)}
              </span>
            {/if}
            <span
              class="h-1 shrink-0 rounded-full transition-all duration-200 {barClass(
                msg.role,
                isActive,
                expanded,
                command,
              )}"
            ></span>
          </button>
        {/each}
      </div>
    </div>
  </div>
{/if}
