<script lang="ts">
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { taskProgressStore } from "$lib/store/task-progress.svelte";
  import { safeApi } from "$lib/utils/api";
  import { IconApps } from "@tabler/icons-svelte";
  import { onDestroy, onMount } from "svelte";
  import { cubicInOut } from "svelte/easing";
  import { fade } from "svelte/transition";
  import RuntimeCard from "./RuntimeCard.svelte";
  import WarningCard from "./WarningCard.svelte";
  import type { CodeRuntimeEntry } from "./types";

  let entries = $state<CodeRuntimeEntry[]>([]);
  let loading = $state(true);
  let pending = $state<Record<string, boolean>>({});

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  // 非响应式去重表：只在 $effect 内读写，避免引入不必要的 SvelteSet。
  // 记录每个 code-runtime 任务最近一次被观察到的终态，用于触发一次刷新。
  const settledTasks: Record<string, string> = {};

  function taskIdOf(id: string): string {
    return `code-runtime:${id}`;
  }

  async function load(showLoading = true): Promise<void> {
    if (showLoading) loading = true;
    try {
      const result = await safeApi().code.listRuntimes();
      if (result) entries = result;
    } finally {
      if (showLoading) loading = false;
    }
  }

  function scheduleReload(): void {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      void load(false);
    }, 120);
  }

  async function setEnabled(
    entry: CodeRuntimeEntry,
    enabled: boolean,
  ): Promise<boolean> {
    const id = entry.info.id;
    if (pending[id]) return false;
    pending[id] = true;
    try {
      const updated = await safeApi().code.setRuntimeEnabled({ id, enabled });
      // safeApi 不会抛异常，失败时返回 null 且已经通过 toast 报错。
      // 此时保持原样（不修改 entries、不触发额外刷新），由本地乐观状态回滚。
      if (!updated) return false;
      entries = entries.map((row) => (row.info.id === id ? updated : row));
      return true;
    } finally {
      pending[id] = false;
    }
  }

  onMount(() => {
    void load();
  });

  onDestroy(() => {
    if (refreshTimer) clearTimeout(refreshTimer);
  });

  /**
   * 安装 / 停用任务的状态以主进程推送的 task:update 为准（RuntimeCard 直接读
   * taskProgressStore）。当某个 code-runtime 任务结束后，这里触发一次
   * 列表刷新，把 entries 中的 state 收敛为最终的 ready / failed / disabled；
   * 同时把内建工具列表刷新一遍，让 AI 侧立刻看到新注册 / 已注销的工具。
   */
  $effect(() => {
    for (const entry of entries) {
      const taskId = taskIdOf(entry.info.id);
      const task = taskProgressStore.get(taskId);
      if (!task) continue;

      const status = task.status;
      if (
        status !== "completed" &&
        status !== "failed" &&
        status !== "cancelled"
      ) {
        continue;
      }

      const stamp = `${status}:${task.finishedAt ?? task.updatedAt}`;
      if (settledTasks[taskId] === stamp) continue;
      settledTasks[taskId] = stamp;
      scheduleReload();
      void messageStore.init();
    }
  });
</script>

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
    <div class="flex items-center gap-4">
      <div
        class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10"
      >
        <IconApps size={24} stroke={1.5} class="text-primary" />
      </div>
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-foreground">
          软件
        </h1>
        <p class="mt-1 text-xs text-muted-foreground">
          AI 可用的本机软件。 AI 帮你管。 你能查看，也能调整。
        </p>
      </div>
    </div>
  </header>

  <div class="min-h-0 flex-1">
    <ScrollArea class="h-full">
      <div class="space-y-8 px-8 py-8 lg:px-12">
        <WarningCard />

        {#if loading}
          <div class="space-y-3">
            {#each Array(2) as _, i (i)}
              <Skeleton class="h-28 rounded-2xl" />
            {/each}
          </div>
        {:else if entries.length === 0}
          <div
            in:fade={{ duration: 180, easing: cubicInOut }}
            class="rounded-2xl border border-dashed border-border/60 bg-card p-8 text-center text-sm text-muted-foreground shadow-sm"
          >
            当前版本暂未提供可用的本机工具。
          </div>
        {:else}
          <div
            class="space-y-3"
            in:fade={{ duration: 180, easing: cubicInOut }}
          >
            {#each entries as entry (entry.info.id)}
              <RuntimeCard
                info={entry.info}
                runtimeState={entry.state}
                task={taskProgressStore.get(taskIdOf(entry.info.id))}
                busy={Boolean(pending[entry.info.id])}
                onToggle={(enabled) => setEnabled(entry, enabled)}
              />
            {/each}
          </div>
        {/if}

        <div class="h-8"></div>
      </div>
    </ScrollArea>
  </div>
</div>
