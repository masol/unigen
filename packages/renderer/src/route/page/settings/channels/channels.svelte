<!-- packages/renderer/src/route/page/settings/channels/channels.svelte -->
<script lang="ts">
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import { Separator } from "$lib/components/ui/separator";
  import { channelsStore } from "$lib/store/channel/channelsStore.svelte";
  import autoAnimate from "@formkit/auto-animate";
  import ChannelCard from "./ChannelCard.svelte";
  import ChannelLoginDialog from "./ChannelLoginDialog.svelte";
  import ChannelsEmptyState from "./ChannelsEmptyState.svelte";
  import ChannelsHeader from "./ChannelsHeader.svelte";
  import ChannelsSearchBar from "./ChannelsSearchBar.svelte";

  /**
   * 关联弹窗当前目标通道（从 `loginType` 派生）。
   * 若 `loginType` 指向一个不存在的通道（异常态），`loginChannel` 为
   * undefined，弹窗不渲染（防御性）。
   */
  const loginChannel = $derived(
    channelsStore.loginType
      ? channelsStore.items.find((i) => i.type === channelsStore.loginType)
      : undefined,
  );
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

  <!--
    关联弹窗：fixed 遮罩渲染，与 ScrollArea 相对独立。
    放在最外层确保在视口上正确覆盖；若将来出现定位异常，可挪到
    `document.body` Portal / dialogStore 中，不影响功能语义。
  -->
  {#if loginChannel}
    <ChannelLoginDialog
      type={loginChannel.type}
      channelName={loginChannel.name}
      loginMethod={loginChannel.loginMethod}
      onClose={() => channelsStore.closeLogin()}
    />
  {/if}
</div>
