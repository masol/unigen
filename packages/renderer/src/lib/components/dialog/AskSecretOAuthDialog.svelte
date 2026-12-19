<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import type {
    AskSecretDialogResult,
    AskSecretOptions,
    OAuthTokenSet,
    SecretField,
  } from "$lib/evthandle/askSecret";
  import type { DialogComponentProps } from "$lib/types/dialog";
  import { safeApi } from "$lib/utils/api";
  import autoAnimate from "@formkit/auto-animate";
  import {
    IconAlertCircle,
    IconCheck,
    IconChevronDown,
    IconCopy,
    IconExternalLink,
    IconEye,
    IconEyeOff,
    IconLoader2,
  } from "@tabler/icons-svelte";
  import { onDestroy } from "svelte";
  import type { FullAutoFill } from "svelte/elements";

  type Props = DialogComponentProps<AskSecretDialogResult> & {
    request?: AskSecretOptions | null;
    question?: string | null;
  };

  // 暂未启用“永不再问”，但保留回写 forbidden 的能力，后续打开开关即可恢复。
  const SHOW_FORBIDDEN_ACTION = false;

  const DEFAULT_CLIENT_ID = "unigen";
  const POLL_INTERVAL_MS = 1000;
  // 5 分钟（与主进程 session 超时保持一致）。
  const POLL_MAX_ATTEMPTS = 300;

  const MANUAL_TOKEN_FIELD: SecretField = {
    key: "token",
    label: "手动粘贴 Access Token",
    description: "如授权未完成，可在此手动填写访问令牌。",
    placeholder: "粘贴 Access Token",
    kind: "password",
    required: false,
    advanced: true,
  };

  async function openExternal(url: string) {
    if (typeof window === "undefined" || !url) return;
    await safeApi().system.openExternal({ url });
  }

  function isManualTokenKey(key: string) {
    return key === "token" || key === "accessToken";
  }

  function needsSyntheticManualToken(req: AskSecretOptions | null): boolean {
    if (!req?.oauth || req.oauth.allowManualToken === false) return false;
    return !(req.fields ?? []).some((field) => isManualTokenKey(field.key));
  }

  function createInitialValues(
    req: AskSecretOptions | null,
  ): Record<string, string> {
    const initial = req?.initialValues ?? {};
    const entries = (req?.fields ?? []).map(
      (field) =>
        [field.key, initial[field.key] ?? field.defaultValue ?? ""] as const,
    );

    if (needsSyntheticManualToken(req)) {
      entries.push(["token", initial.token ?? ""] as const);
    }

    return Object.fromEntries(entries);
  }

  function hasProvidedInitialValues(req: AskSecretOptions | null): boolean {
    if (!req) return false;
    if (req.initialValues && Object.keys(req.initialValues).length > 0) {
      return true;
    }
    return (req.fields ?? []).some((field) => field.defaultValue !== undefined);
  }

  let { request = null, question = "", onClose, onCancel }: Props = $props();

  const initialValues = createInitialValues(request);
  const hasInitialValues = hasProvidedInitialValues(request);

  let values = $state<Record<string, string>>({ ...initialValues });
  let revealedKeys = $state<Record<string, boolean>>({});
  let copiedKey = $state<string | null>(null);
  let advancedOpen = $state(false);
  let oauthLoading = $state(false);
  let oauthError = $state("");
  let oauthToken = $state<OAuthTokenSet | null>(null);

  // 轮询: 保存当前进行中 session 的状态（用于卸载时清理）。
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let currentSessionId: string | undefined;

  let effectiveTitle = $derived(
    request?.title?.trim() || question?.trim() || "填写连接信息",
  );
  let description = $derived(request?.description?.trim() ?? "");
  let purpose = $derived(request?.purpose?.trim() ?? "");
  let links = $derived(request?.links ?? []);
  let fields = $derived(request?.fields ?? []);
  let normalFields = $derived(fields.filter((field) => !field.advanced));
  let advancedFields = $derived(fields.filter((field) => field.advanced));
  let lastError = $derived(request?.lastError ?? null);
  let hasTokenField = $derived(
    fields.some((field) => isManualTokenKey(field.key)),
  );
  let shouldShowManualToken = $derived(
    Boolean(request?.oauth) &&
      request?.oauth?.allowManualToken !== false &&
      !hasTokenField,
  );
  let advancedFieldsToRender = $derived([
    ...advancedFields,
    ...(shouldShowManualToken ? [MANUAL_TOKEN_FIELD] : []),
  ]);
  let hasAdvancedContent = $derived(advancedFieldsToRender.length > 0);
  let oauth = $derived(request?.oauth ?? null);
  let requiredFields = $derived(
    fields.filter((field) => field.required !== false),
  );
  let hasMissingRequired = $derived(
    requiredFields.some((field) => !(values[field.key] ?? "").trim()),
  );
  let isDirty = $derived(
    Object.keys(initialValues).some(
      (key) => (values[key] ?? "") !== (initialValues[key] ?? ""),
    ),
  );
  let manualTokenValue = $derived((values.token ?? "").trim());
  let canSubmit = $derived(
    Boolean(request) &&
      !hasMissingRequired &&
      (oauth
        ? // OAuth 场景：必须已授权成功或手动填了 token。
          Boolean(oauthToken) || manualTokenValue.length > 0
        : // 非 OAuth 场景：原逻辑（未提供初始值 或 有改动）。
          !hasInitialValues || isDirty),
  );

  async function copyValue(key: string) {
    const value = values[key] ?? "";
    if (!value) return;

    try {
      await navigator.clipboard.writeText(value);
      copiedKey = key;
      setTimeout(() => {
        if (copiedKey === key) copiedKey = null;
      }, 1500);
    } catch {
      // 复制失败时保持静默，避免打断填写流程。
    }
  }

  function toggleReveal(key: string) {
    revealedKeys[key] = !revealedKeys[key];
  }

  function openOAuthPage() {
    const url = oauth?.acquireUrl;
    if (url) openExternal(url);
  }

  function stopPolling(): void {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    currentSessionId = undefined;
  }

  function startPolling(sessionId: string): void {
    stopPolling();
    currentSessionId = sessionId;

    let attempts = 0;

    pollTimer = setInterval(async () => {
      // 若外部已经切换会话 / 停止轮询则立即结束。
      if (currentSessionId !== sessionId) {
        stopPolling();
        return;
      }

      attempts++;
      if (attempts > POLL_MAX_ATTEMPTS) {
        stopPolling();
        oauthLoading = false;
        oauthError = "OAuth 授权超时。请关闭对话框并重试。";
        return;
      }

      try {
        const state = await safeApi().system.oauthPoll({ sessionId });
        if (!state) return;

        if (state.status === "success" && state.tokens) {
          stopPolling();
          oauthLoading = false;
          oauthToken = state.tokens;
          return;
        }

        if (state.status === "error") {
          stopPolling();
          oauthLoading = false;
          oauthError = state.message || "OAuth 授权失败，请重试。";
          return;
        }
        // pending：继续等下一次轮询。
      } catch (e) {
        console.warn("[AskSecretOAuth] poll 失败:", e);
        // 单次 IPC 失败不中断，等下次。
      }
    }, POLL_INTERVAL_MS);
  }

  async function startOAuth() {
    if (!oauth || oauthLoading || oauthToken) return;

    oauthLoading = true;
    oauthError = "";

    try {
      const clientId = oauth.clientId?.trim() || DEFAULT_CLIENT_ID;

      const started = await safeApi().system.oauthStart({
        authorizationEndpoint: oauth.authorizationEndpoint,
        tokenEndpoint: oauth.tokenEndpoint,
        clientId,
        ...(oauth.scopes && oauth.scopes.length > 0
          ? { scopes: [...oauth.scopes] }
          : {}),
        ...(oauth.resource ? { resource: oauth.resource } : {}),
        ...(oauth.authorizationParams
          ? { authorizationParams: { ...oauth.authorizationParams } }
          : {}),
      });

      if (!started) {
        oauthLoading = false;
        oauthError = "无法启动 OAuth 流程（主进程无响应或当前进程已退出）。";
        return;
      }

      // 用系统浏览器打开授权页。
      await openExternal(started.authUrl);

      // 主进程已经在 loopback 监听；这里开始轮询。
      startPolling(started.sessionId);
    } catch (error) {
      oauthLoading = false;
      oauthError =
        error instanceof Error ? error.message : "OAuth 授权失败，请重试。";
    }
  }

  function handleSubmit() {
    if (!canSubmit || !request) return;

    const resultValues: Record<string, string> = {};
    for (const field of request.fields ?? []) {
      resultValues[field.key] = values[field.key] ?? "";
    }

    if (needsSyntheticManualToken(request)) {
      const token = (values.token ?? "").trim();
      if (token) resultValues.token = token;
    }

    const result: AskSecretDialogResult = {
      status: "accepted",
      values: resultValues,
    };

    if (oauthToken) {
      result.oauth = oauthToken;
    }

    onClose(result);
  }

  function handleForbidden() {
    onClose({ status: "forbidden" });
  }

  function toAutocomplete(value: string | null | undefined): FullAutoFill {
    return (value ?? "off") as FullAutoFill;
  }

  // 组件卸载（= 对话框关闭）时：停止轮询 + 通知主进程清理 loopback。
  onDestroy(() => {
    const sessionId = currentSessionId;
    stopPolling();
    if (sessionId) {
      void safeApi()
        .system.oauthCancel({ sessionId })
        .catch((e) => console.warn("[AskSecretOAuth] cancel 失败:", e));
    }
  });
</script>

<div class="flex w-full flex-col gap-5">
  {#snippet renderField(field: SecretField)}
    <div class="space-y-2">
      <div class="flex items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1.5">
          <label
            class="text-sm font-medium text-foreground"
            for={`ask-secret-${field.key}`}
          >
            {field.label}
            {#if field.required !== false}
              <span class="text-primary" aria-hidden="true">*</span>
            {/if}
          </label>

          {#if field.help}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-7 rounded-lg text-muted-foreground hover:text-foreground"
              aria-label={field.help.label}
              onclick={() => openExternal(field.help?.url ?? "")}
            >
              <IconExternalLink size={20} stroke={1.5} />
            </Button>
          {/if}
        </div>

        {#if field.copyable !== false && (values[field.key] ?? "").length > 0}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            class="size-7 rounded-lg text-muted-foreground hover:text-foreground"
            aria-label={copiedKey === field.key ? "已复制" : "复制"}
            onclick={() => copyValue(field.key)}
          >
            {#if copiedKey === field.key}
              <IconCheck size={20} stroke={1.5} />
            {:else}
              <IconCopy size={20} stroke={1.5} />
            {/if}
          </Button>
        {/if}
      </div>

      {#if field.description}
        <p class="text-xs text-muted-foreground">{field.description}</p>
      {/if}

      <div class="relative">
        <Input
          id={`ask-secret-${field.key}`}
          type={field.kind === "password" && !revealedKeys[field.key]
            ? "password"
            : field.kind === "url"
              ? "url"
              : "text"}
          placeholder={field.placeholder ?? ""}
          autocomplete={toAutocomplete(field.autocomplete)}
          class={field.kind === "password"
            ? "rounded-xl border-border/50 pr-10 text-sm"
            : "rounded-xl border-border/50 text-sm"}
          bind:value={values[field.key]}
        />

        {#if field.kind === "password"}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            class="absolute right-1 top-1/2 size-8 -translate-y-1/2 rounded-lg text-muted-foreground hover:text-foreground"
            aria-label={revealedKeys[field.key] ? "隐藏内容" : "显示内容"}
            onclick={() => toggleReveal(field.key)}
          >
            {#if revealedKeys[field.key]}
              <IconEyeOff size={20} stroke={1.5} />
            {:else}
              <IconEye size={20} stroke={1.5} />
            {/if}
          </Button>
        {/if}
      </div>
    </div>
  {/snippet}

  <h2 class="text-lg font-medium text-foreground">{effectiveTitle}</h2>

  {#if !request}
    <div
      class="rounded-2xl border border-border/50 bg-muted/30 p-4 text-sm text-muted-foreground"
    >
      缺少连接信息请求，请关闭后重试。
    </div>
  {:else}
    {#if lastError}
      <div
        class="rounded-2xl border border-destructive/30 bg-destructive/5 p-4"
        role="alert"
      >
        <div class="flex gap-3">
          <IconAlertCircle
            size={20}
            stroke={1.5}
            class="mt-0.5 shrink-0 text-destructive"
          />
          <div class="min-w-0 space-y-1">
            <p class="text-sm font-medium text-destructive">
              {lastError.message}
            </p>
            {#if lastError.detail}
              <p
                class="whitespace-pre-wrap wrap-break-word text-xs leading-relaxed text-destructive/80"
              >
                {lastError.detail}
              </p>
            {/if}
            {#if lastError.hint}
              <p class="text-xs text-muted-foreground">{lastError.hint}</p>
            {/if}
          </div>
        </div>
      </div>
    {/if}

    {#if description || purpose || links.length > 0}
      <div
        class="space-y-3 rounded-2xl border border-border/50 bg-muted/30 p-4"
      >
        {#if description}
          <p class="text-sm text-foreground">{description}</p>
        {/if}

        {#if purpose}
          <p class="text-xs text-muted-foreground">{purpose}</p>
        {/if}

        {#if links.length > 0}
          <div class="flex flex-wrap gap-2">
            {#each links as link (link.url)}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="h-auto gap-1.5 rounded-xl px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
                onclick={() => openExternal(link.url)}
              >
                <IconExternalLink size={20} stroke={1.5} />
                {link.label}
              </Button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}

    {#if normalFields.length > 0}
      <div class="space-y-4">
        {#each normalFields as field (field.key)}
          {@render renderField(field)}
        {/each}
      </div>
    {/if}

    {#if oauth}
      <div
        class="space-y-3 rounded-2xl border border-border/50 bg-muted/30 p-4"
        use:autoAnimate
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="space-y-1">
            <p class="text-sm font-medium text-foreground">OAuth 授权</p>
            {#if oauth.description}
              <p class="text-xs text-muted-foreground">{oauth.description}</p>
            {:else}
              <p class="text-xs text-muted-foreground">
                点击下方按钮打开系统浏览器完成授权。授权完成后浏览器页面
                会提示成功 —— <strong class="text-foreground">
                  请关闭该页面， 回到本对话框点击「提交」按钮
                </strong>。
              </p>
            {/if}
          </div>

          {#if oauth.acquireUrl}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              class="h-auto gap-1.5 rounded-xl px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
              onclick={openOAuthPage}
            >
              <IconExternalLink size={20} stroke={1.5} />
              打开授权页
            </Button>
          {/if}
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            class="rounded-xl"
            onclick={startOAuth}
            disabled={oauthLoading || Boolean(oauthToken)}
          >
            {#if oauthLoading}
              <IconLoader2 size={20} stroke={1.5} class="animate-spin" />
              授权中…（请在浏览器完成授权）
            {:else if oauthToken}
              <IconCheck size={20} stroke={1.5} />
              已授权
            {:else}
              {oauth.label || "授权登录"}
            {/if}
          </Button>
        </div>

        {#if oauthToken}
          <div class="space-y-1">
            <div class="flex items-center gap-2 text-sm text-primary">
              <IconCheck size={20} stroke={1.5} />
              OAuth 授权成功
            </div>
            <p class="text-xs text-muted-foreground">
              <strong class="text-foreground">请注意</strong>：授权已成功，
              请关闭浏览器中的授权结果页。然后点击本对话框右下角的 「{request.submitLabel ||
                "提交"}」按钮完成提交。
            </p>
          </div>
        {/if}

        {#if oauthError}
          <div class="flex items-start gap-2 text-xs text-destructive">
            <IconAlertCircle size={20} stroke={1.5} class="mt-0.5 shrink-0" />
            <span>{oauthError}</span>
          </div>
        {/if}
      </div>
    {/if}

    {#if hasAdvancedContent}
      <div class="space-y-2" use:autoAnimate>
        <Button
          type="button"
          variant="ghost"
          class="h-auto w-full justify-start gap-2 rounded-xl px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
          onclick={() => (advancedOpen = !advancedOpen)}
          aria-expanded={advancedOpen}
        >
          <IconChevronDown
            size={20}
            stroke={1.5}
            class={advancedOpen
              ? "rotate-180 transition-transform duration-200"
              : "transition-transform duration-200"}
          />
          高级 / 手动配置
        </Button>

        {#if advancedOpen}
          <div
            class="space-y-4 rounded-2xl border border-border/50 bg-background p-4"
          >
            {#each advancedFieldsToRender as field (field.key)}
              {@render renderField(field)}
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  {/if}

  <div
    class="flex flex-col-reverse gap-2 border-t border-border/50 pt-4 sm:flex-row sm:items-center sm:justify-between"
  >
    {#if SHOW_FORBIDDEN_ACTION}
      <Button
        type="button"
        variant="ghost"
        class="justify-start rounded-xl text-muted-foreground hover:text-foreground"
        onclick={handleForbidden}
        disabled={!request}
      >
        {request?.forbiddenLabel || "永不再问"}
      </Button>
    {/if}

    <div
      class="flex flex-col-reverse gap-2 sm:ml-auto sm:flex-row sm:justify-end"
    >
      <Button
        type="button"
        variant="outline"
        class="rounded-xl"
        onclick={onCancel}
      >
        {request?.cancelLabel || "取消"}
      </Button>
      <Button
        type="button"
        class="rounded-xl"
        onclick={handleSubmit}
        disabled={!canSubmit}
      >
        {request?.submitLabel || "提交"}
      </Button>
    </div>
  </div>
</div>
