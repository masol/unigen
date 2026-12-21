<!-- packages/renderer/src/route/page/settings/channels/ChannelLoginDialog.svelte -->
<!--
  通道账号**关联**弹窗（二维码扫描）。

  行为契约：
    - 打开即触发 `qrLoginURL(type)`，等待二维码；期间显示加载指示；
    - 同时订阅主进程通过 evtbus 广播的通道事件，形成状态机：
        · `channel:qr`    → 二维码已生成（更新 url）
        · `channel:login` → 状态流转
              scanned / expired / need-code / authenticated
        · `channel:error` → 错误报错
    - 下方文字随状态实时变化；
    - ESC / 点击遮罩 / X 按钮 → 触发 `cancelLogin`（占位）→ 关闭；
    - 关联成功 → 延迟 500ms 关闭（让用户看到成功反馈），**不** 触发 `cancelLogin`。

  设计取舍：
    - 采用 fixed 遮罩 + 居中卡片，语义上等价于 dialog；**不使用 dialogStore**：
      因为登录弹窗的「取消 = 调用 cancelLogin」语义需要与 ESC/外部点击强绑定，
      由组件自身控制更直观、也避免跨模块隐式依赖。
    - 单例渲染（由 `channelsStore.loginType` 控制），页面顶层一次挂载，
      避免每张卡各持一份状态导致同一时刻多弹共存。

  ⚠ 关键注意（Svelte 5 $effect）：
    `$effect` 追踪其内部读取的所有响应式值。若把「订阅 + 触发 qrLoginURL」都写
    在同一个 $effect 里，effect 内部对 `loginState` / `qrUrl` 的读写会导致 effect
    重跑 —— 表现为「已登录后还调用 qrLoginURL，抛出『已登录，无需再次获取二维码』」。
    因此拆分为：
      · 一个 onMount（一次性）订阅事件 + 触发 qrLoginURL；
      · 一个 $effect 只处理 ESC 键盘关闭（无响应式依赖交叉）。
-->
<script lang="ts">
  import * as QRCode from "$lib/components/ui/qr-code";
  import evtbus from "$lib/utils/evtbus";
  import type {
    ChannelErrorEvent,
    ChannelLoginEvent,
    ChannelLoginMethod,
    ChannelQrEvent,
    ChannelType,
  } from "@app/main/types";
  import {
    IconAlertTriangle,
    IconCircleCheck,
    IconLoader2,
    IconX,
  } from "@tabler/icons-svelte";
  import { onMount } from "svelte";
  import { cancelLogin, qrLoginURL } from "./channelsApi";
  import { LINK_METHOD } from "./channelsCatalog";

  type LoginState =
    | "loading"
    | "qr"
    | "scanned"
    | "expired"
    | "need-code"
    | "authenticated"
    | "error";

  let {
    type,
    channelName,
    loginMethod,
    onClose,
  }: {
    type: ChannelType;
    channelName: string;
    loginMethod: ChannelLoginMethod;
    onClose: () => void;
  } = $props();

  let loginState = $state<LoginState>("loading");
  let qrUrl = $state("");
  let errorMsg = $state("");
  let retry = $state(false);

  // 关联动作文案：由 loginMethod 数据化，避免「登录」等硬编码。
  // 二维码 / oauth / token 在中文里都统一叫"关联"（把 agent 关联到聊天工具）。
  const linkMethodText = $derived(LINK_METHOD[loginMethod] ?? LINK_METHOD.qr);

  // ── 一次性挂载：订阅事件 + 触发关联 ──────────────────
  onMount(() => {
    let disposed = false;

    const onQr = (e: ChannelQrEvent) => {
      if (e.type !== type) return;
      qrUrl = e.url;
      loginState = "qr";
    };
    const onLogin = (e: ChannelLoginEvent) => {
      if (e.type !== type) return;
      switch (e.state) {
        case "scanned":
          loginState = "scanned";
          break;
        case "expired":
          loginState = "expired";
          qrUrl = "";
          break;
        case "need-code":
          loginState = "need-code";
          retry = e.retry ?? false;
          break;
        case "authenticated":
          loginState = "authenticated";
          // 成功后延迟关闭，让用户看到成功反馈（不调 cancelLogin）。
          setTimeout(() => {
            if (!disposed) onClose();
          }, 500);
          break;
        case "qr":
          // 由 channel:qr 事件单独处理，此处忽略。
          break;
      }
    };
    const onError = (e: ChannelErrorEvent) => {
      if (e.type !== type) return;
      loginState = "error";
      errorMsg = e.error;
    };

    evtbus.on("channel:qr", onQr);
    evtbus.on("channel:login", onLogin);
    evtbus.on("channel:error", onError);

    // 触发关联（= 获取二维码）。
    // 注意：即便 channel:qr 事件先于 Promise 到达，下面的 `!qrUrl` 判断也可防止覆盖。
    void (async () => {
      try {
        const url = await qrLoginURL(type);
        if (disposed) return;
        if (url && !qrUrl && loginState === "loading") {
          qrUrl = url;
          loginState = "qr";
        }
      } catch (err) {
        if (disposed) return;
        // 若事件已将状态推进到 authenticated（登录成功的瞬间 pending 被
        // 重置导致的 reject），不应该覆盖成功态。
        if (loginState !== "authenticated") {
          loginState = "error";
          errorMsg = err instanceof Error ? err.message : String(err);
        }
      }
    })();

    return () => {
      disposed = true;
      evtbus.off("channel:qr", onQr);
      evtbus.off("channel:login", onLogin);
      evtbus.off("channel:error", onError);
    };
  });

  // ── ESC 关闭 ────────────────────────────────────────
  $effect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void handleCancel();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });

  /**
   * 用户主动取消（ESC / 遮罩点击 / X 按钮）。
   *
   * 等待 `cancelLogin` 完成后再关闭——保证主进程侧的 stop / 恢复 start 完成，
   * 避免「刚关闭就点卡片再次触发 qrLoginURL」和 cancelLogin 交错。
   */
  async function handleCancel() {
    try {
      await cancelLogin(type);
    } finally {
      onClose();
    }
  }

  // ── 状态文案 ────────────────────────────────────────
  const statusText = $derived.by(() => {
    switch (loginState) {
      case "loading":
        return "正在获取二维码…";
      case "qr":
        return `请使用微信扫一扫${linkMethodText}`;
      case "scanned":
        return "已扫描，请在手机上确认关联";
      case "expired":
        return "二维码已过期，请关闭后重试";
      case "need-code":
        return retry
          ? "验证码错误，请重新输入验证码"
          : "请输入手机上收到的验证码";
      case "authenticated":
        return "关联成功";
      case "error":
        return errorMsg ? `关联失败：${errorMsg}` : "关联失败";
    }
  });

  // 扫描后（含 scanned 态）在二维码上叠加遮罩，提示"已扫，正在等待手机确认"。
  const showQrOverlay = $derived(loginState === "scanned");
</script>

<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
  onclick={() => void handleCancel()}
  role="presentation"
>
  <div
    tabindex="-1"
    class="flex w-85 max-w-[90vw] flex-col gap-4 rounded-2xl bg-background p-6 shadow-xl ring-1 ring-border/50"
    onclick={(e) => e.stopPropagation()}
    role="presentation"
    aria-labelledby="login-dialog-title"
  >
    <!-- 头部 -->
    <div class="flex items-center justify-between gap-2">
      <h2 id="login-dialog-title" class="text-sm font-medium text-foreground">
        关联{channelName}
      </h2>
      <button
        type="button"
        class="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        onclick={() => void handleCancel()}
        aria-label="取消关联"
      >
        <IconX size={14} stroke={1.5} />
      </button>
    </div>

    <!-- 二维码 / 状态区 -->
    <div class="flex flex-col items-center gap-3">
      <div
        class="flex size-52 items-center justify-center rounded-xl bg-muted/30"
      >
        {#if loginState === "loading"}
          <IconLoader2
            size={32}
            stroke={1.5}
            class="animate-spin text-muted-foreground"
          />
        {:else if (loginState === "qr" || loginState === "scanned") && qrUrl}
          <div class="relative rounded-lg bg-white p-2">
            <QRCode.Root value={qrUrl} />
            {#if showQrOverlay}
              <div
                class="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-lg bg-background/95"
              >
                <IconCircleCheck
                  size={36}
                  stroke={1.5}
                  class="text-green-600"
                />
                <p class="text-xs text-foreground">已扫描，等待确认</p>
              </div>
            {/if}
          </div>
        {:else if loginState === "authenticated"}
          <IconCircleCheck size={64} stroke={1.5} class="text-green-600" />
        {:else if loginState === "error"}
          <IconAlertTriangle size={64} stroke={1.5} class="text-destructive" />
        {:else if loginState === "expired"}
          <IconAlertTriangle size={48} stroke={1.5} class="text-amber-600" />
        {:else if loginState === "need-code"}
          <IconAlertTriangle size={48} stroke={1.5} class="text-amber-600" />
        {:else}
          <IconLoader2
            size={32}
            stroke={1.5}
            class="animate-spin text-muted-foreground"
          />
        {/if}
      </div>

      <p
        class={[
          "text-center text-xs leading-relaxed",
          loginState === "authenticated"
            ? "text-green-600"
            : loginState === "error"
              ? "text-destructive"
              : loginState === "expired" || loginState === "need-code"
                ? "text-amber-600"
                : "text-muted-foreground",
        ]}
      >
        {statusText}
      </p>
    </div>
  </div>
</div>
