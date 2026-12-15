<script lang="ts">
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import type { TaskSnapshot } from "@app/main/types";
  import { IconLoader2, IconPackage, IconTrash } from "@tabler/icons-svelte";
  import RuntimeProgress from "./RuntimeProgress.svelte";
  import type { PackageRow } from "./types";

  let {
    pkg,
    task,
    placeholder = false,
    removing = false,
    onRemove,
  }: {
    pkg: PackageRow;
    /**
     * 主进程推送的 `packages:${specId}` 任务快照。
     * 有 running / pending 快照时优先使用其进度，避免出现「安装任务在跑、
     * 卡片却显示已安装」的错位。
     */
    task?: TaskSnapshot;
    /**
     * 是否为「孤儿任务」占位卡片：
     * 任务进度已经到达 renderer，但 `listPackages` 尚未返回对应 spec
     * （MCP / 外部调用触发安装、`installedOnly` 过滤、server 缓存滞后等）。
     * 占位卡片不显示 manager badge（`manager` 是伪造值）与删除按钮。
     */
    placeholder?: boolean;
    removing?: boolean;
    onRemove?: () => void;
  } = $props();

  const taskRunning = $derived(
    task?.status === "running" || task?.status === "pending",
  );

  /**
   * 展示状态：
   * - 任务进行中时按 "installing" 展示（理由见 props 注释）；
   * - 其余情况按 server 下发状态。
   */
  const displayStatus = $derived<"ready" | "installing" | "failed">(
    taskRunning ? "installing" : pkg.status.status,
  );

  const statusLabel = $derived(
    displayStatus === "ready"
      ? "已安装"
      : displayStatus === "installing"
        ? "安装中"
        : "安装失败",
  );

  const statusClass = $derived(
    displayStatus === "ready"
      ? "bg-emerald-500/10 text-emerald-700"
      : displayStatus === "installing"
        ? "bg-amber-500/10 text-amber-700"
        : "bg-destructive/10 text-destructive",
  );

  const version = $derived.by(() => {
    if (displayStatus === "ready" && pkg.status.status === "ready") {
      return pkg.status.version ?? pkg.state?.version;
    }
    return pkg.state?.version;
  });

  const error = $derived.by(() => {
    if (displayStatus !== "failed") return undefined;
    return pkg.status.status === "failed"
      ? pkg.status.error
      : pkg.state?.lastError;
  });

  const description = $derived(
    pkg.spec.description?.trim() || pkg.spec.package,
  );

  const progress = $derived(
    Math.round(Math.max(0, Math.min(100, task?.progress ?? 0))),
  );

  const progressMessage = $derived(task?.message);
</script>

<article
  class="group flex h-full flex-col rounded-2xl border border-border/50 bg-card p-6 shadow-sm transition-all duration-200 hover:border-border hover:shadow-lg"
>
  <div class="flex min-w-0 items-start gap-3">
    <span
      class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
    >
      <IconPackage size={20} stroke={1.5} />
    </span>

    <div class="min-w-0 flex-1 space-y-0.5">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <h3
          class="min-w-0 max-w-full truncate text-sm font-semibold text-foreground"
          title={pkg.spec.name}
        >
          {pkg.spec.name}
        </h3>
        {#if !placeholder}
          <Badge
            variant="secondary"
            class="shrink-0 rounded-md text-[10px] font-medium"
          >
            {pkg.spec.manager}
          </Badge>
        {/if}
        <span
          class="shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[10px] font-medium {statusClass}"
          title={error ?? statusLabel}
        >
          {statusLabel}
        </span>
      </div>
      <p class="truncate text-xs text-muted-foreground" title={description}>
        {description}
      </p>
    </div>
  </div>

  <div class="mt-4 space-y-1.5 text-xs">
    <div class="flex min-w-0 items-center gap-2 text-muted-foreground">
      <span class="shrink-0">包名</span>
      <span
        class="min-w-0 truncate font-mono text-foreground"
        title={pkg.spec.package}
      >
        {pkg.spec.package}
      </span>
    </div>
    {#if version}
      <div class="flex min-w-0 items-center gap-2 text-muted-foreground">
        <span class="shrink-0">版本</span>
        <span
          class="min-w-0 truncate font-mono text-foreground"
          title={version}
        >
          {version}
        </span>
      </div>
    {/if}
    {#if taskRunning}
      <div class="pt-1">
        <RuntimeProgress {progress} message={progressMessage} />
      </div>
    {:else if error}
      <p
        class="line-clamp-2 leading-relaxed text-destructive wrap-anywhere"
        title={error}
      >
        {error}
      </p>
    {/if}
  </div>

  <div class="mt-auto flex items-center justify-between gap-3 pt-4">
    <span class="truncate font-mono text-xs text-muted-foreground/60">
      {pkg.spec.id}
    </span>

    {#if !placeholder}
      <Button
        variant="ghost"
        size="icon"
        class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive"
        disabled={removing}
        aria-busy={removing}
        aria-label={removing
          ? `正在卸载 ${pkg.spec.name}`
          : `卸载 ${pkg.spec.name}`}
        title="卸载包"
        onclick={() => onRemove?.()}
      >
        {#if removing}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        {:else}
          <IconTrash size={16} stroke={1.5} />
        {/if}
      </Button>
    {/if}
  </div>
</article>
