<!-- 外链判定：以 origin 为准，内链/锚点/特殊协议不加 target -->
<script lang="ts">
  import { confirmStore } from "$lib/store/ui/confirm.svelte.js";
  import { safeApi } from "$lib/utils/api";
  import { IconExternalLink } from "@tabler/icons-svelte";
  import type { Snippet } from "svelte";

  let {
    href = "",
    title = undefined,
    children,
  }: { href?: string; title?: string; children?: Snippet } = $props();

  type LinkAnalysis = {
    external: boolean;
    dangerous: boolean;
    url: URL | null;
  };

  const internal: LinkAnalysis = {
    external: false,
    dangerous: false,
    url: null,
  };

  // 明确按「站内」处理的协议，其余协议以 origin 是否一致来判断。
  // mailto:/tel:/data: —— data: 可能内嵌 HTML，交由 markdown 渲染层做白名单。
  const INTERNAL_PROTOCOLS: ReadonlySet<string> = new Set([
    "mailto:",
    "tel:",
    "data:",
  ]);

  // WHATWG URL 解析器在解析阶段就会剥离 tab / 换行，
  // `java\tscript:`、`JAVA\nSCRIPT:` 等混淆形式都会被归一为 `javascript:`。
  const DANGEROUS_PROTOCOLS: ReadonlySet<string> = new Set([
    "javascript:",
    "vbscript:",
  ]);

  let analysis: LinkAnalysis = $derived.by(() => {
    if (!href) return internal;
    // SSR 安全：无 window 时按内链处理，也避免 baseURL 解析出错。
    if (typeof window === "undefined") return internal;

    let url: URL;
    try {
      url = new URL(href, window.location.origin);
    } catch {
      return internal;
    }

    if (DANGEROUS_PROTOCOLS.has(url.protocol)) {
      return { external: false, dangerous: true, url };
    }

    if (INTERNAL_PROTOCOLS.has(url.protocol)) {
      return { ...internal, url };
    }

    return {
      external: url.origin !== window.location.origin,
      dangerous: false,
      url,
    };
  });

  let opening = false;

  async function openExternal(url: string) {
    const result = await safeApi().system.openExternal({ url });
    if (result === null) return;
  }

  async function handleExternalActivation() {
    if (opening) return;
    opening = true;
    try {
      const target = analysis.url?.href ?? href;
      const host = analysis.url?.host || target;

      const confirmed = await confirmStore.request({
        title: "即将离开 UniGen",
        linefeed: true,
        message:
          `你即将在系统浏览器中打开一个外部网站：\n\n` +
          `${host}\n\n` +
          `外部链接的内容不受 UniGen 控制，请确认链接来源可信后再继续。`,
        markdown: false,
        variant: "warning",
        size: "xl2",
        confirmLabel: "在浏览器中打开",
        cancelLabel: "取消",
      });
      if (!confirmed) return;

      await openExternal(target);
    } finally {
      opening = false;
    }
  }

  function handleActivate(event: MouseEvent) {
    if (!analysis.external) return;
    // 仅接管中键的 auxclick，避免干扰右键菜单。
    if (event.type === "auxclick" && event.button !== 1) return;
    // 必须在同步阶段阻止默认行为，异步确认后不再触发导航。
    event.preventDefault();
    void handleExternalActivation();
  }
</script>

<a
  href={analysis.dangerous ? undefined : href}
  {title}
  onclick={handleActivate}
  onauxclick={handleActivate}
  class="inline-flex items-center gap-0.5 transition-colors hover:opacity-80"
>
  {#if children}{@render children()}{/if}
  {#if analysis.external}
    <IconExternalLink size={13} stroke={1.5} class="mb-0.5" />
    <span class="sr-only">(在浏览器中打开)</span>
  {/if}
</a>
