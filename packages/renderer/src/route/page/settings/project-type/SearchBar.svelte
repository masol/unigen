<script lang="ts">
  import { Input } from "$lib/components/ui/input";
  import { IconSearch, IconX } from "@tabler/icons-svelte";

  type Props = {
    value: string;
    placeholder?: string;
    disabled?: boolean;
    oninput?: (value: string) => void;
  };
  let {
    value = $bindable(""),
    placeholder = "搜索…",
    disabled = false,
    oninput,
  }: Props = $props();

  function clear() {
    value = "";
    oninput?.("");
  }
</script>

<div class="relative">
  <IconSearch
    size={16}
    stroke={1.5}
    class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
  />
  <Input
    bind:value
    oninput={() => oninput?.(value)}
    {placeholder}
    {disabled}
    aria-label={placeholder}
    class="h-11 rounded-xl pl-10 text-sm {value ? 'pr-10' : ''}"
  />
  {#if value}
    <button
      type="button"
      class="absolute right-2.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground transition-all duration-200 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label="清除搜索内容"
      title="清除搜索内容"
      onclick={clear}
    >
      <IconX size={14} stroke={1.5} />
    </button>
  {/if}
</div>
