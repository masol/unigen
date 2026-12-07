<script lang="ts">
  import autoAnimate from "@formkit/auto-animate";
  import EmptyState from "./EmptyState.svelte";

  // 关键词已由父级透传;后续接入 searchRemoteProjectTypes(query) 即可。
  type Props = { query: string };
  let { query }: Props = $props();

  const trimmed = $derived(query.trim());
</script>

<div
  use:autoAnimate
  class="flex min-h-60 items-center justify-center rounded-2xl border border-dashed border-border/50 bg-card p-6 shadow-sm"
>
  <EmptyState
    title="在线项目模板即将上线"
    description={trimmed
      ? `暂时无法在线搜索「${trimmed}」,敬请期待。`
      : "届时可在此浏览并一键安装社区项目模板。"}
  />
</div>
