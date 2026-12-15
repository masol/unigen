<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import type {
    AskSecretDialogResult,
    AskSecretOptions,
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
  } from "@tabler/icons-svelte";
  import type { FullAutoFill } from "svelte/elements";

  type Props = DialogComponentProps<AskSecretDialogResult> & {
    request?: AskSecretOptions | null;
    question?: string | null;
  };

  // 暂未启用“永不再问”，但保留回写 forbidden 的能力，后续打开开关即可恢复。
  const SHOW_FORBIDDEN_ACTION = false;

  async function openExternal(url: string) {
    if (typeof window === "undefined" || !url) return;
    await safeApi().system.openExternal({ url });
    // window.open(url, "_blank", "noopener,noreferrer");
  }

  function createInitialValues(
    req: AskSecretOptions | null,
  ): Record<string, string> {
    const initial = req?.initialValues ?? {};
    return Object.fromEntries(
      (req?.fields ?? []).map(
        (field) =>
          [field.key, initial[field.key] ?? field.defaultValue ?? ""] as const,
      ),
    );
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

  let primaryLink = $derived(
    links[0] ?? fields.find((field) => field.help)?.help ?? null,
  );
  let secondaryLinks = $derived(links.length > 1 ? links.slice(1) : []);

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
  let canSubmit = $derived(
    Boolean(request) && !hasMissingRequired && (!hasInitialValues || isDirty),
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

  function handleSubmit() {
    if (!canSubmit || !request) return;

    const resultValues: Record<string, string> = {};
    for (const field of request.fields ?? []) {
      resultValues[field.key] = values[field.key] ?? "";
    }

    const result: AskSecretDialogResult = {
      status: "accepted",
      values: resultValues,
    };

    onClose(result);
  }

  function handleForbidden() {
    onClose({ status: "forbidden" });
  }

  function toAutocomplete(value: string | null | undefined): FullAutoFill {
    return (value ?? "off") as FullAutoFill;
  }
</script>

<div class="flex w-full flex-col gap-5">
  {#snippet renderField(field: SecretField)}
    <div class="space-y-2">
      <div class="flex items-center justify-between gap-2">
        <label
          class="text-sm font-medium text-foreground"
          for={`ask-secret-${field.key}`}
        >
          {field.label}
          {#if field.required !== false}
            <span class="text-primary" aria-hidden="true">*</span>
          {/if}
        </label>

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

    {#if primaryLink}
      <div
        class="flex flex-col items-center gap-3 rounded-3xl border border-border/50 bg-muted/30 px-4 py-6 text-center"
      >
        <Button
          type="button"
          class="h-14 w-full max-w-md rounded-2xl text-base font-medium shadow-sm"
          onclick={() => openExternal(primaryLink.url)}
        >
          <IconExternalLink size={22} stroke={1.8} />
          {primaryLink.label || "前往获取 API Key"}
        </Button>

        <p class="max-w-md text-xs leading-relaxed text-muted-foreground">
          在浏览器中登录 / 授权后，复制 API Key 并粘贴到下方。
        </p>

        {#if secondaryLinks.length > 0}
          <div class="flex flex-wrap justify-center gap-2 pt-1">
            {#each secondaryLinks as link (link.url)}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="h-auto gap-1.5 rounded-xl px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
                onclick={() => openExternal(link.url)}
              >
                <IconExternalLink size={18} stroke={1.5} />
                {link.label}
              </Button>
            {/each}
          </div>
        {/if}
      </div>
    {:else}
      <div
        class="rounded-2xl border border-border/50 bg-muted/30 p-4 text-center text-sm text-muted-foreground"
      >
        请先向服务提供方获取 API Key，然后填写下方信息。
      </div>
    {/if}

    {#if description || purpose}
      <div class="space-y-1">
        {#if description}
          <p class="text-sm text-foreground">{description}</p>
        {/if}
        {#if purpose}
          <p class="text-xs text-muted-foreground">{purpose}</p>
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

    {#if advancedFields.length > 0}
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
          高级 / 可选配置
        </Button>

        {#if advancedOpen}
          <div
            class="space-y-4 rounded-2xl border border-border/50 bg-background p-4"
          >
            {#each advancedFields as field (field.key)}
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
