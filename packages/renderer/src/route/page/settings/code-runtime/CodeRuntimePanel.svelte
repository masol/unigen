<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { taskProgressStore } from "$lib/store/task-progress.svelte";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { longTaskStore } from "$lib/store/ui/longTask.svelte";
  import type { TaskSnapshot } from "@app/main/types";
  import {
    IconAlertTriangle,
    IconApps,
    IconFileZip,
    IconFolderOpen,
    IconLoader2,
    IconPackage,
    IconRefresh,
  } from "@tabler/icons-svelte";
  import { onDestroy, onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import { codeRuntimeStore } from "./codeRuntimeStore.svelte";
  import CodeRuntimeToolbar from "./CodeRuntimeToolbar.svelte";
  import PackageCard from "./PackageCard.svelte";
  import RuntimeCard from "./RuntimeCard.svelte";
  import type {
    CodeRuntimeEntry,
    CodeRuntimeInfo,
    CodeRuntimeState,
    PackageRow,
  } from "./types";

  const refreshing = $derived(
    codeRuntimeStore.loadingSoftware || codeRuntimeStore.loadingPackages,
  );

  /**
   * 「软件 | 包」tab 上的角标计数（`code-runtime:*` / `packages:*`）。
   *
   * 复用 `longTaskStore.countFor` 而不是在这里重新遍历
   * `taskProgressStore.all`：
   *   - `longTaskStore` 已统一处理「只统计 pending/running、忽略终态」的
   *     口径——与设置侧栏 `longTaskKey: ["code-runtime", "packages"]`
   *     汇总用的是同一份数据源；
   *   - 侧面保证 Tab 层的分区计数与侧栏的页面级汇总不出现同时期内
   *     「侧栏 1、Tab 0」这类视觉不一致。
   *
   * 之所以分开读两个 key 而不是只读 `longTaskStore.total`：Tab 是两个
   * 挂载对象分开的入口，角标必须落到对应 Tab 上（用户从 Tab 才能知道
   * 「包里/软件里」各有几个任务）。
   */
  const softwareTaskCount = $derived(longTaskStore.countFor("code-runtime"));
  const packageTaskCount = $derived(longTaskStore.countFor("packages"));

  /**
   * 从任务 id 提取业务 id（去掉 `<prefix>:` 前缀）。
   *
   * 例：`code-runtime:python` → `python`；`packages:ripgrep` → `ripgrep`。
   */
  function taskIdSuffix(task: TaskSnapshot, prefix: string): string {
    return task.id.slice(prefix.length);
  }

  /**
   * 尚未在 `codeRuntimeStore.software` 中出现的 `code-runtime:*` 任务。
   *
   * 背景：`setEnabled(id, true)` 只会向主进程提交「准备中」，真正的 ready
   * 状态需要等 `listRuntimes` 刷新；而对**通过其他途径**（MCP / 外部工具
   * 调用）触发的安装，`setEnabled` 根本没有被调用过，`software` 列表里
   * 可能压根还没有这一项。这些任务的进度 snapshot 已经到达 renderer，
   * 但 UI 上没有任何卡片消费它 —— 用户视角就是「任务进度被静默丢弃」。
   *
   * 这里派生出的就是这些「孤儿任务」。UI 会用占位卡片把它们展示出来，
   * 等 `listRuntimes` 下一次刷新带回真实元数据后自然收敛。
   */
  const orphanSoftwareTasks = $derived.by(() => {
    const result: TaskSnapshot[] = [];
    for (const task of taskProgressStore.all) {
      if (!task.id.startsWith("code-runtime:")) continue;
      if (task.status !== "running" && task.status !== "pending") continue;
      const id = taskIdSuffix(task, "code-runtime:");
      if (!codeRuntimeStore.software.some((entry) => entry.info.id === id)) {
        result.push(task);
      }
    }
    return result;
  });

  /**
   * 包任务同理：`listPackages(installedOnly: true)` 里尚未包含该包时
   * （刚导入 spec、安装尚在进行、或主进程尚未把 installing 状态写回缓存），
   * 进度同样无处展示。这里的占位卡片会以「安装中 + 进度条」呈现。
   */
  const orphanPackageTasks = $derived.by(() => {
    const result: TaskSnapshot[] = [];
    for (const task of taskProgressStore.all) {
      if (!task.id.startsWith("packages:")) continue;
      if (task.status !== "running" && task.status !== "pending") continue;
      const id = taskIdSuffix(task, "packages:");
      if (!codeRuntimeStore.packages.some((pkg) => pkg.spec.id === id)) {
        result.push(task);
      }
    }
    return result;
  });

  /**
   * 孤儿 software 任务的占位 info / state。
   *
   * - `kind: 'utility'`：不触发 `kind === 'sandbox'` 的「隔离模式」标签；
   * - `testSnippet: ''`：既然元数据还不知道，就不展示「测试一下」入口；
   * - `available: true`：占位并非「即将支持」，而是「正在准备」；
   * - `status: 'preparing'`：让 `RuntimeCard` 走「准备中」分支并展示进度条。
   *
   * 占位名使用 id 兜底（例如 `python`）。等 `listRuntimes` 回来后会展示
   * 真实的 name / tagline / badge / version。
   */
  function placeholderSoftware(task: TaskSnapshot): {
    info: CodeRuntimeInfo;
    state: CodeRuntimeState;
  } {
    const id = taskIdSuffix(task, "code-runtime:");
    return {
      info: {
        id,
        name: id,
        kind: "utility",
        tagline: "正在准备本机运行时…",
        testSnippet: "",
        available: true,
      },
      state: {
        id,
        status: "preparing",
        progress: task.progress,
        message: task.message,
      },
    };
  }

  /**
   * 孤儿 package 任务的占位 spec。
   *
   * `manager` 用 `'uv'` 顶一下——`PackageSpec.manager` 是必填枚举，但我们
   * 拿不到真值；`PackageCard` 在 `placeholder` 模式下**不会**渲染 manager
   * badge，所以不会误导用户。等真实 `listPackages` 返回后，卡片会被替换。
   */
  function placeholderPackage(task: TaskSnapshot): PackageRow {
    const id = taskIdSuffix(task, "packages:");
    return {
      spec: {
        id,
        name: id,
        manager: "uv",
        package: id,
        executable: "",
      },
      status: { status: "installing" },
    };
  }

  /**
   * 去重表：`task.id → 已处理过的版本串`。
   *
   * - 终态（completed / failed / cancelled）按 `status:finishTs` 归并，避免
   *   同一终态被重复处理；
   * - 进行中（running / pending）只记一条 `"running"`，保证同一个任务从
   *   “开始”到“结束”之间只触发一次刷新，不被高频 progress 事件打爆。
   *   —— 任务若在同一 id 上重启（例如同一包被重装），状态会从“终态”回到
   *   “running”，stamp 不同，因此会被重新触发，逻辑闭合。
   */
  const settledTasks: Record<string, string> = {};

  async function showSafetyNotice(): Promise<void> {
    await confirmStore.request({
      title: "安全须知",
      markdown: true,
      hideCancel: true,
      confirmLabel: "我知道了",
      variant: "warning",
      size: "xl2",
      message: `这里的「软件」特指允许 AI 调用的本机软件。软件安装、启动时会经过权限校验；技能附带的脚本如果请求调用这些软件，也同样走这条校验链路。

但需要特别注意：Python、Node.js、Bash 等代码类软件的授权。AI 或技能可以借助它们编写新代码，从而绕过入口处的权限限制。这是本机工具无法完全消除的风险。

建议：
- 只安装和使用来源可信的模型、技能与工具；
- 不安装未知来源的技能，使用外援检查技能；
- 对高风险任务优先使用云端沙盒或人工审查。

云端沙盒可以降低 AI 误操作及部分恶意技能的影响，但会增加延迟，并可能产生费用。`,
    });
  }

  async function handleInstallFromFile(): Promise<void> {
    const result = await codeRuntimeStore.installFromFile();
    if (!result) return;

    if (result.type === "toolspec") {
      toast.success(`工具「${result.value.info.name}」已导入`);
    } else {
      toast.success(`包「${result.value.spec.name}」已导入`);
    }
  }

  async function handleRemoveSoftware(entry: CodeRuntimeEntry): Promise<void> {
    if (!entry.removable) return;

    const confirmed = await confirmStore.request({
      title: "删除工具规范",
      message: `确定删除「${entry.info.name}」吗？删除后该扩展工具会从列表中移除，已下载的运行时文件不会自动清理。`,
      variant: "warning",
      destructive: true,
      confirmLabel: "删除",
    });
    if (!confirmed) return;

    const result = await codeRuntimeStore.removeToolspec(entry.info.id);
    if (result.ok) {
      toast.success("已删除工具规范");
    } else if (result.reason) {
      toast.error(result.reason);
    }
  }

  async function handleRemovePackage(pkg: PackageRow): Promise<void> {
    const confirmed = await confirmStore.request({
      title: "卸载包",
      message: `确定卸载「${pkg.spec.name}」吗？卸载后，依赖此包（或它所提供的可执行命令）的 AI 工具与 MCP 服务可能无法正常工作。`,
      variant: "warning",
      destructive: true,
      confirmLabel: "卸载",
    });
    if (!confirmed) return;

    const result = await codeRuntimeStore.uninstallPackage(pkg.spec.id);
    if (result.ok) {
      toast.success("包已卸载");
    } else if (result.error) {
      toast.error(result.error);
    }
  }

  onMount(() => {
    // 首次加载一次即可；后续进入页面不再刷新，依赖 store 缓存 + 事件驱动。
    void codeRuntimeStore.init();
  });

  onDestroy(() => {
    codeRuntimeStore.cancelScheduledRefresh();
    codeRuntimeStore.cancelScheduledPackageRefresh();
  });

  /**
   * 服务器状态收敛：
   *
   * - `code-runtime:*` 任务（进行中 / 结束）→ 刷新 software；
   *   running 时立刻刷新一次是为了让 server 侧状态从 `disabled` 尽快切到
   *   `preparing`（MCP 触发等场景下 setEnabled 从未被调用过），避免
   *   「占位卡片先出现、真实卡片慢半拍」的闪切。
   * - `packages:*` 任务（进行中 / 结束）→ 刷新 packages；
   *   客户端不推断、不猜测，只重新拉取。
   *
   * 去重规则见 `settledTasks` 注释。
   */
  $effect(() => {
    for (const task of taskProgressStore.all) {
      const isSoftwareTask = task.id.startsWith("code-runtime:");
      const isPackageTask = task.id.startsWith("packages:");
      if (!isSoftwareTask && !isPackageTask) continue;

      const status = task.status;
      const isTerminal =
        status === "completed" || status === "failed" || status === "cancelled";
      const isActive = status === "running" || status === "pending";
      if (!isActive && !isTerminal) continue;

      const stamp = isTerminal
        ? `${status}:${task.finishedAt ?? task.updatedAt}`
        : "running";
      if (settledTasks[task.id] === stamp) continue;
      settledTasks[task.id] = stamp;

      if (isSoftwareTask) {
        codeRuntimeStore.scheduleSoftwareRefresh();
      } else {
        codeRuntimeStore.schedulePackageRefresh();
      }
    }
  });
</script>

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
    <div
      class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div class="flex min-w-0 items-center gap-4">
        <div
          class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10"
        >
          <IconApps size={24} stroke={1.5} class="text-primary" />
        </div>
        <div class="min-w-0">
          <div class="flex min-w-0 items-center gap-1.5">
            <h1 class="text-2xl font-semibold tracking-tight text-foreground">
              软件
            </h1>
            <Button
              variant="ghost"
              size="icon"
              class="size-8 shrink-0 rounded-xl text-amber-600/70 transition-all duration-200 hover:bg-amber-500/10 hover:text-amber-700"
              aria-label="安全须知"
              title="安全须知"
              onclick={() => void showSafetyNotice()}
            >
              <IconAlertTriangle size={16} stroke={1.5} />
            </Button>
          </div>
          <p class="mt-1 text-xs text-muted-foreground">
            AI 可用的本机软件与包。AI 帮你管，你能查看，也能调整。
          </p>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2 self-start sm:self-auto">
        <Button
          variant="ghost"
          size="icon"
          class="size-9 shrink-0 rounded-xl text-muted-foreground/70 transition-all duration-200 hover:text-foreground"
          aria-label="打开技能目录"
          title="打开技能目录"
          onclick={() => codeRuntimeStore.openDirectory()}
        >
          <IconFolderOpen size={16} stroke={1.5} />
        </Button>
        <!--
          用户点「刷新」= 明确的"我要看最新状态"意图 → 传 force: true。
          server 端会跳过缓存，全量 probe；完成后用新结果覆盖缓存。
        -->
        <Button
          variant="ghost"
          size="icon"
          class="size-9 shrink-0 rounded-xl text-muted-foreground/70 transition-all duration-200 hover:text-foreground"
          aria-label="刷新列表"
          title="刷新列表"
          disabled={refreshing}
          onclick={() => void codeRuntimeStore.refreshAll({ force: true })}
        >
          {#if refreshing}
            <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
          {:else}
            <IconRefresh size={16} stroke={1.5} />
          {/if}
        </Button>

        <Button
          class="gap-2 rounded-xl"
          disabled={codeRuntimeStore.installing}
          aria-busy={codeRuntimeStore.installing}
          title="从本地 JSON 导入工具规范或包"
          onclick={() => void handleInstallFromFile()}
        >
          {#if codeRuntimeStore.installing}
            <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
            导入中
          {:else}
            <IconFileZip size={16} stroke={1.5} />
            本地添加
          {/if}
        </Button>
      </div>
    </div>
  </header>

  <div class="min-h-0 flex-1">
    <ScrollArea class="h-full">
      <div class="space-y-6 px-8 py-8 lg:px-12">
        <CodeRuntimeToolbar
          activeTab={codeRuntimeStore.activeTab}
          softwareCount={codeRuntimeStore.software.length +
            orphanSoftwareTasks.length}
          packageCount={codeRuntimeStore.packages.length +
            orphanPackageTasks.length}
          {softwareTaskCount}
          {packageTaskCount}
          onTabChange={(tab) => (codeRuntimeStore.activeTab = tab)}
        />

        {#if codeRuntimeStore.error}
          <div
            role="alert"
            class="flex animate-fade-in flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-xs text-destructive"
          >
            <span class="min-w-0 wrap-break-word">
              {codeRuntimeStore.error}
            </span>
            <Button
              variant="outline"
              size="sm"
              class="rounded-xl text-xs"
              onclick={() => void codeRuntimeStore.refreshAll({ force: true })}
            >
              重试
            </Button>
          </div>
        {/if}

        {#if codeRuntimeStore.activeTab === "software"}
          {#if codeRuntimeStore.loadingSoftware && codeRuntimeStore.software.length === 0 && orphanSoftwareTasks.length === 0}
            <div class="space-y-3">
              {#each Array(2) as _, i (i)}
                <Skeleton class="h-28 rounded-2xl" />
              {/each}
            </div>
          {:else if codeRuntimeStore.software.length === 0 && orphanSoftwareTasks.length === 0}
            <div
              class="animate-fade-in rounded-2xl border border-dashed border-border/60 bg-card p-8 text-center text-sm text-muted-foreground shadow-sm"
            >
              当前没有可用的本机软件。可以从本地导入工具规范，或等待运行时提供。
            </div>
          {:else}
            <div class="space-y-3">
              {#each codeRuntimeStore.software as entry (entry.info.id)}
                <RuntimeCard
                  info={entry.info}
                  runtimeState={entry.state}
                  task={taskProgressStore.get(`code-runtime:${entry.info.id}`)}
                  busy={codeRuntimeStore.isSoftwarePending(entry.info.id)}
                  removable={entry.removable === true}
                  removing={codeRuntimeStore.isSoftwareRemoving(entry.info.id)}
                  onToggle={(enabled) =>
                    codeRuntimeStore.setEnabled(entry, enabled)}
                  onRemove={() => void handleRemoveSoftware(entry)}
                />
              {/each}
              {#each orphanSoftwareTasks as task (task.id)}
                {@const placeholder = placeholderSoftware(task)}
                <RuntimeCard
                  info={placeholder.info}
                  runtimeState={placeholder.state}
                  {task}
                  busy={true}
                  onToggle={async () => false}
                />
              {/each}
            </div>
          {/if}
        {:else}
          {#if codeRuntimeStore.loadingPackages && codeRuntimeStore.packages.length === 0 && orphanPackageTasks.length === 0}
            <div
              class="grid gap-6 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4"
            >
              {#each Array(4) as _, i (i)}
                <Skeleton class="h-48 rounded-2xl" />
              {/each}
            </div>
          {:else if codeRuntimeStore.packages.length === 0 && orphanPackageTasks.length === 0}
            <div
              class="animate-fade-in rounded-2xl border border-dashed border-border/60 bg-card p-8 text-center text-sm text-muted-foreground shadow-sm"
            >
              <div class="mb-3 flex justify-center">
                <IconPackage
                  size={24}
                  stroke={1.5}
                  class="text-muted-foreground"
                />
              </div>
              还没有安装任何包。包由 npm / uv 等软件管理，安装后即生效；也可以从本地导入包规范。
            </div>
          {:else}
            <div
              class="grid gap-6 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4"
            >
              {#each codeRuntimeStore.packages as pkg (pkg.spec.id)}
                <PackageCard
                  {pkg}
                  task={taskProgressStore.get(`packages:${pkg.spec.id}`)}
                  removing={codeRuntimeStore.isPackageRemoving(pkg.spec.id)}
                  onRemove={() => void handleRemovePackage(pkg)}
                />
              {/each}
              {#each orphanPackageTasks as task (task.id)}
                <PackageCard
                  pkg={placeholderPackage(task)}
                  {task}
                  placeholder={true}
                />
              {/each}
            </div>
          {/if}
        {/if}

        <div class="h-8"></div>
      </div>
    </ScrollArea>
  </div>
</div>
