<!-- packages/renderer/src/route/page/fallback/workbench/chat-input/PickerItemRow.svelte -->
<!-- 通用可勾选行 · tools / skills 复用 · 选中态圆圈勾 + 标题 + 描述 -->
<!--
  长内容防御（关键）：
  - 外层 flex item 只负责布局（min-w-0 flex-1），严禁加 overflow-hidden —
    祖先 overflow:hidden 会吞掉 truncate / line-clamp 的省略号绘制
  - 内层文字维持 line-clamp-1，严禁再挂 block / inline-block —
    line-clamp-1 依赖 display:-webkit-box，任何其它 display 覆盖都会让
    -webkit-line-clamp 失效（失效表现：内容整段显示，只有 overflow:hidden 在裁，
    省略号不出现，贴合父级边界被硬切）
  - 必须使用 break-all（word-break: break-all）而不是 break-words
    （overflow-wrap: break-word）：
      · -webkit-box + -webkit-line-clamp 在 Chromium 上对 overflow-wrap:break-word
        的多处字符级断行请求存在已知失效；
      · 含空格的长描述、以及"URL / 长 ID"这类完全无空格的字符串，
        在 overflow-wrap 失效路径下会整行横向溢出 -webkit-box，导致
        -webkit-line-clamp 不生成多行 → 省略号不绘制 → 只剩 overflow:hidden 硬裁，
        视觉上就是"内容贴到菜单右边界、只露出半截字符"。
      · word-break: break-all 属于更低层、更硬性的字符级断行指令，
        能稳定让 -webkit-box 生成多行虚拟行盒，从而让 -webkit-line-clamp:1
        真正裁出"1 行 + 省略号"；对短内容完全不生效，
        短工具名（bash / web_search 等）视觉与使用 line-clamp-1 + break-words 时等价。
      · CJK / 空格描述的断行位置由 word-break break-all + line-clamp-1 决定，
        视觉目标始终是"单行预览 + 末尾省略号"，不再依赖父级 overflow:hidden 硬裁。
  原生 title 策略：整行只挂一个 title（内容=简介），避免 name+desc 双 tooltip 重叠
-->
<script module lang="ts">
  export type PickerItem = {
    id: string;
    name?: string;
    title?: string;
    label?: string;
    description?: string;
    desc?: string;
    // 注：不要在此添加 "builtin" 或其它数据标记字段。
    // 内建工具由 PickerMenu 通过 builtinItems(id 白名单) 判定，不依赖 item 上的标记。
    // 任何在此声明但组件内不读取的字段，都会触发 svelte/no-unused-props。
  };
</script>

<script lang="ts">
  import { IconCheck, IconCircle } from "@tabler/icons-svelte";

  let {
    item,
    selected = false,
    onToggle = () => {},
  }: {
    item: PickerItem;
    selected?: boolean;
    onToggle?: () => void;
  } = $props();

  let name = $derived(item.name ?? item.title ?? item.label ?? item.id);
  let desc = $derived(item.description ?? item.desc ?? "");
</script>

<button
  type="button"
  onclick={onToggle}
  aria-pressed={selected}
  title={desc || undefined}
  class="flex w-full min-w-0 items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent"
>
  <span class="mt-0.5 flex size-4 shrink-0 items-center justify-center">
    {#if selected}
      <span
        class="flex size-4 items-center justify-center rounded-full bg-primary text-primary-foreground"
      >
        <IconCheck size={10} stroke={2.5} />
      </span>
    {:else}
      <IconCircle size={14} stroke={1.5} class="text-muted-foreground/50" />
    {/if}
  </span>
  <span class="min-w-0 flex-1">
    <span class="line-clamp-1 break-all text-xs font-medium text-foreground">
      {name}
    </span>
    {#if desc}
      <span class="line-clamp-1 break-all text-xs text-muted-foreground">
        {desc}
      </span>
    {/if}
  </span>
</button>
