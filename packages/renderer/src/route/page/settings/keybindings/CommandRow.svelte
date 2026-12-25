<script lang="ts">
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button/index";
  import autoAnimate from "@formkit/auto-animate";
  import { IconPlus, IconX } from "@tabler/icons-svelte";
  import Keycap from "./Keycap.svelte";
  import { parseComboForDisplay } from "./format";
  import type { CommandInfo } from "./types";

  let {
    command,
    bindings,
    isRecording,
    onStartRecording,
    onRemoveBinding,
  }: {
    command: CommandInfo;
    bindings: string[];
    isRecording: boolean;
    onStartRecording: (cmdId: string) => void;
    onRemoveBinding: (cmdId: string, combo: string) => void;
  } = $props();
</script>

<div
  class={[
    "flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-8 px-6 py-4 transition-all duration-200",
    isRecording
      ? "bg-primary/5 ring-1 ring-inset ring-primary/20"
      : "hover:bg-muted/40",
  ]}
>
  <div class="flex-1 min-w-0 space-y-0.5">
    <div class="flex items-center gap-2 flex-wrap">
      <p class="text-sm font-medium text-foreground">
        {command.label}
      </p>
      {#if command.local}
        <Badge variant="outline" class="rounded-md text-[10px] h-4 px-1">
          局部
        </Badge>
      {/if}
      {#if command.devOnly}
        <Badge variant="outline" class="rounded-md text-[10px] h-4 px-1">
          开发者
        </Badge>
      {/if}
    </div>
    {#if command.description}
      <p class="text-xs text-muted-foreground truncate mt-0.5">
        {command.description}
      </p>
    {/if}
  </div>

  <div class="flex items-center gap-3 shrink-0">
    {#if isRecording}
      <div class="flex items-center gap-2 animate-fade-in">
        <div
          class="flex items-center gap-2 rounded-xl border border-primary/20
                           bg-primary/5 px-3 py-1.5"
        >
          <div class="size-2 rounded-full bg-primary animate-pulse"></div>
          <span class="text-xs font-medium text-primary"> 录制中... </span>
        </div>
      </div>
    {:else}
      {#if bindings.length}
        <div class="flex items-center gap-2 flex-wrap" use:autoAnimate>
          {#each bindings as combo (combo)}
            {@const keys = parseComboForDisplay(combo)}
            <div
              class="group flex items-center gap-1 rounded-xl
                                   bg-muted/60 pl-1.5 pr-1 py-0.5
                                   transition-all duration-200 hover:bg-muted"
            >
              <div class="flex items-center gap-0.5">
                {#each keys as keyLabel, ki (ki + "-" + keyLabel)}
                  <Keycap label={keyLabel} />
                {/each}
              </div>
              <button
                type="button"
                class="flex items-center justify-center size-5 rounded-lg
                                       text-muted-foreground opacity-0 group-hover:opacity-100
                                       hover:text-destructive hover:bg-destructive/10
                                       transition-all duration-200
                                       focus-visible:opacity-100 focus-visible:ring-2
                                       focus-visible:ring-primary/40"
                onclick={() => onRemoveBinding(command.id, combo)}
                aria-label="移除此快捷键"
                title="移除此快捷键"
              >
                <IconX size={12} stroke={2} />
              </button>
            </div>
          {/each}
        </div>
      {:else}
        <span class="text-xs text-muted-foreground/60 italic"> 未设置 </span>
      {/if}

      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="rounded-xl size-8 p-0 text-muted-foreground
                       hover:text-primary transition-all duration-200"
        onclick={() => onStartRecording(command.id)}
        aria-label="添加快捷键"
        title="添加快捷键"
      >
        <IconPlus size={16} stroke={1.5} />
      </Button>
    {/if}
  </div>
</div>
