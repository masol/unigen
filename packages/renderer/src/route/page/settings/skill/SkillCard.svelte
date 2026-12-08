<script lang="ts">
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import { safeApi } from "$lib/utils/api";
  import type { SkillSearchItem } from "@app/main/types";
  import {
    IconBox,
    IconChevronDown,
    IconFileExport,
    IconFolderOpen,
    IconLoader2,
    IconRefresh,
    IconTrash,
    IconUser,
  } from "@tabler/icons-svelte";
  import { toast } from "svelte-sonner";

  let {
    skill,
    removing = false,
    exporting = false,
    reloading = false,
    reloadDisabled = false,
    showRelevance = false,
    onRemove,
    onExport,
    onReload,
  }: {
    skill: SkillSearchItem;
    removing?: boolean;
    exporting?: boolean;
    /** 当前技能是否正在重新加载。 */
    reloading?: boolean;
    /** 刷新全部等更高优先级操作进行中时，禁用单技能刷新。 */
    reloadDisabled?: boolean;
    /** 仅在搜索态下展示相关性标签；浏览全部时无 query，标签无意义。 */
    showRelevance?: boolean;
    onRemove?: () => void;
    onExport?: () => void;
    /** 仅内置技能可刷新；参数为技能目录路径。 */
    onReload?: (path: string) => void;
  } = $props();

  /** 用户安装的技能；false 表示随应用提供的内置技能。 */
  const isUserSkill = $derived(skill.userSkill === true);

  const originLabel = $derived(isUserSkill ? "我的" : "内置");
  const originHint = $derived(
    isUserSkill ? "我的技能：由你从市场或本地安装" : "内置技能：随应用提供",
  );

  const source = $derived.by(() => {
    const value = skill.metadata?.source;
    return typeof value === "string" && value.trim() ? value : null;
  });

  /**
   * 技能目录路径。
   *
   * ⚠️ 当前 SkillSearchItem 的 zod schema 并未声明 path 字段，但历史实现
   * 直接读取 skill.path。这里同时兼容「metadata.path」与「顶层 path」两种
   * 形态，读不到就不渲染打开目录按钮，避免出现点了没反应的死按钮。
   * 建议在 skillSearchItemSchema 中正式补上 path: z.string()。
   */
  const path = $derived.by((): string | null => {
    const fromMeta = skill.metadata?.path;
    if (typeof fromMeta === "string" && fromMeta.trim()) return fromMeta;

    const fromTop = (skill as unknown as { path?: unknown }).path;
    if (typeof fromTop === "string" && fromTop.trim()) return fromTop;

    return null;
  });

  const description = $derived(skill.description?.trim() || "暂无描述");

  const reloadTitle = $derived(
    reloading
      ? "正在刷新技能"
      : !path
        ? "技能路径不可用，无法刷新"
        : reloadDisabled
          ? "其他刷新正在进行"
          : "刷新技能",
  );

  const reloadAriaLabel = $derived(
    reloading ? `正在刷新 ${skill.name}` : `刷新 ${skill.name}`,
  );

  let expanded = $state(false);
  /** 描述在折叠态是否真的溢出（决定是否显示「展开」）。 */
  let overflowing = $state(false);

  /**
   * 相关性分档阈值。
   *
   * ⚠️ 以下阈值假定后端返回归一化的 0–1 相关度分数（如余弦相似度）。
   * - 若后端返回 RRF 融合分数（通常 < 0.05），必须先把阈值改成
   *   { strong: 0.03, related: 0.015 } 量级的数值，或让后端归一化。
   * - 阈值必须用真实查询与技能数据校准，不能直接套用经验值。
   */
  const RELEVANCE_THRESHOLDS = {
    strong: 0.75,
    related: 0.5,
  } as const;

  /**
   * 从搜索结果上读取相关度分数。
   *
   * 按优先级尝试多个常见字段名，兼容不同后端实现；读取不到有限数值时
   * 返回 null → 不渲染标签（优雅降级）。
   */
  function readRelevanceScore(item: SkillSearchItem): number | null {
    const record = item as unknown as Record<string, unknown>;
    for (const key of ["rerankScore", "score", "similarity"] as const) {
      const value = record[key];
      if (typeof value === "number" && Number.isFinite(value)) {
        return value;
      }
    }
    return null;
  }

  type RelevanceBadge = {
    label: string;
    variant: "default" | "secondary" | "outline";
  };

  /**
   * 把原始分数映射为定性标签，绝不向用户展示数值：原始分数对不同检索模式
   * （RRF / 余弦）量纲完全不同，展示数字只会造成误导。
   */
  const relevance = $derived.by((): RelevanceBadge | null => {
    if (!showRelevance) return null;

    const score = readRelevanceScore(skill);
    if (score === null) return null;

    if (score >= RELEVANCE_THRESHOLDS.strong) {
      return { label: "强相关", variant: "default" };
    }
    if (score >= RELEVANCE_THRESHOLDS.related) {
      return { label: "相关", variant: "secondary" };
    }
    return { label: "弱相关", variant: "outline" };
  });

  /**
   * 通过 ResizeObserver 实测溢出，而不是按字符长度猜阈值：
   * 中英文混排、栅格宽度变化下都准确。
   */
  function watchOverflow(node: HTMLElement) {
    const measure = () => {
      if (expanded) return;
      overflowing = node.scrollHeight > node.clientHeight + 1;
    };

    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();

    return () => observer.disconnect();
  }

  async function openFolder(target: string) {
    const result = await safeApi().system.showItemInFolder({ path: target });
    if (result === null) return;

    toast.success("已在文件夹中显示");
  }
</script>

<!--
  设置页卡片外观统一四件套：
  rounded-2xl border border-border/50 bg-card shadow-sm
  transition-all duration-200 hover:border-border hover:shadow-lg
  来源区分完全交给 Badge，不再用背景色叠加。
-->
<article
  class="group flex h-full flex-col rounded-2xl border border-border/50 bg-card p-6 shadow-sm transition-all duration-200 hover:border-border hover:shadow-lg"
>
  <div class="min-w-0">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <h3 class="truncate text-lg font-medium" title={skill.name}>
        {skill.name}
      </h3>

      <!--
        来源徽章：内置 / 我的。
        与项目模板卡片保持同一套规格：
        - 内置：outline + primary 淡底描边，图标 IconBox；
        - 我的：secondary 中性色，图标 IconUser。
        只靠边框 / 浅填充区分，不抢走技能名称的视觉权重。
      -->
      <Badge
        variant={isUserSkill ? "secondary" : "outline"}
        class="gap-1 rounded-lg text-xs font-normal {isUserSkill
          ? 'text-muted-foreground'
          : 'border-primary/30 bg-primary/10 text-primary'}"
        title={originHint}
      >
        {#if isUserSkill}
          <IconUser size={11} stroke={1.5} />
        {:else}
          <IconBox size={11} stroke={1.5} />
        {/if}
        {originLabel}
      </Badge>

      {#if relevance}
        <Badge
          variant={relevance.variant}
          class="rounded-lg text-xs"
          title="按与查询的语义相关度分档，非精确百分比"
        >
          {relevance.label}
        </Badge>
      {/if}

      {#if source}
        <Badge variant="secondary" class="rounded-lg text-xs">
          {source}
        </Badge>
      {/if}
    </div>

    <p
      {@attach watchOverflow}
      class={[
        "mt-2 wrap-break-word text-sm text-muted-foreground",
        expanded ? "" : "line-clamp-3",
      ]}
      title={skill.description?.trim() || undefined}
    >
      {description}
    </p>

    {#if overflowing || expanded}
      <button
        type="button"
        class="mt-1 inline-flex items-center gap-1 rounded-lg text-xs text-primary transition-all duration-200 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        aria-expanded={expanded}
        onclick={() => (expanded = !expanded)}
      >
        {expanded ? "收起" : "展开"}
        <!-- Tabler 图标组件的 class 只接受 string，不能用 Svelte 5 的数组语法 -->
        <IconChevronDown
          size={12}
          stroke={1.5}
          class="transition-transform duration-200 {expanded
            ? 'rotate-180'
            : ''}"
        />
      </button>
    {/if}
  </div>

  <!--
    底部操作栏：左侧路径 / 右侧刷新 + 导出 + 卸载。
    内置技能不可卸载，但可刷新；仅刷新按钮会在刷新全部期间被禁用。
    卸载按钮默认中性灰，仅在 hover / focus 时暴露破坏性语义（红色），
    红色警示留给二次确认对话框中的确认按钮，列表入口不做视觉焦点。
  -->
  <div class="mt-auto flex items-center justify-between gap-3 pt-4">
    <div class="flex min-w-0 items-center gap-1">
      {#if path}
        <Button
          variant="ghost"
          size="icon"
          class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
          aria-label="在文件夹中显示"
          title={path}
          onclick={() => void openFolder(path)}
        >
          <IconFolderOpen size={16} stroke={1.5} />
        </Button>
      {/if}
      <span
        class="truncate font-mono text-xs text-muted-foreground/60"
        title={skill.id}
      >
        {skill.id}
      </span>
    </div>

    <div class="flex shrink-0 items-center gap-1">
      {#if !isUserSkill}
        <Button
          variant="ghost"
          size="icon"
          class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
          disabled={reloading || reloadDisabled || !path}
          aria-busy={reloading}
          aria-label={reloadAriaLabel}
          title={reloadTitle}
          onclick={() => {
            if (path) onReload?.(path);
          }}
        >
          {#if reloading}
            <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
          {:else}
            <IconRefresh size={16} stroke={1.5} />
          {/if}
        </Button>
      {/if}

      <Button
        variant="ghost"
        size="icon"
        class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
        disabled={exporting}
        aria-busy={exporting}
        aria-label={exporting ? `正在导出 ${skill.name}` : `导出 ${skill.name}`}
        title="导出技能"
        onclick={() => onExport?.()}
      >
        {#if exporting}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        {:else}
          <IconFileExport size={16} stroke={1.5} />
        {/if}
      </Button>

      {#if isUserSkill}
        <Button
          variant="ghost"
          size="icon"
          class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive"
          disabled={removing}
          aria-busy={removing}
          aria-label={removing
            ? `正在卸载 ${skill.name}`
            : `卸载 ${skill.name}`}
          title="卸载技能"
          onclick={() => onRemove?.()}
        >
          {#if removing}
            <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
          {:else}
            <IconTrash size={16} stroke={1.5} />
          {/if}
        </Button>
      {/if}
    </div>
  </div>
</article>
