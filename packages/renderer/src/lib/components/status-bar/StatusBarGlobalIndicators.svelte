<!-- packages/renderer/src/lib/components/status-bar/StatusBarGlobalIndicators.svelte -->
<script lang="ts">
  import DiagnosticsPopover from "$lib/components/diagnostics/DiagnosticsPopover.svelte";
  import ChannelRunningIndicator from "./ChannelRunningIndicator.svelte";
  import IndexStatusIndicator from "./IndexStatusIndicator.svelte";
  import McpProcessStatusIndicator from "./McpProcessStatusIndicator.svelte";
  import McpServiceStatusIndicator from "./McpServiceStatusIndicator.svelte";

  interface Props {
    appVersion: string;
  }

  let { appVersion }: Props = $props();

  const versionText = $derived(appVersion ? `v${appVersion}` : "");
</script>

<div class="flex shrink-0 items-center gap-1.5">
  {#if versionText}
    <span class="font-mono text-[11px] text-muted-foreground/60">
      {versionText}
    </span>
  {/if}

  <IndexStatusIndicator />

  <div class="min-w-0 shrink-0">
    <DiagnosticsPopover />
  </div>

  <McpServiceStatusIndicator />
  <McpProcessStatusIndicator />

  <ChannelRunningIndicator />
</div>
