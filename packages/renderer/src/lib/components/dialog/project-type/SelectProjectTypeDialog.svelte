<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { BlockUi } from "$lib/components/ui/block-ui";
  import { Button } from "$lib/components/ui/button";
  import {
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from "$lib/components/ui/dialog";
  import { Input } from "$lib/components/ui/input";
  import * as Pagination from "$lib/components/ui/pagination";
  import { Separator } from "$lib/components/ui/separator";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import type { DialogComponentProps } from "$lib/types/dialog";
  import { PinyinFuseSearch } from "$lib/utils/fuse";
  import {
    IconCircleLetterX,
    IconFolderSearch,
    IconMoodEmpty,
    IconSearch,
    IconX,
  } from "@tabler/icons-svelte";
  import { debounce } from "radashi";
  import { onMount } from "svelte";
  import { cubicInOut } from "svelte/easing";
  import { fade } from "svelte/transition";
  import ProjectTypeCard from "./ProjectTypeCard.svelte";
  import {
    fetchDefaultProjectName,
    fetchInstalledProjectTypes,
    pickProjectDirectory,
  } from "./service";
  import type { CreateProjectResult, ProjectType } from "./types";
  import { BLANK_PROJECT_TYPE, BLANK_PROJECT_TYPE_ID } from "./types";

  const PAGE_SIZE = 6;
  const DUR = 180; // 交叉淡变时长

  type Props = {
    title?: string;
    /**
     * 执行创建。path 为「浏览」显式选定的存放目录，未选择时为 undefined，
     * 由上层按默认规则（如 task_dir）落位。
     * 返回 true 表示创建成功；false 表示失败或已被上层自行处理。
     */
    onCreate: (type: string, name: string, path?: string) => Promise<boolean>;
  } & DialogComponentProps<CreateProjectResult>;

  let { title = "新建项目", onCreate, onClose, onCancel }: Props = $props();

  let isLoading = $state(true);
  let installed = $state<ProjectType[]>([]);
  let selectedId = $state<string>(BLANK_PROJECT_TYPE_ID);
  let searchTerm = $state(""); // 输入框实时值
  let query = $state(""); // 防抖后用于过滤的值
  let currentPage = $state(1); // shadcn Pagination 从 1 开始

  // 项目名：异步默认值初始填充；用户编辑后不再被覆盖
  let projectName = $state("");
  let nameTouched = $state(false);
  let creating = $state(false); // 创建中，阻塞 UI

  // 项目存放目录：由「浏览」选择；空串表示未指定，交由上层决定默认位置
  let projectPath = $state("");

  // 搜索防抖 300ms：输入即时回显，过滤延迟触发，避免每次按键重算+重渲染
  const applySearch = debounce({ delay: 300 }, (v: string) => {
    query = v.trim();
    currentPage = 1; // 新搜索回到首页
  });

  /**
   * 清空搜索：同步清空输入、待触发的 debounce 与过滤状态。
   * 三步分开的原因见下方注释（避免残余 debounce 把旧词重新刷回）。
   */
  function clearSearch() {
    searchTerm = "";
    applySearch.cancel(); // 取消尚未触发的过滤，防止旧词在 300ms 后回填
    query = "";
    currentPage = 1;
  }

  /**
   * 从绝对路径取出末段目录名。
   * 渲染进程无法使用 node:path，这里同时兼容 POSIX(`/`) 与 Windows(`\`) 分隔符。
   */
  function basenameOf(p: string): string {
    const segments = p.split(/[\\/]+/).filter(Boolean);
    return segments[segments.length - 1] ?? "";
  }

  /**
   * 浏览本地目录：既作为项目存放路径，也用于回填项目名。
   * safeApi 不抛错（内部已 toast），因此这里只处理成功分支，失败/取消静默返回。
   */
  async function handleBrowse() {
    const picked = await pickProjectDirectory(projectPath || undefined);
    if (!picked) return;

    projectPath = picked;

    // 用户尚未手动命名时，用目录名做默认项目名，减少一次输入
    if (!nameTouched) {
      const guess = basenameOf(picked);
      if (guess) {
        projectName = guess;
        nameTouched = true;
      }
    }
  }

  // 空白类型始终置顶，无条件存在
  const allTypes = $derived<ProjectType[]>([BLANK_PROJECT_TYPE, ...installed]);

  const searcher = $derived(
    new PinyinFuseSearch(
      allTypes.map((t) => ({ id: t.id, text: `${t.name} ${t.description}` })),
    ),
  );

  const filtered = $derived.by<ProjectType[]>(() => {
    if (!query) return allTypes;
    const ids = new Set(searcher.search(query) as Array<string | number>);
    return allTypes.filter((t) => ids.has(t.id));
  });

  const pageCount = $derived(
    Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)),
  );
  const safePage = $derived(Math.min(currentPage, pageCount));
  const pageItems = $derived(
    filtered.slice(
      (safePage - 1) * PAGE_SIZE,
      (safePage - 1) * PAGE_SIZE + PAGE_SIZE,
    ),
  );

  // key 同时随「搜索内容」与「页码」变化 → 搜索/翻页都触发交叉淡变
  const viewKey = $derived(`${query}#${safePage}`);
  const trimmedName = $derived(projectName.trim());
  // 当前选中的类型对象，用于标题栏展示；由下方 effect 保证与当前页同步。
  const selectedType = $derived(allTypes.find((t) => t.id === selectedId));
  const canConfirm = $derived(
    !isLoading &&
      pageItems.some((t) => t.id === selectedId) &&
      trimmedName.length > 0,
  );

  // 搜索/翻页后，若当前选中项不在当前页，自动选中当前页第一项；
  // 无结果时清空选中，避免「看不到却仍可创建」。
  $effect.pre(() => {
    if (isLoading) return;

    if (pageItems.length === 0) {
      if (selectedId !== "") selectedId = "";
      return;
    }

    if (!pageItems.some((t) => t.id === selectedId)) {
      selectedId = pageItems[0].id;
    }
  });

  async function load() {
    isLoading = true;
    const [typesResult, nameResult] = await Promise.allSettled([
      fetchInstalledProjectTypes(),
      fetchDefaultProjectName(),
    ]);
    installed = typesResult.status === "fulfilled" ? typesResult.value : [];
    if (nameResult.status === "fulfilled" && !nameTouched) {
      projectName = nameResult.value;
    }
    isLoading = false;
  }

  function handleSelect(id: string) {
    selectedId = id;
  }

  /** 卡片双击：选中并直接创建，但需名称已填 */
  function handleConfirmFromCard(id: string) {
    if (!trimmedName) return;
    selectedId = id;
    onClose({
      typeId: id,
      name: trimmedName,
      ...(projectPath ? { path: projectPath } : {}),
    });
  }

  async function handleCreate() {
    if (!canConfirm || creating) return;
    (document.activeElement as HTMLElement)?.blur();
    creating = true;

    const result: CreateProjectResult = {
      typeId: selectedId,
      name: trimmedName,
      ...(projectPath ? { path: projectPath } : {}),
    };

    try {
      await onCreate?.(result.typeId, result.name, result.path);
    } catch (error) {
      console.error("创建项目失败", error);
    } finally {
      creating = false;
    }
    onClose(result);
  }

  function handleNameKeydown(e: KeyboardEvent) {
    if (e.key === "Enter" && canConfirm) {
      e.preventDefault();
      handleCreate();
    }
  }

  onMount(load);
</script>

<BlockUi bind:value={creating} message="正在创建项目…">
  <DialogHeader>
    <!--
      标题行：左侧 title + 当前选中类型徽章，右侧关闭按钮。
      w-full 撑满使 ml-auto 生效；关闭按钮 shrink-0 防止被长标题挤压。
    -->
    <div class="flex w-full items-center gap-3">
      <DialogTitle class="shrink-0">{title}</DialogTitle>
      {#if selectedType}
        {#key selectedType.id}
          <span
            in:fade={{ duration: 150 }}
            class="flex min-w-0 items-center gap-1.5 rounded-lg border border-primary/20
                           bg-primary/5 py-1 pl-1.5 pr-2.5 text-sm"
          >
            <span
              class="flex size-5 shrink-0 items-center justify-center rounded-md
                               bg-primary text-primary-foreground"
            >
              <RuntimeIcon name={selectedType.icon} size={14} />
            </span>
            <span class="truncate font-medium text-foreground">
              {selectedType.name}
            </span>
          </span>
        {/key}
      {/if}

      <Button
        type="button"
        variant="ghost"
        size="icon"
        class="ml-auto shrink-0 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
        onclick={() => onCancel()}
        aria-label="关闭"
      >
        <IconCircleLetterX class="size-4" />
      </Button>
    </div>
  </DialogHeader>

  <div class="w-full min-w-0 space-y-4 py-4">
    <!--
      搜索框：占位符即引导，双击卡片直接创建。
      输入非空时右侧显示清空按钮；右侧 pr-9 为按钮预留空间，避免文字被覆盖。
      Esc 键由 Dialog 兜底关闭，这里只处理「清空」这个高频动作。
    -->
    <div class="relative w-full">
      <IconSearch
        class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        bind:value={searchTerm}
        oninput={() => applySearch(searchTerm)}
        placeholder="选择一个项目模板，或搜索(支持拼音)…"
        class="rounded-xl pl-9 pr-9"
        disabled={isLoading}
      />
      {#if !isLoading && searchTerm.length > 0}
        <button
          type="button"
          onclick={clearSearch}
          class="absolute right-2 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center
                 rounded-md text-muted-foreground transition-colors
                 hover:bg-muted hover:text-foreground
                 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="清除搜索"
        >
          <IconX class="size-3.5" />
        </button>
      {/if}
    </div>

    <!-- 网格区：单元格叠层。新旧页占同一 grid cell，在流内交叉淡变；容器随内容撑高，绝不溢出压住分页器 -->
    <div class="grid min-h-80 w-full min-w-0">
      <!-- 高度占位：始终保留两行卡片高度，避免最后一页/无结果时跳动。 -->
      <div
        class="invisible col-start-1 row-start-1 grid w-full grid-cols-3 content-start gap-4"
        aria-hidden="true"
        inert
      >
        {#each Array(PAGE_SIZE) as _, i (i)}
          <ProjectTypeCard type={BLANK_PROJECT_TYPE} />
        {/each}
      </div>

      {#if isLoading}
        <div
          class="col-start-1 row-start-1 grid w-full grid-cols-3 content-start gap-4"
        >
          {#each Array(PAGE_SIZE) as _, i (i)}
            <Skeleton class="h-44 rounded-2xl" />
          {/each}
        </div>
      {:else if pageItems.length === 0}
        <div
          class="col-start-1 row-start-1 flex w-full min-w-0 flex-col items-center justify-center gap-3 px-4 text-center"
          in:fade={{ duration: DUR, easing: cubicInOut }}
        >
          <IconMoodEmpty class="size-8 text-muted-foreground" />
          <div class="space-y-1">
            <p class="text-sm text-foreground">没有匹配的项目模板</p>
            <p class="text-xs text-muted-foreground">试试其他关键词</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            class="rounded-lg"
            onclick={clearSearch}
          >
            <IconX class="size-3.5" />
            清除搜索
          </Button>
        </div>
      {:else}
        {#key viewKey}
          <div
            class="col-start-1 row-start-1 grid w-full grid-cols-3 content-start gap-4"
            in:fade={{ duration: DUR, easing: cubicInOut }}
            out:fade={{ duration: DUR, easing: cubicInOut }}
          >
            {#each pageItems as type (type.id)}
              <ProjectTypeCard
                {type}
                selected={selectedId === type.id}
                onSelect={handleSelect}
                onConfirm={handleConfirmFromCard}
              />
            {/each}
          </div>
        {/key}
      {/if}
    </div>

    <!--
    ╭─────────────────────────────────────────────────────╮
    │ [分页区]                                              │
    │ 常驻占位（min-h 与分页按钮同高），避免搜索/翻页引发     │
    │ 的高度跳动（CLS）。内部根据状态切换成有意义的内容：      │
    │  - 加载中：留白，高度已由容器保证                       │
    │  - 多页：真正的分页器                                   │
    │  - 单页 / 无结果：轻量计数，避免出现一块空白区           │
    ╰─────────────────────────────────────────────────────╯
    -->
    <div class="flex min-h-9 w-full items-center justify-center">
      {#if isLoading}
        <!-- 加载中：容器已占位，无需额外内容 -->
      {:else if pageCount > 1}
        <Pagination.Root
          count={filtered.length}
          perPage={PAGE_SIZE}
          bind:page={currentPage}
        >
          {#snippet children({ pages, currentPage: cp })}
            <Pagination.Content>
              <Pagination.Item>
                <Pagination.PrevButton class="rounded-xl" />
              </Pagination.Item>
              {#each pages as p (p.key)}
                {#if p.type === "ellipsis"}
                  <Pagination.Item>
                    <Pagination.Ellipsis />
                  </Pagination.Item>
                {:else}
                  <Pagination.Item>
                    <Pagination.Link
                      page={p}
                      isActive={cp === p.value}
                      class="rounded-xl"
                    >
                      {p.value}
                    </Pagination.Link>
                  </Pagination.Item>
                {/if}
              {/each}
              <Pagination.Item>
                <Pagination.NextButton class="rounded-xl" />
              </Pagination.Item>
            </Pagination.Content>
          {/snippet}
        </Pagination.Root>
      {:else}
        <p class="text-xs text-muted-foreground">
          {#if filtered.length === 0}
            共 0 项
          {:else if query}
            共 {filtered.length} 项匹配 · 已全部显示
          {:else}
            共 {filtered.length} 项 · 已全部显示
          {/if}
        </p>
      {/if}
    </div>
  </div>

  <!-- 辅助信息：安静地存在，不抢焦点 -->
  <Separator />

  <!--
  Footer：左侧「浏览 + 名称输入」低调占位，右侧确认/取消；
  sm:justify-between 让两组在流内自然分列，手机折行时也符合预期。
-->
  <DialogFooter class="mt-4 w-full gap-2 sm:justify-between">
    <!-- ╭─────────────────────────────────────────────────────╮ -->
    <!-- │ [名称输入组]                                           │ -->
    <!-- │ 浏览按钮使用 ghost + muted 色，刻意低调，不与主按钮竞争   │ -->
    <!-- │ 选定目录后在其下方显示一行截断路径，给出明确的落地位置反馈 │ -->
    <!-- ╰─────────────────────────────────────────────────────╯ -->
    <div class="flex min-w-0 flex-1 flex-col gap-1 sm:max-w-sm">
      <div class="flex min-w-0 items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onclick={handleBrowse}
          disabled={isLoading}
          aria-label="浏览本地文件夹"
          class="shrink-0 rounded-xl text-muted-foreground
                   hover:bg-muted hover:text-foreground"
        >
          <IconFolderSearch class="size-4" />
        </Button>
        <Input
          bind:value={projectName}
          oninput={() => (nameTouched = true)}
          onkeydown={handleNameKeydown}
          placeholder="项目名称"
          aria-label="项目名称"
          disabled={isLoading}
          class="rounded-xl"
        />
      </div>

      {#if projectPath}
        <p
          class="flex min-w-0 items-center gap-1 pl-1 text-xs text-muted-foreground"
          title={projectPath}
        >
          <IconFolderSearch class="size-3 shrink-0" />
          <span class="truncate">{projectPath}</span>
        </p>
      {/if}
    </div>

    <div class="flex shrink-0 items-center gap-2">
      <Button variant="outline" onclick={() => onCancel()}>取消</Button>
      <Button disabled={!canConfirm || creating} onclick={handleCreate}>
        创建项目
      </Button>
    </div>
  </DialogFooter>
</BlockUi>
