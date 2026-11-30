smoke: SKIPPED

# 交付前检查报告 — main

## 检查模式

- run_smoke: false

## 冒烟输入

未执行（静态检查模式）

## run_cap 调用

- capaId: #localtype::agent-system/index.md
- 是否成功返回：未执行

## main 实际回复

未执行

## 判定

- 编译通过：通过 / 未执行
- 响应合理：通过 / 未执行
- 副作用：无

## 静态检查结果

- index.md 存在且非空：通过
- 首行分隔符正确：通过
- Front Matter 包含必要字段 (`name`, `description`, `maxSteps`)：通过
- Main 在 Front Matter 中无顶级 `inputs:` / `outputs:`：通过
- 依赖文件 (`./agents/A1.md`, `./agents/A2.md`) 校验：存在
- architecture.md 状态：`READY`

## 最小恢复条件

无需恢复。系统已满足上线基本条件，如需进一步验证可启用 `run_smoke=true` 进行启动级冒烟。
