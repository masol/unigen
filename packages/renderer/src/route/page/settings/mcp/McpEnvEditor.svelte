<!-- packages/renderer/src/route/page/settings/mcp/McpEnvEditor.svelte -->
<!--
  环境变量编辑器：一行一个键值对，支持动态增删。

  - 使用 $bindable 与父组件共享 envPairs 数组（父组件 mutation 即可同步）；
  - 与 envPairsToRecord / envRecordToPairs 配对，供父组件在提交时序列化/反序列化；
  - 不包含外层折叠逻辑，由 MCPServerConfigDialog 按传输协议决定展示位置与标题。
-->
<script module lang="ts">
  export type EnvPair = { id: string; key: string; value: string };

  /** 把 { key, value } 数组序列化为 env Record，空 key 会被丢弃。 */
  export function envPairsToRecord(pairs: EnvPair[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const pair of pairs) {
      const key = pair.key.trim();
      if (!key) continue;
      out[key] = pair.value;
    }
    return out;
  }

  /** 把 env Record 转换为可编辑的 EnvPair[]，保持原有顺序。 */
  export function envRecordToPairs(
    env: Record<string, string> | undefined,
    makeId: () => string,
  ): EnvPair[] {
    if (!env) return [];
    return Object.entries(env).map(([key, value]) => ({
      id: makeId(),
      key,
      value,
    }));
  }
</script>

<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import autoAnimate from "@formkit/auto-animate";
  import { IconPlus, IconTrash } from "@tabler/icons-svelte";

  let {
    envPairs = $bindable<EnvPair[]>([]),
  }: {
    envPairs?: EnvPair[];
  } = $props();

  function addEnv() {
    envPairs.push({ id: crypto.randomUUID(), key: "", value: "" });
  }

  function removeEnv(idx: number) {
    envPairs.splice(idx, 1);
  }
</script>

<div class="space-y-2">
  <div class="flex items-center justify-between">
    <span class="text-xs text-muted-foreground">环境变量键值对</span>
    <Button
      type="button"
      variant="outline"
      size="sm"
      class="gap-1.5 rounded-lg text-xs"
      onclick={addEnv}
    >
      <IconPlus size={12} stroke={1.5} />
      添加
    </Button>
  </div>

  <div class="space-y-2" use:autoAnimate>
    {#each envPairs as pair, idx (pair.id)}
      <div class="flex items-center gap-2">
        <Input
          bind:value={pair.key}
          placeholder="变量名"
          class="min-w-0 flex-1 rounded-lg font-mono text-xs"
        />
        <Input
          bind:value={pair.value}
          placeholder="值"
          class="min-w-0 flex-2 rounded-lg font-mono text-xs"
        />
        <button
          type="button"
          aria-label="删除环境变量"
          class="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-all duration-200 hover:bg-destructive/10 hover:text-destructive"
          onclick={() => removeEnv(idx)}
        >
          <IconTrash size={14} stroke={1.5} />
        </button>
      </div>
    {/each}

    {#if envPairs.length === 0}
      <p
        class="rounded-lg border border-dashed border-border/50 py-3 text-center text-xs text-muted-foreground"
      >
        无环境变量
      </p>
    {/if}
  </div>
</div>
