# 设计原则：设置页视觉一致性规范

## 一、页面骨架（Page Shell）

所有设置页都遵循同一个三层结构，**任何页面都不应偏离**：

```
┌─ 固定 Header（shrink-0，底部 border-b）
├─ 可滚动 Body（flex-1 min-h-0 + ScrollArea）
└─ 底部留白（h-8）
```

**Header 规格：**
- 容器：`shrink-0 border-b border-border/50 px-8 lg:px-12 py-6 lg:py-8`
- 左侧图标底座：`size-11 rounded-xl bg-primary/10` + `Icon size={24} stroke={1.5} text-primary`
- 标题：`text-2xl font-semibold tracking-tight text-foreground`
- 副标题：`text-xs text-muted-foreground mt-1`（一句话说明本页职责）

**Body 规格：**
- 外层：`flex-1 min-h-0` → 内层 `ScrollArea class="h-full"`
- 内容容器：`px-8 lg:px-12 py-8 space-y-8`（与 Header 相同的左右内边距，**这是跨页对齐的关键**）
- 末尾固定 `<div class="h-8">` 呼吸空间

> ⚠️ 因为 header 与 body 用同样的 `px-8 lg:px-12`，所有页面左右内容边缘天然对齐。不要在这里做"局部微调"。

---

## 二、区块（SectionCard）

**每个可折叠分区都必须用 `SectionCard` 包裹**——它是全站统一的"设置区块"语义单元。

**内部结构：**
1. `<h2>` 内嵌 `<button>`（整行可点，键盘可达）
2. 标题：`text-lg font-medium text-foreground`
3. 可选角标：`bg-primary rounded-full text-primary-foreground tabular-nums`，`>99 → "99+"`，`<=0` 不显示
4. 右侧 `IconChevronDown`，`open` 时 `rotate-180`
5. 折叠用 **`grid-template-rows: 0fr ↔ 1fr`** 的纯 CSS 过渡（内容始终在 DOM 中，避免丢失进度状态）
6. 折叠态加 `aria-hidden` + `inert`，防止 Tab 焦点落进不可见控件
7. 内容区 `pt-4`

**折叠状态属于纯 UI 记忆，不写回 config**。

---

## 三、行（Row）标准解剖

一行 `= 左（图标 + 文案）+ 右（控件）`，是全站最小视觉单元。

```svelte
<div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-8 p-6">
  <!-- 左：min-w-0 允许文案省略 -->
  <div class="flex items-center gap-4 min-w-0">
    <div class="flex items-center justify-center size-9 rounded-lg bg-muted shrink-0">
      <Icon size={20} stroke={1.5} class="text-muted-foreground" />
    </div>
    <div class="min-w-0">
      <p class="text-sm font-medium text-foreground">标签</p>
      <p class="text-xs text-muted-foreground mt-0.5">一句话说明</p>
    </div>
  </div>

  <!-- 右：shrink-0 -->
  <控件 class="... shrink-0" />
</div>

<Separator class="bg-border/30" />   <!-- 行之间，最后一行不加 -->
```

**硬性规范：**
| 元素 | 规格 |
|---|---|
| 行内边距 | `p-6` |
| 左右间隔 | `gap-3 sm:gap-8` |
| 图标底座 | `size-9 rounded-lg bg-muted shrink-0` |
| 行图标 | `size={20} stroke={1.5} text-muted-foreground` |
| 行标题 | `text-sm font-medium text-foreground` |
| 行描述 | `text-xs text-muted-foreground mt-0.5` |
| 左侧必须 | `min-w-0`（防止长文本撑破） |
| 右侧必须 | `shrink-0` |
| 分隔线 | 只用 `Separator class="bg-border/30"`，且**只在行与行之间** |

> 描述里的"值展示"（路径、版本等）用 `truncate max-w-md font-mono` + `title` 属性 + `text-muted-foreground`（空）/ `text-foreground`（有值）条件切换。

---

## 四、卡片外观

每一组设置用一个统一外壳：

```
rounded-2xl border border-border/50 bg-card shadow-sm
overflow-hidden
transition-all duration-200
hover:shadow-lg hover:border-border
```

- **圆角 2xl**（贴边内容才用 `overflow-hidden` 裁切）
- **边框用 `border/50`**：默认很淡，hover 时"浮现"到 `border-border`
- **阴影 `shadow-sm`**：抬升极轻，hover 才 `shadow-lg`
- 所有交互控件统一 `rounded-xl`（比卡片低一级）

---

## 五、控件尺寸约定

| 控件 | 规格 |
|---|---|
| Button | `variant="outline"` `rounded-xl gap-2` `Icon size={16} stroke={1.5}` |
| Select Trigger | `w-full sm:w-40` ~ `sm:w-52` `rounded-xl` |
| Select Content/Item | `rounded-xl` / `rounded-lg` |
| Switch | 只加 `shrink-0`，不额外包壳 |
| Popover Trigger（自定义按钮） | `h-9 w-full sm:w-48 rounded-xl border border-input bg-background px-3 text-sm flex items-center justify-between gap-2` |
| Popover Content | `align="end" sideOffset={6} class="rounded-xl p-1.5 w-52"` |

**统一惯例：**
- 按钮图标永远 `size={16} stroke={1.5}`，位于文字左侧
- 行图标永远 `size={20} stroke={1.5}`
- Header 图标永远 `size={24} stroke={1.5}`
- 不使用描边粗细其它取值（1.5 是全局"轻描边"基准）
- 圆角层级：卡片 `2xl` > 控件 `xl` > 卡片内菜单项 `lg`

---

## 六、排版 / 色彩 token

**只用语义 token，绝不写死颜色：**

| 用途 | Token |
|---|---|
| 页面/卡片背景 | `bg-background` / `bg-card` |
| 主文本 | `text-foreground` |
| 次要文本 | `text-muted-foreground` |
| 图标底座 | `bg-muted` |
| 强调 / 角标 / 选中 | `text-primary` `bg-primary` `bg-primary/10` |
| 错误 | `text-destructive` |
| 警示提示（旧配置失效等） | `text-amber-600`（唯一允许的例外色） |
| 分隔线 | `bg-border/30` |
| 卡片边框 | `border-border/50`（hover 才 `border-border`） |

**字号层级（四档，够用即可）：**
- 页标题 `text-2xl`  
- 区块标题 `text-lg`  
- 行标题 / 正文 `text-sm`  
- 描述 / 辅助 `text-xs`

**永远用 `font-mono` 展示**：路径、版本号、技术标识。

---

## 七、间距节奏（Rhythm）

一套固定数字贯穿以下所有位置：

| 场景 | 值 |
|---|---|
| 页面左右内边距 | `px-8 lg:px-12` |
| 页面上下内边距 | `py-6 lg:py-8`（header）/ `py-8`（body） |
| 区块之间 | `space-y-8` |
| 卡片内行内边距 | `p-6` |
| 行与行左右间隔 | `gap-3 sm:gap-8` |
| 图标底座与文案 | `gap-4` |
| 卡片底呼吸 | `h-8` |

> 只要所有页面共用 `space-y-8` + `p-6` + `gap-3 sm:gap-8`，即使内容差异再大，视觉节奏也一致。

---

## 八、状态与反馈

严格区分三种状态，**视觉互不重叠**：

1. **加载中** → `Skeleton` 占位（`rounded-lg/xl`，尺寸与最终内容近似），**不闪 spinner、不空屏**
2. **执行中** → 用 `IconLoader2 size={...} animate-spin` + `text-xs text-muted-foreground` 的一行提示；长时任务交给 `RuntimeProgress`（进度条 + 消息）
3. **失败** → `text-xs text-destructive`，`role="alert"`；或 `toast.error(...)`

**写操作统一套路：**
- 成功 → `toast.success("xxx 已更新")`
- 失败 → `toast.error(\`xxx 失败: ${e instanceof Error ? e.message : String(e)}\`)`
- 破坏性变更（重建索引、切换模型）→ 先 `confirmStore.request(...)` 二次确认
- **配置写入成功与否以 store 的状态回读为准**（`if (configStore.x !== value) return;`），而不是只看 Promise resolve

---

## 九、响应式约定

- 行布局统一：`flex-col sm:flex-row`（窄屏堆叠，宽屏左右）
- 控件宽度：`w-full sm:w-40/48/52`
- 超长文本一律 `truncate` / `line-clamp-2`，配 `title` 或 `min-w-0`
- 图标底座永远 `shrink-0`，右侧控件永远 `shrink-0`

---

## 十、可访问性底线

| 场景 | 要求 |
|---|---|
| 折叠按钮 | `type="button"` + `aria-expanded` |
| 折叠面板 | `aria-hidden` + `inert` |
| 错误文本 | `role="alert"` |
| 图标按钮 | `aria-label` + `title` |
| 输入框 | `aria-label`（视觉上已有 label 时可选） |
| 焦点 | `focus-visible:ring-2 focus-visible:ring-primary/40`（卡片内）/ `ring-ring`（控件） |

---

## 十一、状态管理惯例（代码层）

跨页保持一致，能显著降低后续维护成本：

1. **只读值用 `$derived`**（`languageLabel`、`themeLabel`、`embeddingLabel`...），用 `find(...)?.label ?? 原值` 兜底。
2. **可写值用 getter/setter 代理**包住 `configStore.xxx`，避免在模板里直接改 store：
   ```ts
   const proxy = {
     get value() { return configStore.foo; },
     set value(v) { configStore.setFoo(v); },
   };
   ```
3. **异步任务并发控制**：`running: Record<Kind, boolean>` 或 `loading / refreshing` 两个布尔状态分开维护。
4. **竞态请求**用自增 `version` 丢弃过期响应。
5. **长时任务 ID 与主进程常量成对管理**，注释里显式写明"必须同步修改"。
6. **失败的副作用绝不静默**：要么 toast，要么显示区块底部 `text-destructive` 行。

---

## 十二、新页面复制骨架（Checklist）

新建一个配置页时，按下面顺序打勾即可保证一致：

- [ ] 外层 `<div class="w-full h-full bg-background flex flex-col overflow-hidden">`
- [ ] Header：`shrink-0 border-b border-border/50 px-8 lg:px-12 py-6 lg:py-8` + `size-11 rounded-xl bg-primary/10` 图标 + `text-2xl font-semibold` 标题 + `text-xs` 副标题
- [ ] Body：`flex-1 min-h-0` 包 `ScrollArea h-full`，内层 `px-8 lg:px-12 py-8 space-y-8`
- [ ] 每个功能分区 `SectionCard title="..."`（需要角标就传 `badge`）
- [ ] 卡片外壳固定四件套：`rounded-2xl border border-border/50 bg-card shadow-sm overflow-hidden transition-all duration-200 hover:shadow-lg hover:border-border`
- [ ] 每一行用「左图标+文案 / 右控件」+ `p-6` + `gap-3 sm:gap-8`
- [ ] 行与行之间 `Separator class="bg-border/30"`（**末行不加**）
- [ ] 控件统一 `rounded-xl`，按钮图标 `size={16}`，行图标 `size={20}`，均 `stroke={1.5}`
- [ ] 加载用 Skeleton、执行用 loader、失败 `text-destructive` + `role="alert"`
- [ ] 写操作走 toast；破坏性操作先二次确认
- [ ] 尾部 `<div class="h-8">`
