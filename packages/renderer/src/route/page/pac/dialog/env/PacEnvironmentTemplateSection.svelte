<script lang="ts">
  import { Switch } from "$lib/components/ui/switch";

  import FieldShell from "./PacEnvironmentField.svelte";

  let {
    useTemplate = $bindable(false),
  }: {
    useTemplate?: boolean;
  } = $props();
</script>

<FieldShell
  label="提示词模板"
  hint="开启后，对提示词使用handlebar渲染；关闭时输入原样透传（默认）。与上方“输入”分区中的模板内容配合使用。"
>
  <div
    class="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-background px-3 py-2"
  >
    <span class="text-sm">
      {useTemplate ? "已启用模板渲染" : "未启用（输入原样透传）"}
    </span>
    <Switch
      checked={useTemplate}
      onCheckedChange={(checked) => {
        useTemplate = checked;
      }}
      aria-label="启用提示词模板"
    />
  </div>
</FieldShell>
