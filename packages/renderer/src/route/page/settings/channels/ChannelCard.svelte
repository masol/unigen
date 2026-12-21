<!-- packages/renderer/src/route/page/settings/channels/ChannelCard.svelte -->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Badge } from "$lib/components/ui/badge";
  import { Switch } from "$lib/components/ui/switch";
  import AgentDirPicker from "./AgentDirPicker.svelte";
  import { LOGIN_METHOD_LABEL } from "./channelsCatalog";
  import { channelsStore, type ChannelItem } from "./channelsStore.svelte";

  let {
    channel,
    onToggleEnabled,
    onAgentDirCommit,
    onPickProject,
  }: {
    channel: ChannelItem;
    onToggleEnabled?: (enabled: boolean) => void;
    onAgentDirCommit?: (agentDir: string) => void;
    onPickProject?: () => void;
  } = $props();

  // 不变量：agentDir 未设置时不可启用
  const hasAgentDir = $derived(channel.agentDir.trim() !== "");
  const isInactive = $derived(!hasAgentDir || !channel.enabled);

  // 其它通道已占用的目录（去重）
  const excludePaths = $derived(channelsStore.agentDirsInUse(channel.type));
</script>

<div
  class={[
    "group relative rounded-xl ring-1 transition-all duration-200",
    isInactive
      ? "bg-card/60 ring-border/30"
      : "bg-card ring-border/50 shadow-sm hover:shadow-md",
  ]}
>
  <div class="flex items-center gap-4 px-5 py-4">
    <!-- 左：图标 + 名称 / 简介 -->
    <div class="flex min-w-0 flex-1 items-center gap-3">
      <div
        class={[
          "flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors duration-200",
          isInactive ? "bg-muted" : "bg-primary/10",
        ]}
      >
        <RuntimeIcon
          name={channel.icon}
          size={20}
          stroke={1.5}
          class={isInactive ? "text-muted-foreground/50" : "text-primary"}
        />
      </div>

      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <span
            class={[
              "min-w-0 truncate text-base font-medium transition-colors duration-200",
              isInactive && "opacity-60",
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

          {#if !hasAgentDir}
            <Badge
              variant="outline"
              class="shrink-0 rounded-md text-[11px] text-muted-foreground"
            >
              未配置
            </Badge>
          {:else if !channel.enabled}
            <Badge
              variant="secondary"
              class="shrink-0 rounded-md border-none bg-muted text-[11px] text-muted-foreground"
            >
              已禁用
            </Badge>
          {/if}
        </div>

        <p class="truncate text-xs text-muted-foreground">
          {channel.description}
          <span class="ml-1 font-mono text-[11px] text-muted-foreground/50">
            {channel.type}
          </span>
        </p>
      </div>
    </div>

    <!--
      右：目录选择 + 启停。

      两列都使用稳定宽度：
      - AgentDirPicker 自身宽度 clamp 固定，路径变化只做 truncate；
      - 启停槽位固定 w-28，避免「设置项目后可启用」与 Switch 互相切换时
        右侧宽度变化，从而挤压左侧内容造成闪烁。
    -->
    <div class="flex shrink-0 items-center gap-3">
      <AgentDirPicker
        value={channel.agentDir}
        {excludePaths}
        onCommit={(v) => onAgentDirCommit?.(v)}
        onPickProject={() => onPickProject?.()}
      />

      <div class="flex w-28 shrink-0 items-center justify-end">
        {#if hasAgentDir}
          <Switch
            checked={channel.enabled}
            onCheckedChange={(checked) => onToggleEnabled?.(checked)}
            aria-label={`${channel.enabled ? "禁用" : "启用"} ${channel.name}`}
          />
        {:else}
          <span class="whitespace-nowrap text-[11px] text-muted-foreground/70">
            设置项目后可启用
          </span>
        {/if}
      </div>
    </div>
  </div>
</div>
