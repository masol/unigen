<!-- packages/renderer/src/route/page/settings/channels/ChannelCard.svelte -->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Badge } from "$lib/components/ui/badge";
  import {
    LOGIN_METHOD_LABEL,
    STATUS_ACTION_LABEL,
  } from "$lib/store/channel/channelsCatalog";
  import {
    channelsStore,
    type ChannelItem,
  } from "$lib/store/channel/channelsStore.svelte";
  import { IconLink, IconRefresh } from "@tabler/icons-svelte";
  import AgentDirPicker from "./AgentDirPicker.svelte";

  let {
    channel,
    onAgentDirCommit,
    onPickProject,
  }: {
    channel: ChannelItem;
    onAgentDirCommit?: (agentDir: string) => void;
    onPickProject?: () => void;
  } = $props();

  const excludePaths = $derived(channelsStore.agentDirsInUse(channel.type));

  function startLogin() {
    void channelsStore.startLogin(channel.type);
  }

  /**
   * 状态轴（v8）：使用 图标 + 固定宽度文字，避免切换时布局抖动。
   *
   * 三态：
   *   - unlinked      无凭据（linked=false）        灰  IconCircleDashed
   *   - idle          有凭据但未运行（!loggedIn）   琥珀 IconCircleMinus
   *   - running       有凭据且会话活着（loggedIn）  绿  IconCircleCheck
   *
   * 文字统一用 min-w-[3rem] 固定宽度，图标 12px 固定——两者都不随
   * 状态文本长度变化。整段用 inline-flex + gap 组合。
   */
  type StateKey = "unlinked" | "idle" | "running";

  const stateKey = $derived.by<StateKey>(() => {
    if (!channel.linked) return "unlinked";
    if (channel.loggedIn) return "running";
    return "idle";
  });

  const stateText = $derived.by(() => {
    switch (stateKey) {
      case "unlinked":
        return "未关联";
      case "running":
        return "已启动";
      case "idle":
      default:
        return "未启动";
    }
  });

  const stateIcon = $derived.by(() => {
    switch (stateKey) {
      case "running":
        return "IconCircleCheck";
      case "idle":
        return "IconCircleMinus";
      case "unlinked":
      default:
        return "IconCircleDashed";
    }
  });

  const stateColor = $derived.by(() => {
    switch (stateKey) {
      case "running":
        return "text-green-600";
      case "idle":
        return "text-amber-600";
      case "unlinked":
      default:
        return "text-muted-foreground/70";
    }
  });
</script>

<div
  class={[
    "group relative rounded-xl ring-1 transition-all duration-200",
    channel.linked
      ? "bg-card ring-border/50 shadow-sm hover:shadow-md"
      : "bg-card/60 ring-border/30",
  ]}
>
  <div class="flex items-center gap-4 px-5 py-4">
    <div class="flex min-w-0 flex-1 items-center gap-3">
      <div
        class={[
          "flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors duration-200",
          channel.linked ? "bg-primary/10" : "bg-muted",
        ]}
      >
        <RuntimeIcon
          name={channel.icon}
          size={20}
          stroke={1.5}
          class={channel.linked ? "text-primary" : "text-muted-foreground/50"}
        />
      </div>

      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <span
            class={[
              "min-w-0 truncate text-base font-medium transition-colors duration-200",
              !channel.linked && "opacity-60",
            ]}
          >
            {channel.name}
          </span>

          <Badge
            variant="secondary"
            class="shrink-0 rounded-md text-[11px] font-normal"
          >
            {LOGIN_METHOD_LABEL[channel.loginMethod]}
          </Badge>

          <!--
            状态指示（v8）：图标 + 固定宽度文字。
            - 图标 12px；文字 min-w-[3rem]（容纳"已启动/未启动/未关联"三字）
            - 图标与文字均在 inline-flex，gap-1，单元格宽度稳定
            - 使用 text-[11px] 与前后 Badge 视觉基线一致
            - aria-hidden on icon + sr-only on text（可访问性）
          -->
          <span
            class={[
              "inline-flex shrink-0 items-center gap-1 text-[11px] leading-none",
              stateColor,
            ]}
            title={stateText}
          >
            <RuntimeIcon name={stateIcon} size={12} stroke={2} />
            <span class="inline-block min-w-12">{stateText}</span>
          </span>

          {#if channel.linked}
            <!--
              「重新关联」动作按钮（v8）：带图标 + 固定宽度文字，位于状态之后、
              使用轻量下行：
                - 图标 IconRefresh 让读者明白"重新"语义；
                - 文字"关联新账号"已含动作指向；
                - 悬停 bg-muted 强化按钮感。
            -->
            <button
              type="button"
              class="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground"
              onclick={startLogin}
              title={STATUS_ACTION_LABEL.linked}
              aria-label={STATUS_ACTION_LABEL.linked}
            >
              <IconRefresh size={12} stroke={1.5} />
              {STATUS_ACTION_LABEL.linked}
            </button>
          {/if}
        </div>

        <p class="truncate text-xs text-muted-foreground">
          {channel.description}
        </p>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-3">
      {#if channel.linked}
        <AgentDirPicker
          value={channel.agentDir}
          {excludePaths}
          onCommit={(v) => onAgentDirCommit?.(v)}
          onPickProject={() => onPickProject?.()}
        />
      {:else}
        <button
          type="button"
          class="flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm ring-1 ring-primary/30 transition-all hover:bg-primary/90 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background active:scale-95"
          onclick={startLogin}
          title={STATUS_ACTION_LABEL.unlinked}
          aria-label={STATUS_ACTION_LABEL.unlinked}
        >
          <IconLink size={18} stroke={2} />
        </button>
      {/if}
    </div>
  </div>
</div>
