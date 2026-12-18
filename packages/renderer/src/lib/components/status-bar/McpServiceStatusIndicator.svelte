<!-- packages/renderer/src/lib/components/status-bar/McpServiceStatusIndicator.svelte -->
<script lang="ts">
  import {
    Popover,
    PopoverContent,
    PopoverTrigger,
  } from "$lib/components/ui/popover";
  import { safeApi } from "$lib/utils/api";
  import evtbus from "$lib/utils/evtbus";
  import type {
    McpServiceBroadcastPayload,
    McpServiceStats,
  } from "@app/main/types";
  import { IconPlugConnected } from "@tabler/icons-svelte";
  import { onMount } from "svelte";

  type ServiceInfo = McpServiceStats["servers"][number];
  type Transport = ServiceInfo["transport"];

  const TRANSPORT_LABEL: Record<Transport, string> = {
    stdio: "stdio",
    http: "HTTP",
    sse: "SSE",
  };

  function emptyStats(): McpServiceStats {
    return {
      totalServers: 0,
      enabledServers: 0,
      connectedServers: 0,
      localProcessCount: 0,
      servers: [],
    };
  }

  /**
   * name 可能重复（同一个 MCP 被不同项目多次启动，尤其是 stdio 类）；
   * 只有 serverId 唯一，因此 hover 提示必须以 serverId 作为区分。
   */
  function serverTitle(server: ServiceInfo): string {
    return server.name
      ? `${server.name} (${server.serverId})`
      : server.serverId;
  }

  let stats = $state<McpServiceStats>(emptyStats());
  let open = $state(false);

  /**
   * 状态栏只报告"当前活跃连接"。
   * 可用的 / 已启用但未连接的服务属于设置页（管理视图），
   * 不进入状态栏——这里不是 MCP 管理面板。
   */
  const activeServers = $derived(
    stats.servers.filter((server) => server.connected),
  );

  const hasActive = $derived(activeServers.length > 0);

  const countText = $derived(
    activeServers.length > 99 ? "99+" : String(activeServers.length),
  );

  const sortedServers = $derived.by(() =>
    [...activeServers].sort((a, b) => {
      const nameA = a.name ?? a.serverId;
      const nameB = b.name ?? b.serverId;
      const nameDelta = nameA.localeCompare(nameB);
      if (nameDelta !== 0) return nameDelta;
      // 同名服务按 serverId 作为次级排序，保证顺序稳定。
      return a.serverId.localeCompare(b.serverId);
    }),
  );

  const triggerTitle = $derived.by(() => {
    if (!hasActive) {
      return "当前没有活跃的 MCP 服务连接";
    }

    const names = activeServers
      .slice(0, 3)
      .map((server) => serverTitle(server))
      .join("、");

    const more =
      activeServers.length > 3 ? ` 等 ${activeServers.length} 个` : "";

    return `MCP 服务工作中：${names}${more}`;
  });

  const ariaLabel = $derived(
    hasActive
      ? `MCP 服务工作中，${activeServers.length} 个活跃连接`
      : "没有活跃的 MCP 服务连接",
  );

  onMount(() => {
    let disposed = false;
    let eventReceived = false;

    const apply = (next: McpServiceStats) => {
      if (!disposed) {
        stats = next;
      }
    };

    const onEvent = (payload: McpServiceBroadcastPayload) => {
      eventReceived = true;
      apply(payload.stats);
    };

    evtbus.on("mcp-service", onEvent);

    void safeApi()
      .mcp.getServiceStats()
      .then((next) => {
        // 事件优先：如果挂载后已经收到广播，则忽略可能更旧的初始请求结果。
        if (!disposed && !eventReceived && next) {
          apply(next);
        }
      })
      .catch(() => {
        // safeApi 已统一上报错误；初始基线失败不应影响后续事件驱动更新。
      });

    return () => {
      disposed = true;
      evtbus.off("mcp-service", onEvent);
    };
  });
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
        <IconPlugConnected
          size={14}
          stroke={1.5}
          class={hasActive ? "animate-pulse motion-reduce:animate-none" : ""}
        />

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
        <span class="text-xs font-medium text-foreground">MCP 服务</span>
        <span class="text-[11px] text-muted-foreground">
          {hasActive ? `${activeServers.length} 个活跃连接` : "无活跃连接"}
        </span>
      </div>
    </div>

    {#if !hasActive}
      <div class="px-3 py-4 text-xs text-muted-foreground">
        当前没有活跃的 MCP 服务连接。
      </div>
    {:else}
      <div class="max-h-64 overflow-y-auto p-2">
        {#each sortedServers as server (server.serverId)}
          <div class="rounded-lg px-2 py-1.5">
            <div class="flex items-start gap-2">
              <span
                aria-hidden="true"
                class="mt-1.5 size-1.5 shrink-0 rounded-full bg-emerald-500"
              ></span>

              <div class="min-w-0 flex-1">
                <div class="flex items-baseline gap-1.5 text-xs">
                  <span
                    class="min-w-0 truncate font-medium text-foreground"
                    title={serverTitle(server)}
                  >
                    {server.name ?? server.serverId}
                  </span>

                  <span
                    class="shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground"
                  >
                    {TRANSPORT_LABEL[server.transport]}
                  </span>

                  {#if server.usesLocalProcess}
                    <span
                      class="shrink-0 rounded border border-border/50 px-1 text-[10px] text-muted-foreground"
                    >
                      本地进程
                    </span>
                  {/if}
                </div>
              </div>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </PopoverContent>
</Popover>
