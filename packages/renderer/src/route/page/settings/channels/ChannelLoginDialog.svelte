<script lang="ts">
  import * as QRCode from "$lib/components/ui/qr-code";
  import { cancelLogin, qrLoginURL } from "$lib/store/channel/channelsApi";
  import { LINK_METHOD } from "$lib/store/channel/channelsCatalog";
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
  import Logger from "electron-log/renderer.js";
  import { onMount } from "svelte";

  type LoginState =
    | "loading"
    | "qr"
    | "scanned"
    | "expired"
    | "need-code"
    | "authenticated"
    | "error";

  /**
   * 二维码画布边长（px）。
   * 外层容器为 `size-64`（256px），QR 与之等大以填满并保持居中；
   * 若调整容器尺寸，此常量需同步，否则会再次退化为“左上角一小块”。
   */
  const QR_SIZE = 256;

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

  const linkMethodText = $derived(LINK_METHOD[loginMethod] ?? LINK_METHOD.qr);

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
          setTimeout(() => {
            if (!disposed) onClose();
          }, 500);
          break;
        case "qr":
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

  async function handleCancel() {
    try {
      await cancelLogin(type);
    } catch (err) {
      // 取消失败不应阻塞关闭，否则弹窗会卡死
      Logger.error("cancelLogin failed", err);
    } finally {
      onClose();
    }
  }

  const statusText = $derived.by(() => {
    switch (loginState) {
      case "loading":
        return "正在获取二维码…";
      case "qr":
        return `请使用${channelName}扫一扫${linkMethodText}`;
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

  const showQrOverlay = $derived(loginState === "scanned");
</script>

<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
  onclick={() => void handleCancel()}
  role="presentation"
>
  <div
    tabindex="-1"
    class="flex w-104 max-w-[92vw] flex-col gap-5 rounded-2xl bg-background p-6 shadow-xl ring-1 ring-border/50"
    onclick={(e) => e.stopPropagation()}
    role="presentation"
    aria-labelledby="login-dialog-title"
  >
    <div class="flex items-center justify-between gap-2">
      <h2 id="login-dialog-title" class="text-base font-medium text-foreground">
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

    <div class="flex flex-col items-center gap-4">
      <div
        class="flex size-72 items-center justify-center rounded-xl bg-muted/30"
      >
        {#if loginState === "loading"}
          <IconLoader2
            size={32}
            stroke={1.5}
            class="animate-spin text-muted-foreground"
          />
        {:else if (loginState === "qr" || loginState === "scanned") && qrUrl}
          <div class="relative overflow-hidden rounded-lg bg-white p-3">
            <div
              class={[
                "flex size-64 items-center justify-center transition-all duration-300 [&_svg]:size-full",
                showQrOverlay && "grayscale opacity-50",
              ]}
            >
              <QRCode.Root value={qrUrl} size={QR_SIZE} />
            </div>

            {#if showQrOverlay}
              <div
                class="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/80 backdrop-blur-[2px]"
              >
                <IconLoader2
                  size={40}
                  stroke={2}
                  class="animate-spin text-primary"
                />
                <p class="text-xs font-medium text-foreground">正在处理…</p>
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
        role="status"
        class={[
          "text-center text-sm leading-relaxed",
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
