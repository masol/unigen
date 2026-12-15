<!--
  鉴权字段：选择 MCP 鉴权方式（无 / Bearer / API Key / OAuth）并输入对应值。

  - 组件本身只负责 UI 与双向绑定；
  - 与之配对的反解析/构建函数放在 <script module> 中，供父组件复用，
    保证"编辑时反解析、提交时合并"的语义只存在一处；
  - OAuth 模式复用同一个输入框，但语义变为 issuer URL
    （OAuth 2.0 discovery 根）；该模式尚未支持，仅存储配置。
-->
<script module lang="ts">
  export type AuthMode = "none" | "bearer" | "x-api-key" | "oauth";

  export const AUTH_OPTIONS: { value: AuthMode; label: string }[] = [
    { value: "none", label: "无" },
    { value: "bearer", label: "Bearer Token" },
    { value: "x-api-key", label: "API Key" },
    { value: "oauth", label: "OAuth" },
  ];

  /** 返回该鉴权方式对应的 header 名；OAuth / none 无 header。 */
  export function authHeaderName(mode: AuthMode): string | undefined {
    switch (mode) {
      case "bearer":
        return "Authorization";
      case "x-api-key":
        return "X-API-Key";
      default:
        return undefined;
    }
  }

  /**
   * 从 headers / issuerUrl 反解析鉴权：
   * - 若显式提供 `issuerUrl` → oauth（优先）。
   * - `Authorization: Bearer <token>` → bearer。
   * - `X-API-Key: <key>` → x-api-key。
   * - 其余（含非 Bearer 形态的 Authorization）保留到 remaining。
   */
  export function parseAuth(
    headers: Record<string, string> | undefined,
    issuerUrl: string | undefined,
  ): {
    authMode: AuthMode;
    authValue: string;
    remaining: Record<string, string>;
  } {
    if (issuerUrl) {
      return {
        authMode: "oauth",
        authValue: issuerUrl,
        remaining: { ...(headers ?? {}) },
      };
    }

    const remaining: Record<string, string> = {};
    let authMode: AuthMode = "none";
    let authValue = "";
    let consumed = false;

    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();

        if (!consumed && lower === "authorization") {
          const match = value.match(/^Bearer\s+(.+)$/i);
          if (match) {
            authMode = "bearer";
            authValue = match[1];
            consumed = true;
            continue;
          }
        }

        if (!consumed && lower === "x-api-key") {
          authMode = "x-api-key";
          authValue = value;
          consumed = true;
          continue;
        }

        remaining[key] = value;
      }
    }

    return { authMode, authValue, remaining };
  }

  /**
   * 根据鉴权方式构造鉴权相关输出：
   * - bearer / x-api-key → 返回请求头；
   * - oauth → 返回 `issuerUrl`（不做任何 header 注入）；
   * - none / 空值 → 全部为空。
   */
  export function buildAuth(
    mode: AuthMode,
    value: string,
  ): { headers: Record<string, string>; issuerUrl: string | undefined } {
    const trimmed = value.trim();
    if (!trimmed) return { headers: {}, issuerUrl: undefined };

    switch (mode) {
      case "bearer":
        return {
          headers: { Authorization: `Bearer ${trimmed}` },
          issuerUrl: undefined,
        };
      case "x-api-key":
        return {
          headers: { "X-API-Key": trimmed },
          issuerUrl: undefined,
        };
      case "oauth":
        return { headers: {}, issuerUrl: trimmed };
      default:
        return { headers: {}, issuerUrl: undefined };
    }
  }
</script>

<script lang="ts">
  import { Input } from "$lib/components/ui/input";
  import { Label } from "$lib/components/ui/label";
  import {
    IconAlertTriangle,
    IconEye,
    IconEyeOff,
    IconKey,
  } from "@tabler/icons-svelte";

  let {
    authMode = $bindable<AuthMode>("none"),
    authValue = $bindable(""),
  }: {
    authMode?: AuthMode;
    authValue?: string;
  } = $props();

  const isOAuth = $derived(authMode === "oauth");

  // 仅密码类鉴权需要显隐控制；OAuth 的 issuer URL 不敏感，无需按钮。
  const isSecretMode = $derived(
    authMode === "bearer" || authMode === "x-api-key",
  );

  // 明文可见性：默认隐藏，由用户显式开启。
  let showSecret = $state(false);

  // 鉴权方式切换时复位可见性，避免新模式沿用上一模式的明文状态。
  // 通过读取 authMode 建立依赖，覆盖父组件 bind 写入与按钮点击两条路径。
  $effect(() => {
    void authMode;
    showSecret = false;
  });

  const hint = $derived(
    authMode === "bearer"
      ? "Authorization: Bearer <token>"
      : authMode === "x-api-key"
        ? "X-API-Key: <key>"
        : "OAuth 2.0 issuer URL",
  );

  const placeholder = $derived(
    authMode === "bearer"
      ? "sk-..."
      : authMode === "x-api-key"
        ? "your-api-key"
        : "https://auth.example.com",
  );
</script>

<div class="space-y-2 rounded-xl border border-border/50 bg-muted/20 p-3">
  <div class="flex items-center gap-2">
    <IconKey size={14} stroke={1.5} class="text-muted-foreground" />
    <Label class="text-xs text-muted-foreground">鉴权</Label>
  </div>

  <div class="flex flex-wrap gap-2">
    {#each AUTH_OPTIONS as option (option.value)}
      {@const active = authMode === option.value}
      <button
        type="button"
        onclick={() => (authMode = option.value)}
        class={[
          "rounded-lg border px-2.5 py-1 text-xs transition-all duration-200",
          active
            ? "border-primary/50 bg-primary/10 text-primary"
            : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
        ]}
      >
        {option.label}
      </button>
    {/each}
  </div>

  {#if authMode !== "none"}
    <div class="space-y-1">
      {#if isOAuth}
        <p class="text-[11px] text-muted-foreground">
          OAuth 2.0 发行方地址（需支持 discovery 文档）
        </p>
      {:else}
        <p class="text-[11px] text-muted-foreground">
          将写入请求头
          <code class="rounded bg-muted px-1 py-0.5 font-mono">{hint}</code>
        </p>
      {/if}

      <div class="relative min-w-0">
        <Input
          type={isOAuth ? "url" : showSecret ? "text" : "password"}
          bind:value={authValue}
          {placeholder}
          class={["rounded-lg font-mono", isSecretMode && "pr-9"]}
          autocomplete="off"
          aria-label={authHeaderName(authMode) ?? "OAuth issuer URL"}
        />

        {#if isSecretMode}
          <button
            type="button"
            aria-label={showSecret ? "隐藏鉴权值" : "显示鉴权值"}
            class="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition-all duration-200 hover:text-foreground"
            onclick={() => (showSecret = !showSecret)}
          >
            {#if showSecret}
              <IconEyeOff class="size-4" />
            {:else}
              <IconEye class="size-4" />
            {/if}
          </button>
        {/if}
      </div>

      {#if isOAuth}
        <p
          class="flex items-start gap-1 text-[11px] text-amber-600 dark:text-amber-400"
        >
          <IconAlertTriangle size={12} stroke={1.5} class="mt-0.5 shrink-0" />
          <span>
            OAuth 动态发现尚未支持，当前仅存储配置；请暂用 Bearer / API Key。
          </span>
        </p>
      {/if}
    </div>
  {/if}
</div>
