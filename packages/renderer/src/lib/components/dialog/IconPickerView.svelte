<!-- packages/renderer/src/lib/components/dialog/IconPickerView.svelte -->
<script lang="ts">
  import {
    RuntimeIcon,
    TABLER_ICON_NAMES,
    loadTwemojiNames,
  } from "$lib/components/runtimeicon";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import {
    IconArrowLeft,
    IconCheck,
    IconLoader2,
    IconSearch,
    IconX,
  } from "@tabler/icons-svelte";

  type Props = {
    /** 当前选中图标名（可为空） */
    selected?: string;
    /** 点击某个图标时回调；通常调用方在此处顺便关闭视图 */
    onSelect: (name: string) => void;
    /** 返回入口（关闭图标选择视图） */
    onBack: () => void;
  };
  let { selected = "", onSelect, onBack }: Props = $props();

  const MAX_VISIBLE = 300;
  type Tab = "icons" | "emoji";

  let tab = $state<Tab>(selected.startsWith("twemoji:") ? "emoji" : "icons");
  let query = $state("");

  let emojiNames = $state<string[]>([]);
  let emojiLoading = $state(false);
  let emojiLoaded = $state(false);
  let emojiFailed = $state(false);

  const source = $derived(tab === "icons" ? TABLER_ICON_NAMES : emojiNames);
  const matched = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q ? source.filter((n) => n.toLowerCase().includes(q)) : source;
  });
  const filtered = $derived(matched.slice(0, MAX_VISIBLE));

  async function loadEmoji() {
    if (emojiLoaded || emojiLoading || emojiFailed) return;
    emojiLoading = true;
    try {
      emojiNames = await loadTwemojiNames();
      emojiLoaded = true;
    } catch {
      emojiFailed = true;
    } finally {
      emojiLoading = false;
    }
  }

  $effect(() => {
    if (tab === "emoji") {
      void loadEmoji();
    }
  });

  function labelOf(name: string) {
    return tab === "emoji"
      ? name.replace(/^twemoji:/, "")
      : name.replace(/^Icon/, "");
  }
</script>

<div class="flex flex-col gap-4">
  <div class="flex items-center gap-2">
    <Button
      variant="ghost"
      size="sm"
      class="gap-1 rounded-lg text-muted-foreground hover:text-foreground"
      onclick={onBack}
    >
      <IconArrowLeft size={16} stroke={1.5} />
      返回
    </Button>
    <p class="text-sm font-medium text-foreground">选择图标</p>
  </div>

  <div
    class="flex gap-1 rounded-xl bg-muted/60 p-1"
    role="tablist"
    aria-label="图标类型"
  >
    <button
      type="button"
      role="tab"
      aria-selected={tab === "icons"}
      onclick={() => (tab = "icons")}
      class={[
        "flex-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
        tab === "icons"
          ? "bg-background text-foreground shadow-sm"
          : "text-muted-foreground hover:text-foreground",
      ].join(" ")}
    >
      图标
    </button>
    <button
      type="button"
      role="tab"
      aria-selected={tab === "emoji"}
      onclick={() => (tab = "emoji")}
      class={[
        "flex-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
        tab === "emoji"
          ? "bg-background text-foreground shadow-sm"
          : "text-muted-foreground hover:text-foreground",
      ].join(" ")}
    >
      Emoji
    </button>
  </div>

  <div class="relative">
    <IconSearch
      size={16}
      stroke={1.5}
      class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
    />
    <Input
      bind:value={query}
      placeholder={tab === "icons"
        ? "搜索图标，如 home、robot…"
        : "搜索 Emoji，如 fire、heart…"}
      class="h-10 rounded-xl border-border/50 pl-9 pr-9 text-sm"
    />
    {#if query}
      <button
        type="button"
        onclick={() => (query = "")}
        class="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors duration-200 hover:text-foreground"
        aria-label="清除搜索"
      >
        <IconX size={16} stroke={1.5} />
      </button>
    {/if}
  </div>

  <div class="max-h-96 overflow-y-auto pr-1">
    {#if tab === "emoji" && emojiLoading}
      <div
        class="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground"
      >
        <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        加载 Emoji…
      </div>
    {:else if tab === "emoji" && emojiFailed}
      <p class="py-12 text-center text-sm text-muted-foreground">
        Emoji 加载失败
      </p>
    {:else if filtered.length === 0}
      <p class="py-12 text-center text-sm text-muted-foreground">
        没有匹配的{tab === "icons" ? "图标" : " Emoji"}
      </p>
    {:else}
      <div class="grid grid-cols-6 gap-2 sm:grid-cols-8">
        {#each filtered as name (name)}
          <button
            type="button"
            onclick={() => onSelect(name)}
            title={name}
            aria-label={labelOf(name)}
            class={[
              "group relative flex aspect-square items-center justify-center rounded-xl border bg-background transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected === name
                ? "border-primary text-primary"
                : "border-border/50 text-foreground",
            ].join(" ")}
          >
            <RuntimeIcon {name} size={18} />
            {#if selected === name}
              <span
                class="absolute right-0.5 top-0.5 rounded-full bg-primary p-0.5 text-primary-foreground"
              >
                <IconCheck size={8} stroke={3} />
              </span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  </div>

  <p class="text-xs text-muted-foreground">
    {#if tab === "emoji" && emojiLoading}
      正在加载…
    {:else if tab === "emoji" && emojiFailed}
      Emoji 加载失败
    {:else}
      共 {matched.length} 个
    {/if}
  </p>
</div>
