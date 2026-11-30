verdict: PASS

# 提示词测试报告 — A2

## 测试路径

- 使用路径：文本模拟
- output_format：product-natural
- output_audience：end-user
- 理由：A2 为单子 Agent，架构明确其职责为调用 GenAI 绘图并返回自然语言报告。已构造覆盖必填 `prompt` 及可选字段的 MOCK 输入进行文本模拟推演。

## 测试用例

- 用例 1：MOCK — 正常场景（含品牌色）
  - 输入：`{"prompt": "A sleek modern wireless earbud in minimalist style...", "brand_color_hex": "#FF5733", "reference_image_path": null, "output_format": "png"}`
  - 通过标准：输出纯 Markdown 文本，含成功标识、品牌色复述、合法 `/tmp/` PNG 路径；无 JSON 伪装。
- 用例 2：MOCK — 边界场景（Prompt 缺失/过短）
  - 输入：`{"prompt": "Earbuds", "brand_color_hex": null, "reference_image_path": null, "output_format": "jpg"}`
  - 通过标准：触发输入预检拦截，按失败模板输出清晰原因与建议；不执行工具调用。

## 目标 Agent 输出

### 用例 1 输出
```markdown
[成功] 您的产品广告图已生成完毕。

关键信息：
- 视觉风格：commercial_photography
- 品牌主色：#FF5733
- 交付路径：/tmp/generated_ad_img_20241015_x9k2.png

(提示：该文件位于服务器本地路径，请联系前端挂载展示。)
```

### 用例 2 输出
```markdown
[失败] 图片生成未能完成。

原因简述：输入数据中缺少必要的英文图像描述 Prompt 或长度低于阈值（当前仅 7 字符，要求 ≥80），引擎拒绝启动渲染流程。
建议操作：请提供至少 80 字符以上的详细产品外观与光影场景描述后重试。
```

## 契约检查

- 输入契约：
  - 校验逻辑清晰，`prompt` 为唯一强制必填项。
  - 可选字段默认值/Null 处理合理，符合架构定义。
- 输出契约：
  - control-json：不适用
  - product-natural：非空=是；必要节齐全=是（状态说明、路径/原因、建议）；无伪装包装=是（显式禁止 JSON 包裹）
- 执行步骤检查：
  - 编号步骤数量：5 个（符合子 Agent ≥5 的要求）
  - 步骤是否具体可执行：是（每个步骤均拆解了输入→动作→产出/判定/异常处理）
  - 是否存在大面积自由规划：否（高度结构化，限制死画布尺寸、重试次数、输出格式）

## 关键失败

- 无

## 次要问题

- **步骤 3 混入 Python 伪代码**：`await tools.render_image.call(...)` 属于实现层示例，LLM 可能混淆“执行代码”与“遵循工具调用协议”。建议在提示词中将代码块替换为标准工具调用描述（如 `调用 render_image 工具，传入参数...`）。
- **步骤 5 场景 A 模板残留未绑定变量**：模板中使用 `{{composition_style}}`，但该字段未在 A2 的 `inputs` 契约中声明（属于 A1 的输出）。若上游未透传，此处将原样输出花括号占位符。需明确是否由 main 直传，或在报告中改为固定文案/动态推断。
- **硬编码画布尺寸**：强制设定为 1024×1024 px 虽符合架构验收标准，但缺乏对 `target_platform` 长宽比的适配灵活性（当前架构已备注此限制，此处属已知约束）。

## 未验证能力

- `builtin::render_image` 实际响应时间、超时重试成功率及 ContentSafetyError 的具体报文结构（环境受限，标记为未验证）。
- 文件落盘权限与 `/tmp/` 目录的实际读写策略。

## 建议修改

- 缺陷：步骤 5 成功模板中的 `{{composition_style}}` 变量未在 A2 上下文内定义。
  - 证据：A2 的 `inputs.properties` 仅包含 `prompt`, `brand_color_hex`, `reference_image_path`, `output_format`。
  - 建议：将模板改为 `- 视觉风格：商业摄影级构图` 固定文案，或确保 main 调度时将 A1 输出的 `composition_style` 一并透传给 A2 的输入对象。
- 缺陷：步骤 3 使用 Python 异步语法示例。
  - 证据：LLM 执行器通常基于 MCP/tool-use 协议而非解释 Python。
  - 建议：移除代码块，改写为自然语言指令：“调用内置工具 `render_image`，以步骤 2 组装的参数作为 payload 发起请求。”