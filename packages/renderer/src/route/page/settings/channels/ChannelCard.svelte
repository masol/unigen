<!-- packages/renderer/src/route/page/settings/channels/ChannelCard.svelte -->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Badge } from "$lib/components/ui/badge";
  import { IconLink, IconRefresh } from "@tabler/icons-svelte";
  import AgentDirPicker from "./AgentDirPicker.svelte";
  import { LOGIN_METHOD_LABEL, STATUS_ACTION_LABEL } from "./channelsCatalog";
  import { channelsStore, type ChannelItem } from "./channelsStore.svelte";

  let {
    channel,
    onAgentDirCommit,
    onPickProject,
  }: {
    channel: ChannelItem;
    onAgentDirCommit?: (agentDir: string) => void;
    onPickProject?: () => void;
  } = $props();

  // 其它通道已占用的目录（去重）
  const excludePaths = $derived(channelsStore.agentDirsInUse(channel.type));

  /**
   * 「关联 / 重新关联」按钮统一入口。
   *
   * 通过 store 的 `loginType` 触发页面顶层渲染的 `ChannelLoginDialog`；
   * 真正的关联流程（`qrLoginURL` + evtbus 事件订阅）由弹窗组件承担，
   * 本卡片不感知二维码 / 状态机 / 取消逻辑。
   */
  function startLogin() {
    channelsStore.startLogin(channel.type);
  }
</script>

<div
  class={[
    "group relative rounded-xl ring-1 transition-all duration-200",
    channel.authenticated
      ? "bg-card ring-border/50 shadow-sm hover:shadow-md"
      : "bg-card/60 ring-border/30",
  ]}
>
  <div class="flex items-center gap-4 px-5 py-4">
    <!-- 左：图标 + 名称 / 简介 / 重新关联（已关联时的小入口，非视觉重心） -->
    <div class="flex min-w-0 flex-1 items-center gap-3">
      <div
        class={[
          "flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors duration-200",
          channel.authenticated ? "bg-primary/10" : "bg-muted",
        ]}
      >
        <RuntimeIcon
          name={channel.icon}
          size={20}
          stroke={1.5}
          class={channel.authenticated
            ? "text-primary"
            : "text-muted-foreground/50"}
        />
      </div>

      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <span
            class={[
              "min-w-0 truncate text-base font-medium transition-colors duration-200",
              !channel.authenticated && "opacity-60",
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
            已关联后：把「重新关联」降级为标题行内的小入口。
            它属于低频、非主路径操作，不再抢占卡片的视觉重心。
          -->
          {#if channel.authenticated}
            <button
              type="button"
              class="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground"
              onclick={startLogin}
              title={STATUS_ACTION_LABEL.authenticated}
              aria-label={STATUS_ACTION_LABEL.authenticated}
            >
              <IconRefresh size={12} stroke={1.5} />
              {STATUS_ACTION_LABEL.authenticated}
            </button>
          {/if}
        </div>

        <p class="truncate text-xs text-muted-foreground">
          {channel.description}
        </p>
      </div>
    </div>

    <!-- 右：未关联 → 视觉重心「关联」图标按钮；已关联 → 目标项目选择 -->
    <div class="flex shrink-0 items-center gap-3">
      {#if channel.authenticated}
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
          title={STATUS_ACTION_LABEL.unauthenticated}
          aria-label={STATUS_ACTION_LABEL.unauthenticated}
        >
          <IconLink size={18} stroke={2} />
        </button>
      {/if}
    </div>
  </div>
</div>
