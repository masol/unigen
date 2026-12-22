<!-- src/App.svelte -->
<script lang="ts">
  /* eslint-disable svelte/no-at-html-tags */
  import Confirm from "$lib/components/dialog/Confirm.svelte";
  import DialogHost from "$lib/components/dialog/DialogHost.svelte";
  import ErrorScreen from "$lib/components/error-screen.svelte";
  import LoadingScreen from "$lib/components/loading-screen.svelte";
  import Tour from "$lib/components/Tour.svelte";
  import * as ImageZoom from "$lib/components/ui/image-zoom/index";
  import { Toaster } from "$lib/components/ui/sonner";
  import { setup as setupEvtHanle } from "$lib/evthandle";
  import { channelsStore } from "$lib/store/channel/channelsStore.svelte";
  import { configStore } from "$lib/store/config.svelte";
  import { i18nStore } from "$lib/store/i18n.svelte";
  import { commandsStore } from "$lib/store/local/commands.store.svelte";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { pluginStore } from "$lib/store/plugin.svelte";
  import { projectStore } from "$lib/store/project.svelte";
  import { recentProjectsStore } from "$lib/store/recent-projects.svelte";
  import { taskProgressStore } from "$lib/store/task-progress.svelte";
  import { longTaskStore } from "$lib/store/ui/longTask.svelte";
  import { windowStore } from "$lib/store/window.svelte";
  import { eventToCombo } from "$lib/utils/commands/keycode";
  import { highlightThemeCss } from "$lib/utils/highlight";
  import { mcpCatalog } from "$lib/utils/mcp-catalog";
  import { ModeWatcher } from "mode-watcher";
  import pTimeout from "p-timeout";
  import { onDestroy, onMount } from "svelte";
  import { cubicIn, cubicOut } from "svelte/easing";
  import { fade } from "svelte/transition";
  import { api, safeApi, setupEvt } from "./lib/utils/api";
  import Layout from "./route/layout.svelte";

  void highlightThemeCss;

  // 初始化完成标记：未完成时显示加载页
  let ready = $state(false);
  // 初始化异常：非空时显示错误页
  let initError = $state<unknown>(null);

  // 定义键盘事件处理函数
  const handleKeydown = (event: KeyboardEvent) => {
    const key = event.key.toLowerCase();
    const ctrlDown = event.ctrlKey || event.metaKey; // 兼容 macOS 的 Command 键

    /**
     * 统一拦截入口（window 捕获阶段）。
     *
     * 语义：
     *   - 无论如何都要 preventDefault()，阻止浏览器/Electron 内置行为
     *     （Ctrl+W 关窗、Ctrl+R 刷新、Ctrl+±/0 缩放、F12 开发者工具）；
     *   - 录制期间（configStore.keybinding.isRecording === true）：
     *     调用方（Keybindings UI）正在等待用户按键以采集绑定，
     *     此键不应触发任何命令 —— 提前 return，交给 hotkeys-js 的 filter
     *     （已被 beginRecording 设为 () => false）统一屏蔽。
     *   - 非录制期间：
     *     尝试命中已绑定的热键。命中时（trigger 返回 true）调 stopPropagation，
     *     避免事件继续冒泡到 window 冒泡阶段的 hotkeys-js 二次执行。
     *
     * 注意：主进程 before-input-event 转发是异步的（setTimeout 10ms），
     * renderer 侧无法在此处 stopPropagation 阻住它；录制刚结束的迟到转发
     * 由 KeybindConfig.trigger() 内部的冷却窗口兜底，见 RECORDING_COOLDOWN_MS。
     */
    const intercept = () => {
      event.preventDefault();

      // 录制期间：阻止默认行为后直接返回，不执行任何已绑定命令。
      if (configStore.keybinding.isRecording) return;

      const combo = eventToCombo(event);
      if (combo && configStore.keybinding.trigger(combo)) {
        event.stopPropagation();
      }
    };

    // 1. 拦截 Ctrl + W (关闭标签/窗口)
    if (ctrlDown && key === "w") {
      intercept();
    }

    // 2. 拦截 Ctrl + R 或 F5 (刷新页面)
    if ((ctrlDown && key === "r") || key === "f5") {
      intercept();
    }

    // 3. 拦截 Ctrl + +/- 或 Ctrl + 0 (页面缩放)
    if (ctrlDown && ["+", "-", "=", "0"].includes(key)) {
      intercept();
    }

    // 4. 拦截开发者工具 (Ctrl+Shift+I / F12)
    if ((ctrlDown && event.shiftKey && key === "i") || key === "f12") {
      intercept();
    }

    if (event.key === "Tab") document.body.classList.add("kb-nav");
  };

  onMount(async () => {
    try {
      api();
      // 初始化事件机制。唯一返回 windowsId 的机会。
      const wid = await setupEvt();
      windowStore.init(wid);

      // 订阅 task:update 并补拉历史快照（弥补主进程早期广播在
      // renderer 订阅前已丢失的竞态，详见 taskProgressStore.init）。
      // 需要 await，才能确保首帧渲染时 startup 快照已经进入 store。
      await taskProgressStore.init();

      // 幂等注册：长时任务角标的数据源（按 task:update 的 id 前缀汇总）。
      // 前缀与主进程的 task id 一一对应，见各模块 task-ids 定义。
      longTaskStore.init();

      // ── 请求主进程显示主窗口（关闭 splash）────────────────
      // 调用时机：oRPC 端口已就绪之后、其余初始化启动之前。
      // 此时 LoadingScreen 已经在 DOM 中挂载（onMount 晚于首次渲染）；
      // 主进程的 reveal 闸门会等 ready-to-show 已触发后再 show()，
      // 因此不会在首帧前显示窗口 —— 白屏风险由此消除。
      // 若此调用失败，主进程有 4s fallback + 15s 硬兜底，不会被遗漏。
      void safeApi().window.reveal({ reason: "App.svelte:post-setupEvt" });

      // 后续初始化照旧
      await configStore.init();
      await Promise.all([
        pluginStore.init(),
        i18nStore.init(),
        setupEvtHanle(),
        recentProjectsStore.load(),
      ]);
      await projectStore.init();

      // 在捕获阶段（第三个参数传 true）监听，这比 hotkeys-js 的绑定更早执行
      window.addEventListener("keydown", handleKeydown, true);
      document.addEventListener("pointerdown", () => {
        document.body.classList.remove("kb-nav");
      });

      // 等待系统自举完成。
      await pTimeout(safeApi().system.bootstrapped(), {
        milliseconds: 15000,
        fallback: () => undefined as void,
      });

      // 系统自举完成，数据就绪，开始初始化依赖数据的部分。
      await Promise.all([
        messageStore.init(),
        mcpCatalog.load(), // 当前存入数据库，需要收到就绪信号之后加载。
        commandsStore.init(),
        channelsStore.initialize(),
      ]);

      await windowStore.maximize();

      // 全部就绪，切换到正式界面
      ready = true;
      windowStore.setReady(true);
    } catch (e) {
      console.error("initialization failed", e);
      initError = e;
    } finally {
      // 保险：若早期 reveal 调用因为偶然失败/竞态没生效，这里补一刀
      // （主进程 reveal 是幂等的，重复调用无副作用）。
      void safeApi().window.reveal({ reason: "App.svelte:init-finally" });
    }
  });

  onDestroy(() => {
    window.removeEventListener("keydown", handleKeydown, true);
    windowStore.setReady(false);
  });
</script>

<Toaster position="bottom-right" closeButton richColors duration={2000}
></Toaster>
<ModeWatcher />
<ImageZoom.Root gallery={false}>
  <Tour></Tour>
  <Confirm></Confirm>
  <!-- 整窗：占满视口，外层不滚动 -->
  <div class="app-shell">
    {#if initError}
      <div
        class="app-fill"
        in:fade={{ duration: 400, easing: cubicOut }}
        out:fade={{ duration: 400, easing: cubicIn }}
      >
        <ErrorScreen error={initError} />
      </div>
    {:else if ready}
      <div
        class="app-fill"
        in:fade={{ duration: 500, easing: cubicOut }}
        out:fade={{ duration: 400, easing: cubicIn }}
      >
        <Layout />
      </div>
    {:else}
      <div
        class="app-fill"
        in:fade={{ duration: 400, easing: cubicIn }}
        out:fade={{ duration: 400, easing: cubicIn }}
      >
        <LoadingScreen />
      </div>
    {/if}
  </div>

  <DialogHost />
</ImageZoom.Root>

<svelte:head>
  <title
    >{projectStore.path
      ? projectStore.path.split(/[/\\]/).pop()
      : "unigen"}</title
  >
  {@html `<style>${highlightThemeCss}</style>`}
</svelte:head>

<style>
  /* 整窗接管：占满视口，外层不滚动 */
  .app-shell {
    position: fixed;
    inset: 0;
    overflow: hidden;
  }

  /* 填充整个 shell，供加载页/正式内容共用 */
  .app-fill {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
  }
</style>
