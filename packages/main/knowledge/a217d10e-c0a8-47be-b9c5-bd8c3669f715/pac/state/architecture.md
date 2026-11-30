---
status: READY
---

# 产品广告图生成器 架构说明

## 系统名

产品广告图生成器（Draft）

## 技术路线决策

- **候选 A（选定）**：**AI 图像生成（GenAI）**
  - *路径*：解析输入文本 → 提示词工程（Prompt Engineering，LLM 自动将中文描述转为英文详细描述 Prompt）→ 调用 `builtin::render_image` → 返回图片落盘路径
  - *优点*：画面极具创意，能自动生成逼真的产品应用场景，符合用户体验直觉
  - *缺点*：生成文字可能存在乱码；产品外观可能与实物存在细微偏差
- **候选 B（放弃）**：**程序化合成/模板化排版**
  - *路径*：预设设计模板 → 裁剪上传的产品图 → OCR 识别或硬编码添加文字
  - *优点*：文字绝对准确
  - *缺点*：视觉同质化严重，缺乏冲击力
- **选定路线**：候选 A
- **选择理由**：用户需求明确追求高质量视觉表现，且 `builtin::render_image` 已提供专用生成能力，满足「专用工具优先」原则。用户已明确倾向 A，且无"文字逐字不差"的特殊限制。
- **放弃理由**：候选人不满足商业级海报的视觉要求，无法提供创意性场景构图。此外，系统也未提供预设模板库和 CSS 样式引擎等基础设施。
- **关键依赖风险**：
  1. `render_image` 模型质量决定最终效果上限（品牌色准确性、文字清晰度）
  2. 生成时间通常在 5~30 秒间，高并发下可能排队延迟
  3. 若输入为空或含敏感内容，`render_image` 可能静默拒绝（无响应 vs 报错需主 Agent 判断）

## 架构理由

本系统采用 **2 个子 Agent** 的精简设计，原因如下：

1. **职责可拆分的唯一合理点**在于「提示词工程」与「图像生成执行」之间存在工具边界隔离的需求。前者是纯 LLM 推理，不需要任何外部工具；后者必须调用 `render_image`。拆分可使：
   - 提示词工程独立测试（只需验证 Prompt 质量，无需实际调绘图 API）
   - 图像生成的上下文窗口不被分析步骤占用
2. **没有第三个合理的拆分点**。失败回退不需要独立 Agent——当 `render_image` 调用失败时，主 Agent 可直接向用户解释情况并给出建议，这不涉及独立的研究或创作任务。
3. **没有过度设计的空间**。整体流程是线性的串行流水线（输入→分析→生成），不存在需要并行化的分支。超过 7 个 Agent 的限制远未触及。

主 Agent 的职责严格限定为调度编排（接收输入、调用子 Agent、传递结果给用户），不做任何内容判断。

## Agent 清单

### main — 广告图调度中枢

- **目的**：作为用户唯一对话入口，接收产品描述自然语言，协调分析+生成流程，交付最终图片。
- **职责**：
  - 接收用户原始输入
  - 调用分析 Agent 生成结构化 Prompt 配置
  - 调用生成 Agent 执行图像生成
  - 返回图片或错误说明
- **负责事项**：
  - 输入校验（确认产品名称和核心卖点非空）
  - 按顺序串联 A1 → A2
  - 将最终图片路径返回给前端展示
  - 捕获运行时异常并向用户友好说明
- **明确排除**：不做 Prompt 编写、不做图像质量判断、不调用生成模型
- **输入**：用户在 main 处直接输入的内容（自然语言；不在 front matter 声明 inputs）
- **输出**：直接回复用户的内容（自然语言；不在 front matter 声明 outputs）
- **调用下游**：A1（product-prompt-analyzer）、A2（image-generator）
- **输出受众**：end-user
- **验收标准**：
  1. 用户收到一张 JPG/PNG 广告图文件链接
  2. 图中包含产品名称相关的标题文字
  3. 视觉风格符合"现代商业摄影"调性

### A1 — product-prompt-analyzer

- **目的**：将用户的自然语言产品描述转化为高质量的英文图像生成 Prompt 及可选结构参数。
- **文件**：agent-system/agents/A1.md（main 调用时 path 写 `./agents/A1.md`）
- **职责**：
  - 从自然语言中提取：产品名称、核心卖点、品牌关键词（如有）
  - 根据品类推断默认构图风格（如 3C→极简桌面、美妆→柔光微距）
  - 生成一段详细的英文 Prompt（用于传递给 `render_image`）
  - 提取品牌色 hex 值（如有提及）供图像生成参考
- **输入字段**：
  - `product_name` — string，长度 1~100，必填 — 缺失则拒绝请求
  - `selling_points` — string[]，最少 1 项，每项长度 5~200，必填 — 缺失则拒绝请求
  - `brand_keywords` — string[]，0~5 项，可选 — 缺失时留空数组，Agent 不猜测
  - `target_platform` — string，枚举值 `[wechat_moments, amazon, youtube_thumbnail, general]`，默认为 `"general"` — 缺失使用默认值
- **输出类型**：控制类（JSON）
- **输出字段**：
  - `prompt` — string — 完整的英文图像生成 Prompt，≥80 字符
  - `brand_color_hex` — string | null — 6 位 HEX 品牌色代码，如无提及则为 null
  - `composition_style` — string — 推断的构图关键词（如 `minimalist_product_shot`, `macro_lifestyle`）
- **输出受众**：downstream-llm
- **工具 / 能力**：无（纯内置推理）
- **tool-scout 记录**：N/A（无需外部能力）
- **上游**：main
- **下游**：A2
- **可否并行**：否——其输出被 A2 直接依赖
- **验收标准**：
  1. `prompt` 字段为非空的英文长文本（≥80 字符）
  2. 包含产品名称（或其英文翻译）
  3. 包含至少一个卖点描述
  4. `brand_color_hex` 仅在 input 中有色彩关键词时才非 null

### A2 — image-generator

- **目的**：接收结构化 Prompt 配置，调用底层图像生成模型完成最终广告图生成。
- **文件**：agent-system/agents/A2.md（main 调用时 path 写 `./agents/A2.md`）
- **职责**：
  - 接收来自 A1 的 Prompt 和结构参数
  - 调用 `builtin::render_image` 生成广告图像
  - 返回图片文件的本地落盘路径
  - 如生成失败，返回清晰的错误信息
- **输入字段**：
  - `prompt` — string，长度 ≥80，必填 — 由 A1 传入的完整英文 Prompt
  - `brand_color_hex` — string | null，长度为 7（`#RRGGBB` 格式）或非 null，可选 — 缺失/null 时忽略品牌色注入
  - `reference_image_path` — string | null，文件扩展名为 `.jpg` 或 `.png`，可选 — 默认 null；若有用户上传的产品白底图，填入路径
  - `output_format` — string，枚举值 `[png, jpg]`，默认为 `"png"` — 缺失使用默认值
- **输出类型**：产物类（自然语言，`outputs = {type: string}`）
- **输出字段**：
  - `text` — string — **直接输出的自然语言**，包含：
    1. 图片生成状态说明（成功/失败）
    2. 若成功：图片文件绝对路径
    3. 若失败：失败原因简述 + 建议操作
- **输出受众**：end-user
- **工具 / 能力**：`builtin::render_image`
- **tool-scout 记录**：`tool-scout: "直接根据文字描述生成高质量商业广告图像" -> FOUND: builtin::render_image`
- **上游**：A1（`prompt`, `brand_color_hex`）；可选上游 `reference_image_path` 由主 Agent 直传
- **下游**：无子 Agent
- **可否并行**：否——依赖 A1 的输出
- **验收标准**：
  1. `text` 中包含有效图片路径（格式 `/tmp/xxxx.png` 或类似）
  2. 图片为合法 PNG/JPG 文件
  3. 生成的图像分辨率达到至少 1024×1024 px（等同于约 300dpi@4inch）

## 调用流程

1. **用户输入**自然语言描述（产品名 + 卖点 + 可选品牌关键词）。
2. **main** 校验输入完整性（产品名和卖点不能为空）。
3. **main** 调用 A1（product-prompt-analyzer）：
   - 传入 `product_name`, `selling_points`, `brand_keywords`(可选), `target_platform`(可选)。
   - A1 返回 JSON：`prompt`, `brand_color_hex`, `composition_style`。
4. **main** 调用 A2（image-generator）：
   - 传入 `prompt`(来自 A1 输出), `brand_color_hex`(来自 A1 输出), `reference_image_path`(如用户提供则传入), `output_format`(默认 png)。
   - A2 返回包含图片路径的文本报告。
5. **main** 将图片路径或错误信息作为最终回复呈现给用户。

```
用户
 │
 ▼
main ──(步骤1: 调用──► A1(product-prompt-analyzer) ◄──┐
 │                     │                               │
 │                     │ 返回 JSON(prompt,              │
 │                     │  brand_color_hex)              │
 │                     │                               │
 │ ──(步骤2: 调用────► A2(image-generator)              │
 │                        │                              │
 │                        │ 调用 builtin::render_image   │
 │                        │                              │
 │                        │ 返回 text(含图片路径)        │
 │                      <───────────────────────────────│
 ▼
用户 ←─── main 交付图片链接或错误说明
```

## 并行与失败回退

- **并行性**：全链路串行，无并行分支。A1 必须在 A2 之前完成。
- **失败回退路径**：
  1. **输入校验失败**（缺产品名/卖点）：main 直接向用户追问，不触发子 Agent。
  2. **A1 生成 Prompt 异常**（极少见，纯 LLM 推理应始终有输出）：main 捕获后向用户发送重试提示。
  3. **A2 调用 `render_image` 失败**（网络超时、API 拒绝、内容安全拦截）：
     - A2 返回错误描述文本。
     - main 将此文本转述给用户，建议更换描述或稍后重试。
     - **不设自动化降级**：因 HTML→图片渲染工具链不可用（详见假设与开放问题），当前无法实现"文字排版图"兜底。此为该系统的已知能力缺口。

## 假设与开放问题

- **capability-gap: html-renderer**：当前工具集缺少原生的 HTML/CSS→图片渲染能力。`tools-scout` 三次搜索均未找到直接的 HTML-to-Image 工具。这意味着系统的兜底策略（用户要求文字精确时的"黑白大字报"方案）在当前环境下**不可实现**。如需该兜底能力，需要额外部署 Puppeteer/Playwright 或安装 Node.js 脚本环境来间接实现截图功能。此为已知的架构约束，不影响主路径（AI 图像生成）。
- **tool-scout: "直接根据文字描述生成高质量商业广告图像" -> FOUND: builtin::render_image**：A2 使用的图像生成工具已确认可用。需注意该工具的模型版本和最大分辨率限制可能在运行时变化，应在实现阶段补充具体参数校验。
- **输入形态假设**：用户通过聊天界面提供自然语言文本。如果未来需要支持文件上传（产品实拍底图），A2 的 `reference_image_path` 输入字段已预留位置，但上传能力的接入不在本期范围内。
- **平台尺寸适配**：`target_platform` 影响构图风格但不决定画布尺寸。如需不同平台的精确长宽比调整，需在 `render_image` 调用时增加 `--width/--height` 参数，这取决于该工具是否暴露尺寸控制选项。
