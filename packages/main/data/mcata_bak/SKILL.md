---
name: prolog-knowledge
description: 使用 prolog_assert/fetch/query/search/retract 维护项目逻辑知识库（事实 + 规则 + 约束）；通过 prolog_assert 的原子提交与 validation.issues 闭环修正。
---

# Prolog 知识库

## 核心约定

- **一切都是事实**：写下你知道的（如 `goal(do_X)`）。
- **只有你认可的推理 / 规则 / 约束**写成 `rule`。
- **推荐从目标反推**：目标作为第一条 `fact`，再补齐支撑。
- **`prolog_assert` 是原子提交**：先对候选状态（已有 clause + 本次提交）做全量校验；
  `validation.ok=false` 时整体回滚（`accepted` 返回空），按 `issues` 修正重提交即可。
- 推导 / 反查用 `prolog_query`；精确读用 `prolog_fetch`；模糊检索用 `prolog_search`。

## ⚠️ head 唯一约束（重要，与标准 Prolog 不同）

本系统以 **head 文本（规范化后）作为唯一键**：一个 head 在知识库里只能有一条 clause。

- **禁止**提交两个 head 相同的规则。基例 + 递归步的经典写法（`ancestor(X,Y) :- parent(X,Y).` 与
  `ancestor(X,Y) :- parent(X,Z), ancestor(Z,Y).`）**无法共存**。
- 需要在知识库里表达"多子句"语义时，用**不同 head** 显式拆分，然后用第三条规则桥接：
