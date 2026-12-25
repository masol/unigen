<!-- Message.svelte（全文） -->
<script module lang="ts">
  import { setCodeHighlighter } from "@humanspeak/svelte-markdown/extensions/highlight";
  import { createTanstackHighlighter } from "@humanspeak/svelte-markdown/extensions/tanstack-highlight";
  import CodeBlock from "./ext/CodeBlock.svelte";

  // 从 TanStack 官方子路径导入语言定义对象（LanguageDefinition）
  import { c } from "@tanstack/highlight/languages/c";
  import { cpp } from "@tanstack/highlight/languages/cpp";
  import { csharp } from "@tanstack/highlight/languages/csharp";
  import { css } from "@tanstack/highlight/languages/css";
  import { diff } from "@tanstack/highlight/languages/diff";
  import { dockerfile } from "@tanstack/highlight/languages/dockerfile";
  import { go } from "@tanstack/highlight/languages/go";
  import { graphql } from "@tanstack/highlight/languages/graphql";
  import { html } from "@tanstack/highlight/languages/html";
  import { http } from "@tanstack/highlight/languages/http";
  import { ini } from "@tanstack/highlight/languages/ini";
  import { java } from "@tanstack/highlight/languages/java";
  import { js } from "@tanstack/highlight/languages/js";
  import { json } from "@tanstack/highlight/languages/json";
  import { jsx } from "@tanstack/highlight/languages/jsx";
  import { markdown } from "@tanstack/highlight/languages/markdown";
  import { php } from "@tanstack/highlight/languages/php";
  import { plaintext } from "@tanstack/highlight/languages/plaintext";
  import { python } from "@tanstack/highlight/languages/python";
  import { shell } from "@tanstack/highlight/languages/shell"; // bash 的替代
  import { sql } from "@tanstack/highlight/languages/sql";
  import { svelte } from "@tanstack/highlight/languages/svelte";
  import { toml } from "@tanstack/highlight/languages/toml";
  import { ts } from "@tanstack/highlight/languages/ts";
  import { tsx } from "@tanstack/highlight/languages/tsx";
  import { vue } from "@tanstack/highlight/languages/vue";
  import { yaml } from "@tanstack/highlight/languages/yaml";

  // TanStack 高亮引擎是同步的，SSR 安全，无需 window 守卫。
  setCodeHighlighter(
    createTanstackHighlighter({
      languages: [
        c,
        cpp,
        csharp,
        css,
        diff,
        dockerfile,
        go,
        graphql,
        html,
        http,
        ini,
        java,
        js,
        json,
        jsx,
        markdown,
        php,
        plaintext,
        python,
        shell,
        sql,
        svelte,
        toml,
        ts,
        tsx,
        vue,
        yaml,
      ],
    }),
  );

  const baseProse = [
    "[&_code]:break-words",
    "[&_pre]:w-full [&_pre]:min-w-0 [&_pre]:overflow-x-auto",
    "[&_pre]:text-[length:var(--md-code-size,13px)]",
    "[&_pre_code]:whitespace-pre",
    "[&_a]:underline [&_a]:underline-offset-2",
    "[&_hr]:border-border/60",
    "[&_th]:border-border/60 [&_td]:border-border/40",
  ].join(" ");

  const normalProse = [
    baseProse,
    "text-foreground",
    "[&_p]:text-foreground [&_li]:text-foreground",
    "[&_strong]:text-foreground [&_em]:text-foreground",
    "[&_h1]:text-foreground [&_h2]:text-foreground [&_h3]:text-foreground",
    "[&_h4]:text-foreground [&_h5]:text-foreground [&_h6]:text-foreground",
    "[&_th]:text-foreground [&_td]:text-foreground",
    "[&_a]:text-primary",
    "[&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:text-foreground [&_:not(pre)>code]:font-medium",
    "[&_pre]:bg-muted [&_pre]:text-foreground",
    "[&_blockquote]:border-border [&_blockquote]:text-muted-foreground",
  ].join(" ");

  const errorProse = [
    baseProse,
    "text-destructive",
    "[&_p]:text-destructive [&_li]:text-destructive",
    "[&_strong]:text-destructive [&_em]:text-destructive",
    "[&_h1]:text-destructive [&_h2]:text-destructive [&_h3]:text-destructive",
    "[&_h4]:text-destructive [&_h5]:text-destructive [&_h6]:text-destructive",
    "[&_th]:text-destructive [&_td]:text-destructive",
    "[&_a]:text-destructive",
    "[&_:not(pre)>code]:bg-destructive/10 [&_:not(pre)>code]:text-destructive",
    "[&_pre]:bg-destructive/10 [&_pre]:text-destructive",
    "[&_blockquote]:border-destructive/40 [&_blockquote]:text-destructive/90",
  ].join(" ");
</script>

<script lang="ts">
  import type {
    MarkdownMessage,
    MarkdownRenderers,
    MarkdownStreamingState,
  } from "$lib/components/markdown/type";
  import { MARKDOWN_STREAMING_KEY } from "$lib/components/markdown/type";
  import { configStore } from "$lib/store/config.svelte";
  import type { MarkdownFontFamily } from "@app/main/types";
  import SvelteMarkdown, {
    Html,
    type HtmlRenderers,
  } from "@humanspeak/svelte-markdown";
  import {
    KatexRenderer,
    markedKatex,
  } from "@humanspeak/svelte-markdown/extensions/katex";
  import Logger from "electron-log/renderer";
  import { setContext } from "svelte";
  import Link from "./ext/Link.svelte";
  import Media from "./ext/Media.svelte";
  import Thinking from "./ext/Thinking.svelte";

  let {
    message,
    isError,
    streaming = false,
    renderers: renderersProp = {},
  }: {
    message: MarkdownMessage;
    isError?: boolean;
    /**
     * 整条消息是否仍在流式输出。
     * 注意：这是**文档级**上界，不代表每个 code block 的完成状态；
     * CodeBlock 会结合本块围栏是否闭合来判断，不直接使用这个布尔。
     */
    streaming?: boolean;
    renderers?: MarkdownRenderers;
  } = $props();

  // ── 双击选区边界（引用 / 行内代码） ───────────────────────
  // 目标：双击文件名时，以最近的引号或 <code> 元素为边界，
  // 而不是让浏览器把整行/整个块都选中。
  let rootEl: HTMLDivElement;

  /**
   * 兼容 Chrome/Safari 的 caretRangeFromPoint 与 Firefox 的
   * caretPositionFromPoint，返回点击位置的折叠 Range（插入点）。
   */
  function getCaretRangeFromPoint(x: number, y: number): Range | null {
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
    };
    if (typeof doc.caretRangeFromPoint === "function") {
      return doc.caretRangeFromPoint(x, y);
    }
    if (typeof doc.caretPositionFromPoint === "function") {
      const pos = doc.caretPositionFromPoint(x, y);
      if (pos) {
        const range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
        return range;
      }
    }
    return null;
  }

  /**
   * 在文本节点内从 offset 向左扫描，找到最近的引号字符。
   * 只扫描当前文本节点，不跨节点——跨节点的引号配对极少见，
   * 且跨节点容易引入选区方向/顺序的边界问题，故不处理。
   */
  function scanLeftInText(
    node: Node,
    offset: number,
  ): { node: Text; offset: number; quote: string } | null {
    if (node.nodeType !== Node.TEXT_NODE) return null;
    const text = node.textContent ?? "";
    const start = Math.min(offset, text.length) - 1;
    for (let i = start; i >= 0; i--) {
      const ch = text[i];
      if (ch === "'" || ch === '"' || ch === "`") {
        return { node: node as Text, offset: i, quote: ch };
      }
    }
    return null;
  }

  /** 对称：从 offset 向右扫描最近的引号字符。 */
  function scanRightInText(
    node: Node,
    offset: number,
  ): { node: Text; offset: number; quote: string } | null {
    if (node.nodeType !== Node.TEXT_NODE) return null;
    const text = node.textContent ?? "";
    const start = Math.max(offset, 0);
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (ch === "'" || ch === '"' || ch === "`") {
        return { node: node as Text, offset: i, quote: ch };
      }
    }
    return null;
  }

  /**
   * 双击处理：
   * 1) 点击在 <code> 内（Markdown 反引号渲染结果）→ 选中整个 code 内容；
   * 2) 否则在点击位置左右扫描同类引号，找到一对 → 选中引号之间的内容；
   * 3) 都不满足 → 不调用 preventDefault，保持浏览器默认选区不变。
   *
   * 用 caretRangeFromPoint 而非 selection.getRangeAt(0)：
   * 即使浏览器默认已经把整行选中，我们仍以「实际点击位置」为准，
   * 从而能把选区精确收拢到引号/代码边界内。
   */
  function handleDblClick(event: MouseEvent) {
    if (!rootEl) return;

    const caretRange = getCaretRangeFromPoint(event.clientX, event.clientY);
    if (!caretRange) return;
    if (!rootEl.contains(caretRange.startContainer)) return;

    const selection = window.getSelection();
    if (!selection) return;

    const startNode = caretRange.startContainer;
    const startOffset = caretRange.startOffset;

    // 1) <code> 元素：选中整个 code 内容（不含 code 标签本身）
    const startElement =
      startNode instanceof Element ? startNode : startNode.parentElement;
    const codeEl = startElement?.closest("code");
    if (codeEl && rootEl.contains(codeEl)) {
      const newRange = document.createRange();
      newRange.selectNodeContents(codeEl);
      selection.removeAllRanges();
      selection.addRange(newRange);
      event.preventDefault();
      return;
    }

    // 2) 引号扫描：从点击位置向左/右找一对同类引号
    const left = scanLeftInText(startNode, startOffset);
    const right = scanRightInText(startNode, startOffset);
    if (
      left &&
      right &&
      left.node === right.node &&
      left.quote === right.quote &&
      // 中间至少有一个字符，避免 '' / "" 这类空引号对
      left.offset + 1 < right.offset
    ) {
      const newRange = document.createRange();
      newRange.setStart(left.node, left.offset + 1);
      newRange.setEnd(right.node, right.offset);
      selection.removeAllRanges();
      selection.addRange(newRange);
      event.preventDefault();
    }
  }

  // ── 流式状态注入 ─────────────────────────────────────────
  // 通过 Svelte Context 把"文档级流式"注入给所有 ext 渲染器（尤其是 CodeBlock）。
  // 用 $state 包裹保证下游（getContext 后）在变更时响应更新。
  //
  // 语义：这里只放 `documentStreaming` 一个字段。它只表示"整条消息是否还在流"，
  // 作为下游"本块是否已完成"推导的**上界**；下游不应直接据此禁用/开放复制，
  // 而是结合本块围栏是否闭合综合判断（详见 MarkdownStreamingState 注释）。
  const streamingState: MarkdownStreamingState = $state({
    documentStreaming: false,
  });
  setContext(MARKDOWN_STREAMING_KEY, streamingState);
  $effect(() => {
    streamingState.documentStreaming = streaming;
  });

  let error = $derived(isError ?? message.isError ?? false);
  let proseClass = $derived(error ? errorProse : normalProse);

  let renderers = $derived<MarkdownRenderers>({
    link: Link,
    image: Media,
    //@ts-expect-error Katex 类型未导出，保留原写法
    inlineKatex: KatexRenderer,
    blockKatex: KatexRenderer,
    code: CodeBlock, //HighlightedCode,
    ...renderersProp,
    html: {
      ...Html,
      thinking: Thinking,
      ...(renderersProp.html ?? {}),
    } satisfies HtmlRenderers,
  });

  let extensions = [markedKatex({ singleDollarInline: true })];

  // ── Markdown 外观（来自 configStore） ─────────────────────
  // 字体栈集中在此处映射：schema 仅存语义 key，方便将来切换
  const FONT_STACKS: Record<MarkdownFontFamily, string> = {
    system:
      "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', 'Noto Sans SC', 'Noto Sans', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei', 'Noto Color Emoji', 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol', sans-serif",
    sans: "'Inter', 'Source Sans Pro', 'Noto Sans SC', 'Noto Sans', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei', system-ui, sans-serif",
    serif:
      "'Source Serif Pro', 'Source Serif 4', 'Noto Serif SC', Georgia, 'Songti SC', 'SimSun', 'Times New Roman', serif",
  };

  let fontFamily = $derived(
    FONT_STACKS[configStore.markdownFontFamily] ?? FONT_STACKS.system,
  );
  let fontSize = $derived(
    configStore.markdownFontSize > 0 ? configStore.markdownFontSize : 15,
  );
  let lineHeight = $derived(
    configStore.markdownLineHeight > 0 ? configStore.markdownLineHeight : 1.7,
  );
  let codeSize = $derived(
    configStore.markdownCodeFontSize > 0
      ? configStore.markdownCodeFontSize
      : 13,
  );
  let maxWidth = $derived(configStore.markdownMaxWidth);

  // ── 渲染模式状态机 ─────────────────────────────────────────
  // 病因：svelte-markdown 内部对 raw HTML token 走 `{...attrs}` 展开；
  // 若 token 里解析出的 attribute name 是 `=`（典型触发：markdown 源码中
  // 夹了 `<div =...>` 之类畸形 HTML），浏览器会以
  //   InvalidCharacterError: Failed to execute 'setAttribute': '=' ...
  // 打断 Svelte 5 的 effect flush，整棵 markdown 树无法渲染。
  //
  // 三态：
  //   · "normal"  —— 正常渲染 message.content；
  //   · "escaped" —— 用 escapeHtmlTags 转义源码中的 `<tag>` 后重试
  //                  （UI 显示**黄色**警示：部分 HTML 已转义为文本）；
  //   · "pre"     —— <pre> 纯文本兜底
  //                  （UI 显示**红色**警示：渲染出错，已降级）。
  //
  // 状态切换：由 svelte:boundary 的 onerror 同步触发，`{#key mode}` 让
  // boundary 在 mode 变化时重建，新 boundary 从新分支开始渲染。
  // 收敛性：normal → escaped → pre；pre 只输出 <pre>，不再触发 onerror。
  //
  // 重置时机：message.content 变化 且 streaming 为 false 时，回到 normal
  // （原错误可能不存在于新内容）。**streaming 期间不重置** —— content
  // 每帧变化时会反复「normal 崩 → escaped → content 又变 → 重置 normal
  // → 再崩」，形成可见的闪缩。
  let mode = $state<"normal" | "escaped" | "pre">("normal");
  let lastContent = "";

  $effect(() => {
    if (streaming) return;
    if (message.content !== lastContent) {
      lastContent = message.content;
      mode = "normal";
    }
  });

  function handleBoundaryError(err: unknown): void {
    if (mode === "normal") {
      Logger.error(
        "[MarkdownView] primary render failed, trying escaped:",
        err,
      );
      mode = "escaped";
    } else if (mode === "escaped") {
      Logger.error(
        "[MarkdownView] escaped render failed, falling back to pre:",
        err,
      );
      mode = "pre";
    } else {
      // pre 分支只输出 <pre>，理论不再抛错；此处仅作防御性记录。
      Logger.error("[MarkdownView] unexpected error in pre mode:", err);
    }
  }

  /**
   * 将 markdown 源码中 non-code 部分的 `<tag>` / `</tag>` 转义为 `&lt;...`，
   * 让 svelte-markdown 不再把它们当 raw HTML token 解析。
   *
   * 约束：
   *   - 保留 fenced code block（``` 或 ~~~ 开头，独立闭合）内的原始字符，
   *     否则代码块里的 `<` 会错误显示为 `&lt;`；
   *   - inline code（`...`）暂不跳过 —— 极少数场景（inline code 内包含
   *     `<` 且正好落在内容里）会显示为 `&lt;`，属于可接受的降级；
   *   - 只转义 `<` 后面紧跟 `/` 或字母（真正的 tag 开头）情形；纯文本里的
   *     `<`（例如 `a < b`、`<-`）保持原样。
   */
  function escapeHtmlTags(source: string): string {
    const lines = (source ?? "").split("\n");
    const out: string[] = [];
    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;

    for (const line of lines) {
      if (!inFence) {
        const m = line.match(/^(\s*)(`{3,}|~{3,})/);
        if (m && m[2]) {
          inFence = true;
          fenceChar = m[2].charAt(0);
          fenceLen = m[2].length;
          out.push(line);
          continue;
        }
        // 转义真实 tag 开头；不动 `a < b` 这类纯文本。
        out.push(line.replace(/<(?=[a-zA-Z/])/g, "&lt;"));
      } else {
        out.push(line);
        // 关闭围栏判定：整行只由同一 fence 字符组成，且长度 ≥ 起始长度。
        const trimmed = line.trim();
        if (
          trimmed.length >= fenceLen &&
          trimmed.charAt(0) === fenceChar &&
          trimmed === fenceChar.repeat(trimmed.length)
        ) {
          inFence = false;
        }
      }
    }

    return out.join("\n");
  }

  // escaped 分支单独缓存 —— 避免每次渲染都对整段 content 重跑转义。
  let escapedContent = $derived(escapeHtmlTags(message.content));
</script>

<div
  bind:this={rootEl}
  role="button"
  tabindex="-1"
  ondblclick={handleDblClick}
  class={[
    "prose prose-sm w-full min-w-0 max-w-none wrap-break-word select-text",
    proseClass,
  ]}
  style:font-family={fontFamily}
  style:font-size={`${fontSize}px`}
  style:line-height={lineHeight}
  style:max-width={maxWidth > 0 ? `${maxWidth}px` : "none"}
  style:--md-code-size={`${codeSize}px`}
>
  <!--
    三态渲染 + 状态机：
      · normal   → 原样渲染 message.content；
      · escaped  → 黄色警示 + escaped 源码（.HTML 被转义为文本，但结构保留）；
      · pre      → 红色警示 + <pre> 纯文本。
    外层 #key 强制 boundary 在 mode 切换时重建：
      mode 变化时，`<svelte:boundary>` 连同其下所有内容一起销毁并新建，
      新 boundary 直接进入 mode 对应的分支，不会残留在 failed 状态。
    failed snippet 只作为占位（onerror 已同步切换 mode），避免错误继续向上冒泡。
  -->
  {#key mode}
    <svelte:boundary onerror={handleBoundaryError}>
      {#if mode === "normal"}
        <SvelteMarkdown
          source={message.content}
          {renderers}
          {extensions}
          {streaming}
        />
      {:else if mode === "escaped"}
        <div
          role="status"
          class="mb-2 rounded-md border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs leading-relaxed text-amber-700 dark:text-amber-300"
        >
          部分 HTML 已转义为文本。内容准确，可复制。
        </div>
        <SvelteMarkdown
          source={escapedContent}
          {renderers}
          {extensions}
          {streaming}
        />
      {:else}
        <div class="space-y-2">
          <div
            role="alert"
            class="rounded-md border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-destructive"
          >
            渲染出错，已降级。内容准确，可复制。
          </div>
          <pre
            class="whitespace-pre-wrap wrap-break-word rounded-md border border-border/40 bg-muted/30 p-3 font-mono text-xs leading-relaxed text-foreground select-text">{message.content}</pre>
        </div>
      {/if}
      {#snippet failed()}
        <!--
          占位：真正的降级动作已由 onerror 里的 mode 切换 + 外层 #key 重建完成。
          这里必须给一个 failed snippet 才能让 boundary "消费"错误、不向上冒泡。
        -->
      {/snippet}
    </svelte:boundary>
  {/key}
  {#if streaming && !error}
    <span
      class="ml-0.5 inline-block h-4 w-0.5 translate-y-0.5 animate-pulse bg-primary align-middle"
      aria-hidden="true"
    ></span>
  {/if}
</div>
