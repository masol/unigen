<script lang="ts">
  import { IconApi } from "@tabler/icons-svelte";
</script>

<div class="mx-auto flex h-full w-full max-w-4xl flex-col gap-6 p-6 md:p-8">
  <header class="space-y-1">
    <h1 class="text-xl font-semibold tracking-tight text-foreground">
      对外接口
    </h1>
    <p class="text-sm text-muted-foreground">
      将指定项目包装为模型，对外提供 OpenAI 兼容的调用端点。
    </p>
  </header>

  <section class="rounded-2xl border border-dashed border-border/60 p-8">
    <div class="flex items-start gap-3">
      <span
        class="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground"
        aria-hidden="true"
      >
        <IconApi class="size-5" />
      </span>
      <div class="space-y-1">
        <p class="text-sm font-semibold text-foreground">尚未支持</p>
        <p class="text-sm leading-relaxed text-muted-foreground">
          配置后，指定项目会以模型的形式对外暴露，并提供 OpenAI
          兼容端点。外部调用方使用标准 OpenAI
          接口即可访问你的项目；在调用方看来，它就是一个普通的模型。
        </p>
      </div>
    </div>
  </section>
</div>
