<!-- packages/renderer/src/lib/components/status-bar/ChannelRunningIndicator.svelte -->
<!--
  状态条 · 通道运行状态指示器。

  只读：仅展示"当前有多少个通道处于运行中"，不提供任何启停入口。

  数据来源：**唯一真相源** `channelsStore.runningItems`（与设置页
  共享；状态条不持有独立状态）。store 自己的 `constructor` 已经完成
  初始 hydrate + 事件订阅，本组件**不承担任何数据拉取职责**。
-->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import {
    Popover,
    PopoverContent,
    PopoverTrigger,
  } from "$lib/components/ui/popover";
  import { channelsStore } from "$lib/store/channel/channelsStore.svelte";
  import { IconDeviceMobileMessage } from "@tabler/icons-svelte";

  let open = $state(false);

  const running = $derived(channelsStore.runningItems);
  const count = $derived(running.length);
  const hasActive = $derived(count > 0);

  const countText = $derived(count > 99 ? "99+" : String(count));

  const sorted = $derived.by(() =>
    [...running].sort((a, b) => {
      const byName = a.name.localeCompare(b.name);
      if (byName !== 0) return byName;
      return a.type.localeCompare(b.type);
    }),
  );

  function projectLabel(path: string): string {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || path;
  }

  const triggerTitle = $derived.by(() => {
    if (!hasActive) {
      return "当前没有已启动的聊天工具";
    }
    const names = running
      .slice(0, 3)
      .map((item) => item.name)
      .join("、");
    const more = running.length > 3 ? ` 等 ${running.length} 个` : "";
    return `聊天工具已启动：${names}${more}`;
  });

  const ariaLabel = $derived(
    hasActive ? `聊天工具已启动，${count} 个` : "没有已启动的聊天工具",
  );
</script>

<Popover bind:open>
  <PopoverTrigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        title={triggerTitle}
        aria-label={ariaLabel}
        class="flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-xs transition-all duration-200 {hasActive
          ? 'text-emerald-500/80 hover:bg-muted/60 hover:text-emerald-600'
          : 'text-muted-foreground/60 hover:bg-muted/60 hover:text-muted-foreground'}"
      >
        <IconDeviceMobileMessage size={14} stroke={1.5} />

        {#if hasActive}
          <span class="tabular-nums">{countText}</span>
        {/if}
      </button>
    {/snippet}
  </PopoverTrigger>

  <PopoverContent
    align="start"
    side="top"
    sideOffset={8}
    class="w-80 overflow-hidden p-0"
  >
    <div class="border-b border-border/50 px-3 py-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-medium text-foreground">聊天工具</span>
        <span class="text-[11px] text-muted-foreground">
          {hasActive ? `${count} 个运行中` : "无运行中的连接"}
        </span>
      </div>
    </div>

    {#if !hasActive}
      <div class="px-3 py-4 text-xs text-muted-foreground">
        当前没有已启动的聊天工具。
      </div>
    {:else}
      <div class="max-h-64 overflow-y-auto p-2">
        {#each sorted as channel (channel.type)}
          <div class="rounded-lg px-2 py-1.5">
            <div class="flex items-start gap-2">
              <span
                aria-hidden="true"
                class="mt-1.5 size-1.5 shrink-0 rounded-full bg-emerald-500"
              ></span>

              <div class="min-w-0 flex-1">
                <div class="flex items-baseline gap-1.5 text-xs">
                  <RuntimeIcon
                    name={channel.icon}
                    size={12}
                    stroke={1.5}
                    class="shrink-0 text-muted-foreground"
                  />
                  <span
                    class="min-w-0 truncate font-medium text-foreground"
                    title={channel.name}
                  >
                    {channel.name}
                  </span>
                </div>

                {#if channel.agentDir}
                  <p
                    class="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
                    title={channel.agentDir}
                  >
                    {projectLabel(channel.agentDir)}
                  </p>
                {:else}
                  <p class="mt-0.5 text-[11px] text-muted-foreground/70">
                    未绑定项目
                  </p>
                {/if}
              </div>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </PopoverContent>
</Popover>
