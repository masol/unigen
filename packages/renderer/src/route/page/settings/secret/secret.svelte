<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import SecretCard from "./SecretCard.svelte";
  import SecretEmptyState from "./SecretEmptyState.svelte";
  import SecretHeader from "./SecretHeader.svelte";
  import SecretToolbar from "./SecretToolbar.svelte";
  import { SECRET_FIELD_LABELS, type SecretGroup } from "./secretKeys";
  import { secretStore } from "./secretStore.svelte";

  const totalCount = $derived(secretStore.groups.length);
  const visibleCount = $derived(secretStore.filteredGroups.length);

  onMount(() => {
    void secretStore.load();
  });

  async function handleRemove(group: SecretGroup) {
    const fields = group.fields
      .map((field) => SECRET_FIELD_LABELS[field])
      .join("、");
    const suffix = fields ? `（${fields}）` : "";

    const confirmed = await confirmStore.request({
      title: "删除密钥",
      message: `确定删除「${group.label}」的 ${group.rawKeys.length} 个密钥${suffix}吗？此操作不可恢复。`,
      variant: "question",
    });

    if (!confirmed) return;

    if (await secretStore.remove(group)) {
      toast.success("密钥已删除");
    } else {
      toast.error(secretStore.error || "密钥删除失败");
    }
  }
</script>

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <SecretHeader
    loading={secretStore.loading}
    onRefresh={() => void secretStore.load()}
  />

  <div class="min-h-0 flex-1 overflow-y-auto">
    <div class="space-y-8 px-8 py-8 lg:px-12">
      {#if totalCount > 0}
        <SecretToolbar
          {totalCount}
          {visibleCount}
          bind:query={secretStore.query}
        />
      {/if}

      {#if secretStore.error}
        <div
          role="alert"
          class="flex animate-fade-in flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-xs text-destructive"
        >
          <span class="min-w-0 wrap-break-word">{secretStore.error}</span>
          <Button
            variant="outline"
            size="sm"
            class="rounded-xl text-xs"
            onclick={() => void secretStore.load()}
          >
            重试
          </Button>
        </div>
      {/if}

      {#if secretStore.loading && totalCount === 0}
        <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {#each Array(8) as _, index (index)}
            <Skeleton class="h-36 rounded-2xl" />
          {/each}
        </div>
      {:else if totalCount === 0}
        {#if !secretStore.error}
          <SecretEmptyState
            variant="empty"
            onRefresh={() => void secretStore.load()}
          />
        {/if}
      {:else if visibleCount === 0}
        <SecretEmptyState
          variant="filtered"
          onClear={() => (secretStore.query = "")}
        />
      {:else}
        <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {#each secretStore.filteredGroups as group (group.id)}
            <SecretCard
              {group}
              removing={secretStore.isRemoving(group.id)}
              onRemove={() => void handleRemove(group)}
            />
          {/each}
        </div>
      {/if}

      <div class="h-8"></div>
    </div>
  </div>
</div>
