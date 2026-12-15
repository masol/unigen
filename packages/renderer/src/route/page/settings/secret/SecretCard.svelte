<script lang="ts">
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import {
    IconHelpCircle,
    IconKey,
    IconLink,
    IconLoader2,
    IconTrash,
    IconWorld,
  } from "@tabler/icons-svelte";
  import type { SecretGroup } from "./secretKeys";

  let {
    group,
    removing = false,
    onRemove,
  }: {
    group: SecretGroup;
    removing?: boolean;
    onRemove?: () => void;
  } = $props();

  const isMcp = $derived(group.category === "mcp");
  const categoryLabel = $derived(isMcp ? "MCP 授权" : "其他");

  const removeAriaLabel = $derived(
    removing ? `正在删除 ${group.label}` : `删除 ${group.label}`,
  );
</script>

<article
  class="group flex h-full flex-col rounded-2xl border border-border/50 bg-card p-4 shadow-sm transition-all duration-200 hover:border-border hover:shadow-md"
>
  <div class="flex items-start justify-between gap-2">
    <Badge
      variant={isMcp ? "default" : "secondary"}
      class="shrink-0 gap-1 rounded-lg text-xs font-normal {isMcp
        ? 'border-primary/30 bg-primary/10 text-primary'
        : 'text-muted-foreground'}"
    >
      {#if isMcp}
        <IconWorld size={11} stroke={1.5} />
      {:else}
        <IconKey size={11} stroke={1.5} />
      {/if}
      {categoryLabel}
    </Badge>

    <Button
      variant="ghost"
      size="icon"
      class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive"
      disabled={removing}
      aria-busy={removing}
      aria-label={removeAriaLabel}
      onclick={() => onRemove?.()}
    >
      {#if removing}
        <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
      {:else}
        <IconTrash size={16} stroke={1.5} />
      {/if}
    </Button>
  </div>

  <p
    class="mt-3 line-clamp-3 min-h-15 break-all font-mono text-sm leading-relaxed text-foreground"
  >
    {group.label}
  </p>

  <div class="mt-auto flex flex-wrap items-center gap-1.5 pt-4">
    <Badge variant="outline" class="rounded-lg text-[11px] font-normal">
      {group.rawKeys.length} 个密钥
    </Badge>

    {#if group.fields.includes("url")}
      <Badge
        variant="secondary"
        class="gap-1 rounded-lg text-[11px] font-normal"
      >
        <IconLink size={11} stroke={1.5} />
        端点
      </Badge>
    {/if}

    {#if group.fields.includes("token")}
      <Badge
        variant="secondary"
        class="gap-1 rounded-lg text-[11px] font-normal"
      >
        <IconKey size={11} stroke={1.5} />
        API Key
      </Badge>
    {/if}

    {#if group.fields.includes("unknown")}
      <Badge variant="outline" class="gap-1 rounded-lg text-[11px] font-normal">
        <IconHelpCircle size={11} stroke={1.5} />
        其他
      </Badge>
    {/if}
  </div>
</article>
