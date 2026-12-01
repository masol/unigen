<!-- packages/renderer/src/lib/components/leftside/session/session.list.svelte -->
<script lang="ts">
  import type { ChatSession } from "$lib/store/local/chat.types";
  import type { TimeGroup } from "$lib/store/local/session.store.svelte";
  import { sessionStore } from "$lib/store/local/session.store.svelte";
  import autoAnimate from "@formkit/auto-animate";
  import Logger from "electron-log/renderer";
  import { onMount } from "svelte";
  import SessionEmpty from "./session.empty.svelte";
  import SessionGroup from "./session.group.svelte";
  import SessionItem from "./session.item.svelte";
  import SessionSkeleton from "./session.skeleton.svelte";

  import { location, push } from "@keenmate/svelte-spa-router";

  type VirtualListItem =
    | { type: "group"; data: TimeGroup }
    | { type: "session"; data: ChatSession };

  const flattenedItems = $derived.by((): VirtualListItem[] => {
    const items: VirtualListItem[] = [];
    for (const group of sessionStore.groupedSessions) {
      items.push({ type: "group", data: group });
      for (const session of group.sessions) {
        items.push({ type: "session", data: session });
      }
    }
    return items;
  });

  function getItemKey(item: VirtualListItem): string {
    return item.type === "group"
      ? `group-${item.data.id}`
      : `session-${item.data.id}`;
  }

  // 诊断日志：仅在关键状态变化时打点，避免刷屏。
  // 过滤关键字 "[SessionList]" 即可定位。
  let lastDiagKey = "";
  $effect(() => {
    const key = [
      sessionStore.sessions.length,
      sessionStore.filteredSessions.length,
      sessionStore.groupedSessions.length,
      flattenedItems.length,
      sessionStore.isLoadingInit,
    ].join("|");
    if (key === lastDiagKey) return;
    lastDiagKey = key;
    Logger.info("[SessionList] state", {
      sessions: sessionStore.sessions.length,
      filtered: sessionStore.filteredSessions.length,
      grouped: sessionStore.groupedSessions.length,
      flattenedItems: flattenedItems.length,
      loading: sessionStore.isLoadingInit,
    });
  });

  onMount(() => {
    if (location() !== "/") {
      push("/");
    }
  });
</script>

<div class="flex h-full min-w-0 flex-col">
  <nav class="min-w-0 flex-1 overflow-hidden">
    {#if sessionStore.isLoadingInit}
      <div class="h-full overflow-y-auto overflow-x-hidden px-3 py-3">
        <SessionSkeleton />
      </div>
    {:else if sessionStore.groupedSessions.length === 0}
      <div class="h-full overflow-y-auto overflow-x-hidden px-3 py-3">
        <SessionEmpty />
      </div>
    {:else}
      <div class="h-full min-w-0 overflow-x-hidden overflow-y-auto px-3 py-2">
        <div class="min-w-0 space-y-0.5" use:autoAnimate>
          {#each flattenedItems as item (getItemKey(item))}
            {#if item.type === "group"}
              <SessionGroup group={item.data} />
            {:else}
              <SessionItem session={item.data} />
            {/if}
          {/each}
        </div>
      </div>
    {/if}
  </nav>
</div>
