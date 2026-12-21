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

  const excludePaths = $derived(channelsStore.agentDirsInUse(channel.type));

  function startLogin() {
    channelsStore.startLogin(channel.type);
  }

  // 实时状态双轴展示：linked（持久） / loggedIn（易失）
  const stateHint = $derived.by(() => {
    if (!channel.linked) return "未关联";
    if (channel.loggedIn) return "已启动";
    return "未启动"; // linked=true but loggedIn=false
  });

  const stateColor = $derived.by(() => {
    if (!channel.linked) return "text-muted-foreground";
    if (channel.loggedIn) return "text-green-600";
    return "text-amber-600";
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

          {#if channel.linked}
            <span class={["text-[11px]", stateColor]}>
              · {stateHint}
            </span>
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
