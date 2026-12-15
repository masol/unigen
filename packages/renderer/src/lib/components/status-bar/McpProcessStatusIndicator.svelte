<!-- packages/renderer/src/lib/components/status-bar/McpProcessStatusIndicator.svelte -->
<script lang="ts">
  import {
    Popover,
    PopoverContent,
    PopoverTrigger,
  } from "$lib/components/ui/popover";
  import { safeApi } from "$lib/utils/api";
  import evtbus from "$lib/utils/evtbus";
  import type {
    McpProcessBroadcastPayload,
    McpProcessPoolStats,
  } from "@app/main/types";
  import { IconCpu } from "@tabler/icons-svelte";
  import { onMount } from "svelte";

  type CommandInfo = McpProcessPoolStats["commands"][number];

  function emptyStats(): McpProcessPoolStats {
    return {
      totalCommands: 0,
      runningProcesses: 0,
      referencedProcesses: 0,
      commands: [],
    };
  }

  let stats = $state<McpProcessPoolStats>(emptyStats());
  let open = $state(false);

  const runningCommands = $derived(
    stats.commands.filter((command) => command.running),
  );

  const hasActive = $derived(stats.runningProcesses > 0);
  const hasReferenced = $derived(stats.referencedProcesses > 0);

  const countText = $derived(
    stats.runningProcesses > 99 ? "99+" : String(stats.runningProcesses),
  );

  const sortedCommands = $derived.by(() =>
    [...stats.commands].sort((a, b) => {
      const runningDelta = Number(b.running) - Number(a.running);
      if (runningDelta !== 0) return runningDelta;

      const refDelta = b.refCount - a.refCount;
      if (refDelta !== 0) return refDelta;

      return a.command.localeCompare(b.command);
    }),
  );

  const triggerTitle = $derived.by(() => {
    if (!hasActive) {
      return "本地 MCP 进程未运行";
    }

    const names = runningCommands
      .slice(0, 3)
      .map((command) => compactCommand(command.command))
      .join("、");

    const more =
      runningCommands.length > 3 ? ` 等 ${runningCommands.length} 个` : "";

    return `本地 MCP 进程运行中：${names}${more}`;
  });

  const ariaLabel = $derived(
    hasActive
      ? `本地 MCP 进程运行中，${stats.runningProcesses} 个`
      : "本地 MCP 进程未运行",
  );

  function compactCommand(command: string): string {
    const firstLine = command.split(/\r?\n/, 1)[0] ?? command;
    return firstLine.replace(/\s+/g, " ").trim() || command;
  }

  function commandStatus(command: CommandInfo): string {
    if (command.running) {
      return command.refCount > 0 ? "运行中" : "空闲运行";
    }
    return "已退出";
  }

  onMount(() => {
    let disposed = false;
    let eventReceived = false;

    const apply = (next: McpProcessPoolStats) => {
      if (!disposed) {
        stats = next;
      }
    };

    const onEvent = (payload: McpProcessBroadcastPayload) => {
      eventReceived = true;
      apply(payload.stats);
    };

    evtbus.on("mcp-process", onEvent);

    void safeApi()
      .mcp.getProcessStats()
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
      evtbus.off("mcp-process", onEvent);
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
          ? 'text-sky-500/80 hover:bg-muted/60 hover:text-sky-600'
          : 'text-muted-foreground/60 hover:bg-muted/60 hover:text-muted-foreground'}"
      >
        <IconCpu
          size={14}
          stroke={1.5}
          class={hasReferenced
            ? "animate-pulse motion-reduce:animate-none"
            : ""}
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
        <span class="text-xs font-medium text-foreground">本地 MCP 进程</span>
        <span class="text-[11px] text-muted-foreground">
          {hasActive
            ? `${stats.runningProcesses} 运行 / ${stats.referencedProcesses} 引用`
            : "无运行进程"}
        </span>
      </div>
    </div>

    {#if stats.totalCommands === 0}
      <div class="px-3 py-4 text-xs text-muted-foreground">
        尚未启动本地 MCP 进程。
      </div>
    {:else}
      <div class="max-h-64 overflow-y-auto p-2">
        {#each sortedCommands as command (command.key)}
          <div class="rounded-lg px-2 py-1.5">
            <div class="flex items-start gap-2">
              <span
                aria-hidden="true"
                class="mt-1.5 size-1.5 shrink-0 rounded-full {command.running
                  ? 'bg-sky-500'
                  : 'bg-muted-foreground/30'}"
              ></span>

              <div class="min-w-0 flex-1">
                <div class="flex items-baseline gap-1.5 text-xs">
                  <code
                    class="min-w-0 truncate font-mono text-[11px] text-foreground"
                    title={command.command}
                  >
                    {compactCommand(command.command)}
                  </code>

                  {#if command.pid !== undefined}
                    <span
                      class="shrink-0 text-[10px] tabular-nums text-muted-foreground"
                    >
                      PID {command.pid}
                    </span>
                  {/if}
                </div>

                <div
                  class="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground"
                >
                  <span>{commandStatus(command)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{command.refCount} 个引用</span>
                </div>
              </div>
            </div>
          </div>
        {/each}
      </div>

      <div
        class="border-t border-border/50 px-3 py-1.5 text-[11px] text-muted-foreground"
      >
        共 {stats.totalCommands} 条命令，{stats.runningProcesses} 个运行中
      </div>
    {/if}
  </PopoverContent>
</Popover>
