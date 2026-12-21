<!-- packages/renderer/src/route/page/settings/channels/channels.svelte -->
<script lang="ts">
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import { Separator } from "$lib/components/ui/separator";
  import autoAnimate from "@formkit/auto-animate";
  import ChannelCard from "./ChannelCard.svelte";
  import ChannelsEmptyState from "./ChannelsEmptyState.svelte";
  import ChannelsHeader from "./ChannelsHeader.svelte";
  import ChannelsSearchBar from "./ChannelsSearchBar.svelte";
  import { channelsStore } from "./channelsStore.svelte";
</script>

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <ChannelsHeader />

  <div class="min-h-0 flex-1">
    <ScrollArea class="h-full">
      <div class="space-y-8 px-8 py-8 lg:px-12">
        <ChannelsSearchBar />

        <Separator />

        <div class="space-y-6" use:autoAnimate>
          {#each channelsStore.filtered as channel (channel.type)}
            <ChannelCard
              {channel}
              onToggleEnabled={(enabled) =>
                void channelsStore.setEnabled(channel.type, enabled)}
              onAgentDirCommit={(dir) =>
                void channelsStore.setAgentDir(channel.type, dir)}
              onPickProject={() => void channelsStore.pickProject(channel.type)}
            />
          {/each}

          {#if channelsStore.isFiltering && channelsStore.filtered.length === 0}
            <ChannelsEmptyState
              onAction={() => channelsStore.clearAllFilters()}
            />
          {/if}
        </div>
      </div>

      <div class="h-8"></div>
    </ScrollArea>
  </div>
</div>
