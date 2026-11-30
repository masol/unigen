# 接口契约

## main

- **入口**：用户原始输入（自然语言文本，包含产品名、卖点及可选品牌关键词）
- **出口**：自然语言回复（图片路径链接或错误说明）
- **调用**：
  - A1 `product-prompt-analyzer`（用途：将自然语言产品描述解析为结构化 Prompt 配置；path: `./agents/A1.md`）
  - A2 `image-generator`（用途：执行图像生成并返回落盘路径；path: `./agents/A2.md`）

---

## A1 — product-prompt-analyzer

- **name**: `product-prompt-analyzer`
- **file**: `agent-system/agents/A1.md`
- **description**: 接收用户的产品信息自然语言描述，提取关键要素，输出可用于图像生成的英文 Prompt 及结构参数。在用户提供了产品名称和核心卖点时调用。
- **output_format**: `control-json`
- **output_audience**: `downstream-llm`
- **inputs**:
  - `product_name`: string (长度 1~100) — 必填 — 缺失则拒绝请求，不触发推理
  - `selling_points`: array of strings (最少 1 项，每项长度 5~200) — 必填 — 缺失则拒绝请求
  - `brand_keywords`: array of strings (0~5 项) — 可选 — 缺失时使用空数组 `[]`
  - `target_platform`: string, enum `[wechat_moments, amazon, youtube_thumbnail, general]` — 可选，默认值 `"general"` — 缺失时使用默认值
- **outputs**:
  - `prompt`: string (≥80 字符) — 完整的英文图像生成 Prompt，用于传递给 `render_image`
  - `brand_color_hex`: string | null (7 位 HEX 格式如 `#FF5733`) — 从品牌关键词中推断的品牌色，如无提及则为 `null`
  - `composition_style`: string — 根据品类推断的构图风格关键词（如 `minimalist_product_shot`, `macro_lifestyle`, `flatlay_composition`）
- **tools**:
  - 无（纯内置推理）

### 字段映射示例

| main → A1 传递           | A1 outputs → A2 传递       |
|--------------------------|-----------------------------|
| `product_name`           | `prompt`                    |
| `selling_points`         | `brand_color_hex`           |
| `brand_keywords`         | `composition_style`         |
| `target_platform`        |                             |

### JSON Schema（A1 inputs）

```json
{
  "type": "object",
  "required": ["product_name", "selling_points"],
  "properties": {
    "product_name": {
      "type": "string",
      "minLength": 1,
      "maxLength": 100
    },
    "selling_points": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "string",
        "minLength": 5,
        "maxLength": 200
      }
    },
    "brand_keywords": {
      "type": "array",
      "maxItems": 5,
      "items": { "type": "string" }
    },
    "target_platform": {
      "type": "string",
      "enum": ["wechat_moments", "amazon", "youtube_thumbnail", "general"],
      "default": "general"
    }
  },
  "additionalProperties": false
}
```

### JSON Schema（A1 outputs）

```json
{
  "type": "object",
  "required": ["prompt"],
  "properties": {
    "prompt": {
      "type": "string",
      "minLength": 80
    },
    "brand_color_hex": {
      "type": ["string", "null"],
      "pattern": "^#[0-9A-Fa-f]{6}$"
    },
    "composition_style": {
      "type": "string"
    }
  },
  "additionalProperties": false
}
```

---

## A2 — image-generator

- **name**: `image-generator`
- **file**: `agent-system/agents/A2.md`
- **description**: 接收已构建的图像 Prompt 配置，调用底层 GenAI 模型（`builtin::render_image`）完成广告图生成，返回结果图片的文件路径。在 A1 成功产出 Prompt 后调用。
- **output_format**: `product-natural`
- **output_audience**: `end-user`
- **inputs**:
  - `prompt`: string (≥80 字符) — 必填 — 由 A1 产出，不可为空
  - `brand_color_hex`: string | null — 可选，默认 `null` — 来自 A1 的品牌色代码，非 null 时注入到 prompt 中以保持品牌一致性
  - `reference_image_path`: string | null — 可选，默认 `null` — 若有用户上传的产品白底图/实拍图，填入其本地绝对路径（支持 `.jpg`, `.png` 扩展名）；缺失/null 时按纯文生图处理
  - `output_format`: string, enum `[png, jpg]` — 可选，默认值 `"png"` — 期望的输出格式，缺失使用默认值
- **outputs**:
  - `text`: string — **直接输出的自然语言全文**（非 JSON），内容须包含：
    1. 生成状态摘要（"图片已生成" / "生成失败：原因"）
    2. 若成功：图片文件的绝对落盘路径（如 `/tmp/ad_abc123.png`）
    3. 若失败：失败原因简述 + 建议操作（如「请尝试简化描述后重试」）
- **tools**:
  - `builtin::render_image`

### 字段映射示例

| A1 outputs → A2 传入               |
|-------------------------------------|
| `prompt`                            |
| `brand_color_hex`                   |

| 主 Agent 额外直传到 A2 的参数       |
|-------------------------------------|
| `reference_image_path`（如有上传）  |
| `output_format`（默认 png）         |

### JSON Schema（A2 inputs）

```json
{
  "type": "object",
  "required": ["prompt"],
  "properties": {
    "prompt": {
      "type": "string",
      "minLength": 80
    },
    "brand_color_hex": {
      "type": ["string", "null"],
      "pattern": "^#[0-9A-Fa-f]{6}$"
    },
    "reference_image_path": {
      "type": ["string", "null"]
    },
    "output_format": {
      "type": "string",
      "enum": ["png", "jpg"],
      "default": "png"
    }
  },
  "additionalProperties": false
}
```
