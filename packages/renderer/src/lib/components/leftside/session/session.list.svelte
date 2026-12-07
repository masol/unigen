<!-- packages/renderer/src/lib/components/leftside/session/session.list.svelte -->
<script lang="ts">
  import { sessionStore } from "$lib/store/local/session.store.svelte";
  import autoAnimate from "@formkit/auto-animate";
  import { onMount } from "svelte";
  import SessionEmpty from "./session.empty.svelte";
  import SessionGroup from "./session.group.svelte";
  import SessionItem from "./session.item.svelte";
  import SessionSkeleton from "./session.skeleton.svelte";

  import { location, push } from "@keenmate/svelte-spa-router";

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
        <div class="min-w-0 space-y-0.5">
          {#each sessionStore.groupedSessions as group (group.id)}
            <SessionGroup {group} />
            {#if !sessionStore.isGroupCollapsed(group.id)}
              <!--
                autoAnimate 只挂在「单组会话容器」上，而不是整个拍平后的大容器：
                  - 分组折叠/展开时，本容器随 {#if} 整体增删，
                    不进入 autoAnimate 的 enter/exit 动画路径，
                    避免 100+ 条目一次性折叠时产生的滚动条抖动
                    （原注释中记录的主要问题）；
                  - 组内增删会话、跨组迁移仍在各自容器内平滑过渡，
                    保住了用户最常感知的加/删动画。
              -->
              <div class="space-y-0.5" use:autoAnimate>
                {#each group.sessions as session (session.id)}
                  <SessionItem {session} />
                {/each}
              </div>
            {/if}
          {/each}
        </div>
      </div>
    {/if}
  </nav>
</div>
