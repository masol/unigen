# 产品广告图生成器

## 是什么

一套端到端的 Agent 系统，接收用户的自然语言产品描述（名称 + 核心卖点），自动生成商业风格的广告图片并交付链接或错误说明。

## 目录结构

```text
index.md                       # 入口：主 Agent 提示词
agents/                        # 子 Agent 提示词
  A1.md                        # 提示词工程分析器
  A2.md                        # 图像生成执行器
contracts/agent-interfaces.md  # 接口契约
research/                      # 流程研究与范例质量画像
  exemplars/                   # 范例研究（仅 end-user 子 Agent 有）
state/                         # 需求、架构、进度
  architecture.md              # 系统设计决策
  requirements.md              # 业务需求
  progress.md                  # 开发进度
tests/                         # 测试用例、评估报告
  eval-A1.md                   # A1 文本模拟测试（PASS）
  eval-A2.md                   # A2 独立测试（PASS）
  test-cases.md                # 测试用例集
```

## 如何运行

- **入口**：把 `index.md` 作为根 Agent 提示词，把用户请求作为 user 消息传入。
- **输入形态**：自由文本对话——用户在聊天窗口提供产品名称与核心卖点（自然语言）。
- **依赖**：按各 Agent 的 `tools` 字段准备（内置工具 `builtin::render_image`；子 Agent 通过 MCP/本地调用加载）。

## Agent 清单

- main：广告图调度中枢（文件：`index.md`；受众：end-user；轻量自检，默认不做独立测试）
- A1：提示词工程分析器（文件：`agents/A1.md`；受众：downstream-llm；有文本模拟测试 PASS）
- A2：图像生成执行器（文件：`agents/A2.md`；受众：end-user；有独立测试 PASS）

## 已知限制与开放问题

- `Html-to-Image` 兜底能力在当期工具集中不可用（需额外部署 Puppeteer/Playwright），不影响主路径但文字精确性场景下无降级方案。
- A1 颜色映射表与品类启发式的准确率需在真实 GenAI API 环境中采样验证。
- 缺少 `research/workflow.md`（已标记完成但未实际写入文件）。
- A1 测试报告中发现的三个次要缺陷（`error_code` 死代码、`minimalist_tech` 引用不存在枚举、颜色查找逻辑歧义）建议在后续迭代中修复。
- A2 测试报告中步骤 3 Python 伪代码混入和步骤 5 未绑定变量 `{{composition_style}}` 建议修正。

## 版本

- 工作流阶段：初次创建
- 状态：NEEDS_ATTENTION（缺失 `research/workflow.md`）
