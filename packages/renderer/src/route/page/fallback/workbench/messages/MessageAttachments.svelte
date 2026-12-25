<!-- 用户消息附件清单 · 极简 chip（icon + 扩展名）· 单击打开 · 悬停浮出完整路径 -->
<script lang="ts">
  import * as Tooltip from "$lib/components/ui/tooltip";
  import { safeApi } from "$lib/utils/api";
  import { IconFile } from "@tabler/icons-svelte";

  let { files = [] }: { files?: string[] } = $props();

  function basename(path: string): string {
    const parts = path.split(/[\\/]/);
    return parts[parts.length - 1] || path;
  }

  function extname(path: string): string {
    const base = basename(path);
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || dot === base.length - 1) return "FILE";
    return base
      .slice(dot + 1)
      .toUpperCase()
      .slice(0, 4);
  }

  // 单击打开本地文件；调用后即忘（与 AttachmentMenu 行为一致）
  function openFile(path: string) {
    void safeApi().system.openPath({ path });
  }

  /**
   * 过滤非法 attribute 键后再展开，避免 Svelte 5 在 `{...props}` 展开过程
   * 中因某个 key 无法作为合法 HTML attribute 名而抛出：
   *
   *   Failed to execute 'setAttribute' on 'Element':
   *   '=' is not a valid attribute name.
   *
   * 一旦抛出，会被 ChatMessageList 外层的 svelte:boundary 捕获并替换成
   * 「消息渲染出错」卡片 —— 整条用户消息（含正文）都被吞掉。
   *
   * 成因（详见 TraceNode.svelte 同款注释）：
   *   bits-ui 的 `Tooltip.Trigger` 在 child snippet 模式下传入的 props
   *   里，可能混入不符合 HTML attribute 命名规范的键（如空 key、'=' 等
   *   特殊字符）。这些键在浏览器语义里本就无效 —— `setAttribute` 会直接
   *   在参数校验阶段抛 InvalidCharacterError —— 丢弃它们不会损失任何
   *   可用行为。
   *
   * 白名单规则：
   *   - 必须以字母或下划线开头；
   *   - 后续允许字母、数字、下划线、连字符、冒号
   *     （覆盖 `aria-*` / `data-*` / `xlink:*` / `xmlns:*` 等命名空间前缀）。
   *
   * 其它（Symbol 类型 key、空字符串 key、含 '=' / '/' 等非法字符）一律丢弃。
   *
   * 返回浅拷贝，不修改入参对象（bits-ui 内部可能复用同一 props）。
   * 保留合法 key 的 undefined 值交由 Svelte 5 自身处理（它会自动跳过）。
   */
  function sanitizeSpreadProps(
    props: Record<string, unknown> | undefined | null,
  ): Record<string, unknown> {
    if (!props || typeof props !== "object") return {};
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(props)) {
      if (typeof key !== "string" || key.length === 0) continue;
      if (!/^[a-zA-Z_][a-zA-Z0-9_:-]*$/.test(key)) continue;
      result[key] = value;
    }
    return result;
  }
</script>

{#if files.length > 0}
  <Tooltip.Provider delayDuration={200}>
    <div class="flex flex-wrap justify-end gap-1.5 self-end">
      {#each files as file (file)}
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <button
                {...sanitizeSpreadProps(props)}
                type="button"
                onclick={() => openFile(file)}
                aria-label={`打开附件 ${basename(file)}`}
                class="inline-flex h-6 items-center gap-1 rounded-lg border border-border/50 bg-muted/30 px-1.5 text-[10px] font-medium uppercase tracking-tight text-muted-foreground transition-all duration-200 hover:border-border hover:bg-accent hover:text-foreground active:scale-95"
              >
                <IconFile size={11} stroke={1.5} class="shrink-0" />
                <span>{extname(file)}</span>
              </button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content side="top" align="end" class="max-w-xs">
            <p class="break-all text-xs font-medium">{basename(file)}</p>
            <p class="mt-1 break-all text-xs text-muted-foreground">{file}</p>
            <p class="mt-1.5 text-xs text-muted-foreground/70">点击打开</p>
          </Tooltip.Content>
        </Tooltip.Root>
      {/each}
    </div>
  </Tooltip.Provider>
{/if}
