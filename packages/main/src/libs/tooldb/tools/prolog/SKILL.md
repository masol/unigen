---
name: prolog-knowledge
description: 使用 prolog_assert/fetch/query/search/retract 维护项目逻辑知识库（事实 + 规则 + 约束）；通过 prolog_assert 的原子提交与 validation.issues 闭环修正。
---

# Prolog 知识库

- **一切都是事实**：写下你知道的（如 `goal(do_X)`）。
- **只有你认可的推理 / 规则 / 约束**写成 `rule`。
- **推荐从目标反推**：目标作为第一条 `fact`，再补齐支撑。
- **`prolog_assert` 是原子提交**：先对候选状态（已有 clause + 本次提交）做全量校验；
  `validation.ok=false` 时整体回滚（`accepted` 返回空），按 `issues` 修正重提交即可。
- 推导 / 反查用 `prolog_query`；精确读用 `prolog_fetch`；模糊检索用 `prolog_search`。
