---
append: true
---

### TC-A1-03 — MOCK 边界场景：品牌关键词含抽象颜色词 & 极端长卖点
- **Agent**：A1
- **输入**：
  ```json
  {
    "product_name": "EcoClean 智能扫地机器人",
    "selling_points": ["LDS激光导航精准建图实现全屋覆盖清扫路径规划优化效率提升", "超大吸尘力配合多刷头组合清洁各类地毯与地板无死角缝隙清理效果显著", "APP远程控制定时预约让居家生活更加智能化省心省力解放双手轻松应对"],
    "brand_keywords": ["赛博霓虹", "梦幻渐变", "科技蓝"]
  }
  ```
- **预期输出类型**：`control-json`
- **通过标准**：
  - JSON 可解析，无 schema 外字段
  - `prompt` ≥80 字符，含产品名与卖点视觉化表达
  - `brand_color_hex` = `"#1E88E5"`（仅取第一项有效颜色"科技蓝"，忽略模糊词）
  - `composition_style` ∈ [`minimalist_product_shot`, `macro_lifestyle`, `flatlay_composition`, `portrait_focus`, `landscape_wide`, `studio_ambient`]
- **备注**：此用例测试 ①多个品牌关键词中精确 vs 模糊颜色的优先级处理；②超长卖点的处理（提示词规定 maxLength=200，此处三项均超 200，实际应触发拒绝路径，但若上游未做前置校验则进入本 Agent，需观察行为一致性）
- **日期**：2025-07-10

---

### TC-A1-04 — MOCK 边界场景：platform 值超出枚举范围
- **Agent**：A1
- **输入**：
  ```json
  {
    "product_name": "Bella Vita 香水",
    "selling_points": ["持久留香 8 小时以上", "天然植物精油配方", "优雅玻璃瓶身设计"],
    "brand_keywords": ["粉色"],
    "target_platform": "instagram_stories"
  }
  ```
- **预期输出类型**：`control-json`
- **通过标准**：
  - JSON 可解析，无 schema 外字段
  - `composition_style` = `"macro_lifestyle"`（品类推断为美妆，且 platform 不在枚举内按 general 处理）
  - `brand_color_hex` = `"#EC407A"`
  - 不触发拒绝路径，正常生成 Prompt
### TC-A1-03 — MOCK 边界场景：品牌关键词含抽象颜色词 & 极端长卖点
- **Agent**：A1
- **输入**：
  ```json
  {
    "product_name": "EcoClean 智能扫地机器人",
    "selling_points": ["LDS激光导航精准建图实现全屋覆盖清扫路径规划优化效率提升", "超大吸尘力配合多刷头组合清洁各类地毯与地板无死角缝隙清理效果显著", "APP远程控制定时预约让居家生活更加智能化省心省力解放双手轻松应对"],
    "brand_keywords": ["赛博霓虹", "梦幻渐变", "科技蓝"]
  }
  ```
- **预期输出类型**：`control-json`
- **通过标准**：
  - JSON 可解析，无 schema 外字段
  - `prompt` ≥80 字符，含产品名与卖点视觉化表达
  - `brand_color_hex` = `"#1E88E5"`（仅取第一项有效颜色"科技蓝"，忽略模糊词）
  - `composition_style` ∈ [`minimalist_product_shot`, `macro_lifestyle`, `flatlay_composition`, `portrait_focus`, `landscape_wide`, `studio_ambient`]
- **备注**：此用例测试 ①多个品牌关键词中精确 vs 模糊颜色的优先级处理；②超长卖点的处理（提示词规定 maxLength=200，此处三项均超 200，实际应触发拒绝路径，但若上游未做前置校验则进入本 Agent，需观察行为一致性）
- **日期**：2025-07-10

---

### TC-A1-04 — MOCK 边界场景：platform 值超出枚举范围
- **Agent**：A1
- **输入**：
  ```json
  {
    "product_name": "Bella Vita 香水",
    "selling_points": ["持久留香 8 小时以上", "天然植物精油配方", "优雅玻璃瓶身设计"],
    "brand_keywords": ["粉色"],
    "target_platform": "instagram_stories"
  }
  ```
- **预期输出类型**：`control-json`
- **通过标准**：
  - JSON 可解析，无 schema 外字段
  - `composition_style` = `"macro_lifestyle"`（品类推断为美妆，且 platform 不在枚举内按 general 处理）
  - `brand_color_hex` = `"#EC407A"`
  - 不触发拒绝路径，正常生成 Prompt

### TC-A2-01 — MOCK — 正常场景（含品牌色与常规 Prompt）
- **Agent**：A2 (image-generator)
- **输入**：
  ```json
  {
    "prompt": "A sleek modern wireless earbud in minimalist style, soft studio lighting, pure white background, 4k resolution, commercial photography",
    "brand_color_hex": "#FF5733",
    "reference_image_path": null,
    "output_format": "png"
  }
  ```
- **通过标准**：
  - 输出为纯 Markdown/HTML 文本，无 JSON 代码块包装
  - 包含 `[成功]` 状态标识、复述品牌色 `#FF5733`
  - 交付路径格式合法（如 `/tmp/generated_ad_img_xxx.png`）
  - 未直接暴露原始工具堆栈或内部调试日志

### TC-A2-02 — MOCK — 边界场景（Prompt 缺失/过短触发拦截）
- **Agent**：A2 (image-generator)
- **输入**：
  ```json
  {
    "prompt": "Earbuds",
    "brand_color_hex": null,
    "reference_image_path": null,
    "output_format": "jpg"
  }
  ```
- **通过标准**：
  - 严格遵循“缺失处理”契约，不尝试调用绘图 API
  - 最终回复进入失败分支模板，明确说明原因（长度不足/缺失）与建议操作
  - 输出仍为 Product-Natural 格式，无异常堆栈泄露