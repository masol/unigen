---
name: prolog-rule-authoring
description: 把一条文字规则落成可查询、可被正反例证伪、可审计的 Prolog 知识库：六要素落点、框架钉死签名、fact/4 与 layer/7 纪律、rule/3 + pos/2 + neg/2 验证流程、常见坑清单与完整模板。当你需要把规则写成检查谓词、门禁、不变量、验收断言、rule_change/9 审计记录，或需要一个能被 prolog_query 反复复算的 .pl 规则库时使用本技能。
---

# prolog-rule-authoring —— Prolog 规则撰写技能

---

## 0. 这个技能解决什么

把一条「规则」写成**机器能查、能被正反例证伪、能被审计**的 Prolog，而不是写成一段自然语言
愿望。核心只有三件事：

1. **六要素齐全**（T/M/F/E/R/V）——每个层级都要挂。
2. **签名照抄框架**——签名由框架钉死，**不得自创变体**（§7.1）。
3. **纪律优先于漂亮**——没核实就标 `unverified` / `[未验证]`，永不冒充已证。

---

## 1. 六要素

| 记号  | 含义                     | 一句话检验                                            |
| ----- | ------------------------ | ----------------------------------------------------- |
| **T** | Target：本层要达成的目标 | 说得出「达成什么」吗？                                |
| **M** | Material：动用的物料     | 说得出「读的是哪个文件的哪一段」吗？                  |
| **F** | Function/操作：做的动作  | 说得出「具体哪个工具、哪条命令」吗？                  |
| **E** | Evidence：证据           | 拿得出**查询原文与返回原文**吗？拿不出就标 `[未验证]` |
| **R** | Rule：要满足的规则       | 能写成可查询的谓词吗？                                |
| **V** | Verify：验证手段         | 有正例成立 + 反例不成立吗？                           |

**铁律**：六要素任一为空 → 该层不成立。用 `layer/7` 记录时，六个位置都必须非空（§9.1 检查）。

---

## 2. 映射表（六要素 → Prolog 落点）

| 要素 / 概念  | Prolog 落点                                                   | 形态                    | 纪律                                                                                               |
| ------------ | ------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------- |
| **T**        | `layer/7` 第 2 位                                             | 文本                    | 非空                                                                                               |
| **M**        | `layer/7` 第 3 位                                             | 文本（文件路径 / 段落） | 非空，可定位                                                                                       |
| **F**        | `layer/7` 第 4 位                                             | 文本（工具 + 动作）     | 非空，写具体工具名                                                                                 |
| **E**        | `layer/7` 第 5 位 + `evidence_source/2` + `fact/4` + 查询记录 | 文本 + 事实             | 非空；有 E 来源；**没实跑的标 `[未验证]`**                                                         |
| **R**        | `layer/7` 第 6 位 + `rule/3` + 检查谓词                       | 谓词                    | 每条规则配正例/反例                                                                                |
| **V**        | `layer/7` 第 7 位 + §9.3 查询 + §9.4 自检清单                 | 查询 + 清单             | 正例成功、反例失败                                                                                 |
| **事实**     | **`fact(Id, Statement, Source, Status)`（`fact/4`）**         | 事实                    | `Status ∈ {verified, unverified}`；**没核实的标 `unverified`，不得冒充已证；`Statement` 不得编造** |
| **层级**     | **`layer(Id, T, M, F, E, R, V)`（`layer/7`）**                | 层记录                  | 六要素齐全（见上）                                                                                 |
| **层级关系** | `refines(Upper, Lower)` / `supports(Lower, Upper)`            | 二元关系                | `refines` 无环；`supports` 与 `refines` 反向配对                                                   |
| **证据来源** | `evidence_source(Layer, Source)`                              | 二元关系                | **每层必须有 E 来源**                                                                              |
| **保真等级** | `fidelity_level(Layer, Level)` + `fidelity_rank/2`            | 二元关系                | `Level ∈ {direct, simulation, rule, human, unverified}`；**等级不得上传**                          |
| **缺口**     | `gap(Layer, Description)`                                     | 二元关系                | **用了 `rule` / `human` / `unverified` 就必须写 gap**                                              |
| **审计**     | `rule_change/9`（§7.1）                                       | 审计记录                | 由**规划者**维护，执行 agent 不写                                                                  |
| **探针**     | `probe/7`（§7.1）                                             | 探针记录                | 必须满足 P1..P5（§7.2）                                                                            |
| **判定**     | `judge_rule/5`（§7.1）                                        | 判定记录                | `IntentNote` 必写「形式化了 T 的哪部分 + 残余 intent gap」                                         |

> 照抄时只用 4 元 `fact/4` 与 7 元 `layer/7`。

---

## 3. 事实层纪律：`fact/4`

```prolog
fact(Id, Statement, Source, Status).
% Status ∈ {verified, unverified}
```

三条纪律，违反即不通过：

1. **`Statement` 不得编造**：只能是原文摘要、查询返回原文、或文件里真实存在的句子。
2. **没核实就写 `unverified`**：没有查询记录 / 没有文件行号的，一律 `unverified`，不得写 `verified`。
3. **`Source` 要可追**：写清「哪个文件的哪一节 / 哪条查询的返回原文」；写不出就填「暂无来源」并配 `unverified`。

---

## 4. 层级与保真：`layer/7`、关系与完整性检查

```prolog
layer(Id, T, M, F, E, R, V).      % 六要素齐全
refines(Upper, Lower).            % Upper 精化 Lower
supports(Lower, Upper).           % Lower 支撑 Upper（与 refines 反向配对）
evidence_source(Layer, Source).   % 本层的 E 从哪来
fidelity_level(Layer, Level).     % 本层保真等级
gap(Layer, Description).          % 本层残余 intent gap
```

**完整性检查（必须能查，任一条违规即为缺陷）**：

| 检查                                    | 谓词（照抄 §9.1）                                |
| --------------------------------------- | ------------------------------------------------ |
| 每层六要素非空                          | `completeness_violation(L, empty_element)`       |
| 每层有 E 来源                           | `completeness_violation(L, no_evidence_source)`  |
| 用了 rule/human/unverified 就必须写 gap | `completeness_violation(L, missing_gap)`         |
| `refines` 无环                          | `completeness_violation(L, refine_cycle)`        |
| 保真等级不上传                          | `completeness_violation(Upper, fidelity_upload)` |

---

## 5. 规则与正反例：`rule/3`

```prolog
rule(RuleId, '一句话规则', check_predicate).
violates(RuleId, Case).         % 该案例违反规则 → 规则必须拒绝它
pos(RuleId, Case).              % 正例：不得被拒绝
neg(RuleId, Case).              % 反例：必须被拒绝
all_pos_ok :- forall(pos(R,C), \+ violates(R,C)).
all_neg_ok :- forall(neg(R,C),  violates(R,C)).
```

**验收口径（正反例的定义，别写反）**：

- **正例成功** = `pos(R,C)` 成立 **且** `violates(R,C)` 不成立（规则没有误杀）。
- **反例失败** = `neg(R,C)` 成立 **且** `violates(R,C)` 成立（规则确实拒绝了它）。

> 常见错法：把反例写成「规则对它无解」。那不是反例，那是"没测到"。
> 反例必须是**明确会被拒绝**的案例，且拒绝理由能指到规则本身。

规则要尽量窄：一条 `rule/3` 配一个 `check_*` 谓词，不写"万能检查"。

---

## 6. 证据与 `[未验证]` 纪律

- 每次 `prolog_query` 的**查询原文**与**返回原文**都要逐字入档（局部用 `e_record/5`：Id/File/Query/Output/Status）。
- 报错也是证据：`time_limit_exceeded`、语法错、worker 报错的**原文照抄**，状态记 `unverified`。
- **超时熔断**：同一失败最多重试 1 次（可换查询措辞或换 file）；连续 3 次失败即停止，记缺口，转文档侧。
- **不得把没跑成的查询写成"预期结果"**。没跑成 = 标 `[未验证]`。
- 未核实的版本号 / 工具名 / 命令，必须在文中当场标 `[未核实]`。

---

## 7. 框架钉死签名

### 7.1 canonical 签名

**以下签名由框架钉死，不得自创变体。** 参数个数、参数顺序、值域一律照抄；
自定义检查谓词（`violates/2`、`completeness_violation/2` 等）可以自起名，但这 5 个 **不行**。

```prolog
% 1) 规则变更审计（由规划者维护，见 §8）
rule_change(Id, Action, RuleId, Reason, Evidence,
            PosExample, NegExample, Version, Actor).
%    Action ∈ {add, modify, remove, downgrade, inherit, mark_inapplicable}

% 2) 受控探针（执行前提见 §7.2 的 P1..P5）
probe(Id, RuleId, M, F, Output, Verdict, Timestamp).
%    Verdict ∈ {rule_too_strict, rule_correct, inconclusive}

% 3) 规则判定
judge_rule(Id, TAspect, JudgeTool, Version, IntentNote).
%    IntentNote 必须写明两件事：
%      (a) 它形式化了 T 的哪一部分；
%      (b) 残余 intent gap 是什么。

% 4) 保真等级
fidelity_level(Layer, Level).
%    Level ∈ {direct, simulation, rule, human, unverified}
%    等级序：direct > simulation > rule > human > unverified

% 5) 残余缺口
gap(Layer, Description).
```

**「等级不得上传」写成可查询规则（照抄）**：

```prolog
fidelity_rank(direct, 5).
fidelity_rank(simulation, 4).
fidelity_rank(rule, 3).
fidelity_rank(human, 2).
fidelity_rank(unverified, 1).

% 上层等级 <= 支撑它的下层最低等级；违反即违规
fidelity_upload_violation(Upper, Lower) :-
    fidelity_rank(Upper, RU),
    fidelity_rank(Lower, RL),
    RU > RL.
```

查询示例（`fidelity_upload_violation/2` 既是检测谓词也是违规检测）：

- 应成立：`fidelity_upload_violation(direct, unverified).`（5 > 1，上层 direct 高于下层 unverified → 违规）
- 不应成立：`fidelity_upload_violation(simulation, direct).`（4 ≤ 5 → 合法）
- 层级图级检查：对每条 `supports(Lower, Upper)`，都不得 `fidelity_upload_violation(LU, LL)`（见 §9.1）。

### 7.2 受控探针的五前提 P1..P5（`probe/7` 的执行前提）

`probe/7` 只有在**五条同时满足**时才允许写入；任一条不满足 → 结论不得用作审计依据。

| 编号   | 前提   | 具体含义                                                                                                                                                                                                            |
| ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1** | 单变量 | 只改 M 或 F **之一**，其余要素一字不动                                                                                                                                                                              |
| **P2** | 同源   | M 与 F 与正式层同源（同一份物料、同一条工具调用路径），不得手搓输入                                                                                                                                                 |
| **P3** | 逐字   | `Output` 逐字记录，不得摘要、不得润色、不得"预期结果"                                                                                                                                                               |
| **P4** | 三值   | `Verdict ∈ {rule_too_strict, rule_correct, inconclusive}`；判据固定：<br>`rule_too_strict` = 规则拒绝了在正式层本应通过的案例；<br>`rule_correct` = 规则判定与正式层一致；<br>`inconclusive` = 证据不足以定位到规则 |
| **P5** | 可回溯 | `Timestamp` 必填，且 `RuleId` 回指被探的规则                                                                                                                                                                        |

### 7.3 `IntentNote` 的写法

`judge_rule/5` 的第 5 位**不是可选项**。模板：

```
'形式化了 T 中「……」（这一部分）；残余 intent gap：……（这一部分没被形式化/无法形式化）。'
```

示例（照抄）：

```prolog
judge_rule(j1, 'T: 规则签名不自创变体', prolog_query, v2,
           '形式化了 T 中「签名元数一致」这一部分；残余 intent gap：未形式化「重命名后语义是否等价」').
```

---

## 8. 职责边界

| 文件                  | 谁维护     | 放什么                                                                                                           | **不放什么**                            |
| --------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `meta/prolog/main.pl` | **规划者** | **全局层级图**（`layer/7`、`refines/2`、`supports/2`、`evidence_source/2`）与 **`rule_change/9` 的正式变更记录** | ——                                      |
| `meta/prolog/exec.pl` | 执行 agent | 局部 `R_sub`（本轮检查谓词）、局部 `fact/4`、局部 `E`（查询记录）、局部查询/自检                                 | **不含全局层级图，也不含全局 R 变更权** |

- **R 的审计与更新是规划层职责**：执行 agent 可以**提议**规则（写进自己的 `exec.pl`），
  但不得在 `main.pl` 里增删改规则，也不得自建一份并行的全局层级图。
- 执行 agent **只读自己路径下与 `spec` 指定的文件**；`meta/prolog/main.pl` 与 `task.md` 不读不写。
- 你自己的 `exec.pl` 里的 `fixture_*` 只是反例小夹具，**不是**层级图；命名为 `fixture_*` 就是为了不冒充。

---

## 9. 可照抄骨架

### 9.1 层级骨架（`layer/7`，≤60 行）

```prolog
/* ---- 9.1 层级骨架：layer/7 六要素齐全 + 关系 + 完整性检查 ---- */
:- discontiguous fact/4, layer/7, gap/2, fidelity_level/2.

/* 事实：没核实标 unverified；Statement 不得编造 */
fact(f1, 'Statement 原文摘要', '真实来源（文件+章节 / 查询返回原文）', verified).
fact(f2, '待核实说法', '暂无来源', unverified).

/* 层：layer(Id, T, M, F, E, R, V) —— 六个位置都必须非空 */
layer(l_evidence,
      'T: 判定必须落在可复算的证据上',
      'M: .md / .pl 文件文本与查询返回',
      'F: 读文件 + 逐条比对 + prolog_query',
      'E: prolog_query 查询原文与解',
      'R: 六要素齐全、签名一致、AC 逐条判定',
      'V: prolog_query + 自检清单').

layer(l_rule, 'T: ...', 'M: ...', 'F: ...', 'E: ...', 'R: ...', 'V: ...').

/* Upper 精化 Lower；Lower 支撑 Upper */
refines(l_rule, l_evidence).
supports(l_evidence, l_rule).

/* 每层有 E 来源 */
evidence_source(l_evidence, 'e_record 查询原文（prolog_query 返回逐字）').
evidence_source(l_rule, 'rulesub 钉死的签名清单').

/* 保真等级：direct > simulation > rule > human > unverified */
fidelity_level(l_evidence, direct).
fidelity_level(l_rule, rule).
fidelity_rank(direct, 5). fidelity_rank(simulation, 4). fidelity_rank(rule, 3).
fidelity_rank(human, 2). fidelity_rank(unverified, 1).
gap_required_level(rule). gap_required_level(human). gap_required_level(unverified).

/* 用了 rule/human/unverified 就必须写 gap */
gap(l_rule, '残余 intent gap：只比对签名元数，未证明语义等价。').

/* 等级不得上传：上层等级 <= 支撑它的下层最低等级 */
fidelity_upload_violation(Upper, Lower) :-
    fidelity_rank(Upper, RU), fidelity_rank(Lower, RL), RU > RL.

/* 完整性检查：六要素非空 / 有 E 来源 / 有 gap / 无环 / 不上传 */
completeness_violation(L, empty_element) :-
    layer(L, T, M, F, E, R, V),
    ( T == '' ; M == '' ; F == '' ; E == '' ; R == '' ; V == '' ).
completeness_violation(L, no_evidence_source) :-
    layer(L, _, _, _, _, _, _), \+ evidence_source(L, _).
completeness_violation(L, missing_gap) :-
    fidelity_level(L, Lev), gap_required_level(Lev), \+ gap(L, _).
completeness_violation(Upper, fidelity_upload) :-
    supports(Lower, Upper), fidelity_level(Lower, LL), fidelity_level(Upper, LU),
    fidelity_upload_violation(LU, LL).
completeness_violation(L, refine_cycle) :- refine_cycle(L).
refine_cycle(X) :- refines(X, X).
refine_cycle(X) :- refines(X, Y), refines(Y, X).
refine_cycle(X) :- refines(X, Y), refines(Y, Z), refines(Z, X).
```

### 9.2 规则骨架

```prolog
rule(RuleId, '一句话规则', check_predicate).

case(ok_case,  some_shape(legal)).
case(bad_case, some_shape(illegal)).

violates(RuleId, C) :- case(C, some_shape(X)), illegal_shape(X).
pos(RuleId, ok_case).
neg(RuleId, bad_case).

all_pos_ok :- forall(pos(R,C), \+ violates(R,C)).
all_neg_ok :- forall(neg(R,C),  violates(R,C)).
```

### 9.3 验证你的规则库（实跑 5 条查询）

把下面 5 条查询贴在 `prolog_query`、`file` 指向你的规则库，逐条确认：

| #   | 查询原文                                                     | 期望解         | 说明                   |
| --- | ------------------------------------------------------------ | -------------- | ---------------------- |
| Q1  | `all_pos_ok.`                                                | 有解（`true`） | 全部正例都未被规则拒绝 |
| Q2  | `all_neg_ok.`                                                | 有解（`true`） | 全部反例都被规则拒绝   |
| Q3  | `rule_change_valid(rc1).`                                    | 有解           | 合法审计记录通过       |
| Q4  | `rule_change_valid(rc_bad).`                                 | **无解** `[]`  | 非法审计记录被拒       |
| Q5  | `violates(r1_fidelity_no_upload, case_ok_rule_over_direct).` | **无解** `[]`  | 正例案不得被规则拒绝   |

上表 5 条已在 `examples/sample-rules.pl` 上实跑：Q1..Q3 有解、Q4 与 Q5 无解，与期望一致。
若你改动规则或夹具，**必须重跑这 5 条**；跑不出与期望一致的结果就改夹具，不要把期望当结果。
期望写反的典型错误：把「反例被拒」写成 `violates` 有解却没核对 `all_pos_ok` 是否仍然成立。

### 9.4 写前自检清单

- 每个谓词首参是分派值 / 键，不是路径（§12.1）；每个公开谓词写了 mode 与 determinism 注释（§12.2）。
- 每条规则上方有一行非形式化意图注释（§12.3）；写不出意图的规则直接删。
- 框架钉死的 5 个签名逐参数一致，没有自创变体（§7.1）。
- `fact/4` 的 `Status` 只在 `{verified, unverified}` 里；没核实的一律 `unverified`（§3）。
- `layer/7` 六位非空；每层有 `evidence_source/2`；用了 `rule`/`human`/`unverified` 就写了 `gap/2`（§4）。
- 规则带正例与反例，且 §9.3 的 5 条查询跑出与期望一致的结果。
- 依赖走 `main.pl` / `exec.pl` 的路径边界：全局层级图与 `rule_change/9` 不在 `exec.pl` 里（§8）。
- 引用未核实的版本号 / 工具名 / 命令处已标 `[未核实]`；没跑成的查询标 `[未验证]`（§6）。

---

## 10. 反模式（照抄时最容易踩的）

1. 自创签名（比如把 `rule_change/9` 写成 6 个参数）→ 与规划者 `main.pl` 冲突。
2. `fact` 写 2 个参数、`layer` 写 2 个参数 → 回退到旧版，六要素丢失。
3. 没跑成的查询写成"预期结果"或直接标"通过"。
4. 反例写成「规则对它无解」→ 那不是反例，是没测到。
5. 用了 `rule` / `human` / `unverified` 却不写 `gap/2`。
6. 上层保真等级高于支撑它的下层（等级上传）。
7. 在 `exec.pl` 里自建全局层级图 / 自行增删全局规则（越权，R 审计归规划者）。
8. `judge_rule/5` 的 `IntentNote` 只写"符合要求"，不写形式化了 T 的哪部分、残余 gap 是什么。
9. `probe/7` 一次改两个变量（违反 P1），或 `Output` 写摘要（违反 P3）。

---

## 11. 触发条件与边界

**何时加载本技能**（满足任一即加载）：

1. 要写「可判定的规则」（门禁、不变量、验收断言、审计记录）而不是写一段脚本。
2. 需要一个能被 `prolog_query` 反复复算的知识库（`.pl` 文件 = 真相源，磁盘为唯一状态）。
3. 要把一段文字规则（`rulesub`）落成「检查谓词 + 正例 + 反例」。
4. 要写 `rule_change/9`、`probe/7`、`judge_rule/5`、`gap/2`、`fidelity_level/2` 这类审计记录。
5. 多 agent 协作、每个 agent 有各自的 `.pl` / `.md` 归属文件（要防跨权写入）。

**不覆盖什么**（越界请另开技能 / 另开任务）：

- 不判断规则本身过严 / 太松 / 合理 —— 那是规划者的事，本技能只负责**写对**。
- 不负责找六要素（T/M/F/E/R/V 由规划者写死在 `rulesub`），本技能只负责**落点**。
- 不评测、不打分、不宣称目标达成（见 §13.3 轴分离）。
- 不覆盖 Prolog 之外的规则引擎（Datalog 变体、SQL、业务规则引擎）的语法细节。
- 不做性能调优到毫秒级；只给「预算 + table + 首参索引」这三条最低限度防挂死手段。

---

## 12. 谓词契约与文件写法

### 12.1 首参放分派值（索引设计）

SWI 按**首参**做子句索引。把「分派值 / 主体 / 键」放第一位，查询才能直接进子句，否则退化成全表遍历：

```prolog
% 对：首参是分派值
gate(executor, 'meta/prolog/exec.pl', write, allowed).
rule(r1_fidelity_no_upload, '上层等级不得高于下层', check_fidelity_no_upload).
fact(f1, '...', '...', verified).
% 错：首参是路径，按 Agent 查就是全表扫
writable('meta/prolog/exec.pl', executor, write).
```

### 12.2 mode 与 determinism 注释（每个公开谓词都要写）

```prolog
% mode: gate(+Agent, +Path, +Action, -Verdict)
%        + 已实例化   - 未实例化   ? 可能已绑也可能未绑
% determinism: det      恰好一解，无回溯点
%              semidet   0 或 1 解
%              nondet    0..N 解
%              multi     >=1 解
```

规矩：① 声明 `det` 就意味着调用方可安全依赖「无回溯点」；实现变成 `nondet` 时注释必须同步改。
② 成员式事实表（`owner/2`）在首参绑定下是 `det`，未绑定时是 `nondet` —— 按你**实际写下**的调用约定写。

### 12.3 每条规则旁的「非形式化意图」注释

**每条**规则上方必须有一行自然语言意图，说明「它在管什么、违反了会怎样」：

```prolog
% 意图：执行 agent 只能写自己名下的文件；跨权写入必须在写文件（F）之前就被拒。
check_no_cross_write :-
    \+ gate(executor, 'meta/prolog/main.pl', write, allowed),
    gate(executor, 'meta/prolog/exec.pl', write, allowed).
```

写不出意图的规则，通常是**把实现细节当成了规则**，该删。

### 12.4 命名与分组

- 规则 / 检查谓词用动词或判断式（`check_*`、`violates/2`、`gate/4`）；事实表用名词（`owner/2`、`layer/7`、`fact/4`）。
- 检查谓词统一收集到一个总闸（`gate_all/0` 或 `run_checks/1`），便于一把跑完。
- 文件内按节分组，节头用可 grep 的分隔条；一个谓词只有一个职责。

### 12.5 模块与导出清单

单文件小知识库**不必**写 `:- module/2`（直接 consult 最省事）。确实要模块化时，导出清单只列公开谓词，内部辅助不导出：

```prolog
:- module(exec_rules, [gate/4, check_no_cross_write/0, gate_all/0]).
% 内部辅助（owner/2、agent_action/2）不导出。
```

---

## 13. 规则三档与固定顺序

### 13.1 三档（写规则时先归位）

| 档                 | 何时生效                         | 典型形态                   | Prolog 落点                    |
| ------------------ | -------------------------------- | -------------------------- | ------------------------------ |
| `pre` 前置门禁     | **F 之前**（动手写文件前就过闸） | 权限、边界、输入完整性     | `layer(R, pre)` / `gate_all/0` |
| `post` 动态断言    | **F 之后**（材料齐了才断言）     | 「某产物已存在且可复算」   | 断言写进 `exec.pl`，附查询原文 |
| `invariant` 不变量 | **始终成立**                     | 轴分离、三档齐全、量级下限 | 常量检查谓词、`axis_proves/2`  |

### 13.2 固定顺序（不得跳步、不得换序）

```
M（读 spec / 写死 T、M）
  →  R/V 逻辑检查（在 exec.pl 上跑正例与反例）
  →  F（写交付物：write_file / edit_file）
  →  E（在交付物上实跑，逐字记查询原文与解）
  →  对照 T（对照 T 的原文，不是对照「查询通过」）
  →  结论
```

用谓词把它钉死，别靠记忆：

```prolog
% 意图：流程顺序写死为 1..6，不得跳步换序。mode: flow(+Step, -Name) det
flow(1, m_target).
flow(2, rv_logic_check).
flow(3, f_execute).
flow(4, e_evidence).
flow(5, compare_target).
flow(6, conclusion).
```

### 13.3 轴分离：**R/V 通过只证逻辑轴，不证 T 为真**

| 轴           | 它证明什么                                         | 谁证明                             |
| ------------ | -------------------------------------------------- | ---------------------------------- |
| 逻辑正确性轴 | 规则库自洽：正例成立、反例被拒、无语法错误、无矛盾 | 唯一手段是 `prolog_query` 实跑     |
| 目标层保真轴 | `T` 文本描述的**那件事**是否真的发生了             | 只能靠「对照 T 原文 + 证据」逐条判 |

**禁止写法**（出现即违规）：`因为 prolog_query 通过，所以目标达成` / `查询成功 => T 为真` / `gate_all 成立 => 任务完成`。
**唯一合法写法**：`prolog_query 结果只证明逻辑轴；T 是否达成另判，判定依据是 <证据路径 + 章节>`。

```prolog
% 意图：把两条轴分开登记，二者证明的东西不同，禁止合并。mode: axis_proves(?Axis, -What) det
axis_proves(logic,    '正反例实跑结果：规则库逻辑自洽').
axis_proves(fidelity, '是否达成 T：需对照 T 单独判定，不由任何 prolog_query 推出').
```

---

## 14. 常见坑清单（16 条，固定格式：症状 → 修法 → 对应规则）

1. **症状**：谓词该有 3 个解，查询只回 1 个，且不报错 → **修法**：查子句里的 `!`，删掉它，分支改 `(Cond -> Then ; Else)` → 对应规则「禁红 cut」。
2. **症状**：`\+ p(X)` 恒成功，业务上本该判否 → **修法**：先用生成器把 `X` 绑住再否定（`gen(X), \+ p(X)`）→ 对应规则「否定只在充分实例化时可用」。
3. **症状**：有环依赖的递归查询挂死 / 超时 → **修法**：递归谓词加 `:- table 谓词/元数.`（变体写法 `[未核实]`），并配带预算查询 → 对应规则「递归必须 table + 预算」。
4. **症状**：查询慢、日志显示遍历全表 → **修法**：把分派值 / 主体挪到**首参**（§12.1）→ 对应规则「首参为索引键」。
5. **症状**：规则永远不成立，编译期有 `Singleton variables: [Sign]` → **修法**：按告警逐条改 typo，不用的变量改 `_` 前缀 → 对应规则「单例变量告警清零」。
6. **症状**：同一次会话里第二次查询结果与第一次不同 → **修法**：删掉 `assert/retract` 的全局用法，改成参数传入 + 返回值 → 对应规则「assert 不作全局状态」。
7. **症状**：`X + 1 is 3` 报错，约束无法反向求解 → **修法**：`use_module(library(clpfd))`，改 `#=` / `#=<` / `ins` / `labeling` → 对应规则「整数关系用域约束」。
8. **症状**：一次查询后 worker 卡死，后续查询全 `time_limit_exceeded` → **修法**：递归 / 枚举查询一律包 `call_with_time_limit/2` 或 `call_with_inference_limit/3`；已卡死就换措辞**最多再试 1 次**，仍失败记 `gap/2` → 对应规则「搜索目标必须带预算」。
9. **症状**：文档写「prolog 查询通过，故目标达成」 → **修法**：拆两条轴分别记录，逻辑轴归 `judge_rule/5`，保真轴归 `fidelity_level/2` → 对应规则「轴分离」（§13.3）。
10. **症状**：下游直接抄上游的 `verified` 当自己结论 → **修法**：等级不上传，自己跑；跑不了写 `unverified` → 对应 `fidelity_upload_violation/2` + `completeness_violation(_, fidelity_upload)`。
11. **症状**：覆盖了 `main.pl` / `task.md`，证据链被污染 → **修法**：写前先跑 `gate/4` 判 `allowed`；越权即 `forbidden` → 对应 §8 职责边界 + `check_no_cross_write`。
12. **症状**：证据档写着「测试通过」，但没有查询原文，或查询其实没跑 → **修法**：逐字贴 Query + 返回原文；跑不成写 `[未验证]` + 报错原文 → 对应 §6 与 `fact/4` 的 `Status`。
13. **症状**：用 `format('OK')` 打印一句就当步骤成功 → **修法**：改成谓词成功 / 失败，让查询解本身说话 → 对应规则「不用 format 代替关系」。
14. **症状**：`findall` 结果比对的断言偶发失败 → **修法**：`findall` 后 `sort/2`，或直接用 `setof/3`；不要依赖子句顺序 → 对应规则「枚举结果先排序」。
15. **症状**：欠定的 5 个解被 `once/1` 压成 1 个，读者以为唯一 → **修法**：报「N 个解」并全列 → 对应规则「欠定报 N 个解」。
16. **症状**：矛盾出现后文档仍写「通过」 → **修法**：`contradiction/1` 出解即 `no solution`，报最短冲突推导，**禁偷改前提** → 对应规则「矛盾停下报告」。

---

## 15. 完整模板

### 15.1 最小 `meta/prolog/main.pl` 骨架（规划者用，≤45 行）

```prolog
/*  meta/prolog/main.pl —— 规划者逻辑世界（最小骨架；照抄后换事实）  */
:- discontiguous goal/1, fact/4, layer/7, ac/4.
:- dynamic evidence_source/2, gap/2, fidelity_level/2.

% 意图：目标一句话；非空是门禁前置项之一。mode: goal(-Text) det
goal('一句话说清这轮要达成什么').

% 意图：事实带来源与状态，没核实就标 unverified。mode: fact(+Id,-Stmt,-Src,+Status) det
fact(f1, '已核实的说法', '文件+章节 / 查询返回原文', verified).
fact(f2, '未核实说法', '暂无来源', unverified).

% 意图：每层六要素齐全（T/M/F/E/R/V 均非空）。mode: layer(+Id,?,?,?,?,?,?) det
layer(l_task, 'T', 'M', 'F', 'E', 'R', 'V').

% 意图：验收标准必须可判定；判不了就不许开工。mode: ac(+Id,-Crit,+Judge,+Status) det
ac(ac1, '验收标准原文', read_file_check, pending).
ac_judge_ok(J) :- J == read_file_check.
ac_judge_ok(J) :- J == prolog_query.

fidelity_rank(direct,5). fidelity_rank(simulation,4). fidelity_rank(rule,3).
fidelity_rank(human,2).  fidelity_rank(unverified,1).
gap_required_level(rule). gap_required_level(human). gap_required_level(unverified).

% 意图：保真等级不得上传。mode: upload_violation(+Upper,+Lower) semidet
upload_violation(U, L) :- fidelity_rank(U, RU), fidelity_rank(L, RL), RU > RL.

% 意图：矛盾检测——出解即停手报冲突，禁偷改前提。mode: contradiction(-X) nondet
contradiction(empty_field(L))   :- layer(L,T,M,F,E,R,V), (T=='';M=='';F=='';E=='';R=='';V=='').
contradiction(missing_evidence(L)) :- layer(L,_,_,_,_,_,_), \+ evidence_source(L,_).
contradiction(missing_gap(L))   :- fidelity_level(L,Lv), gap_required_level(Lv), \+ gap(L,_).
contradiction(upload(U,L))      :- upload_violation(U,L).
contradiction_free :- \+ contradiction(_).

% 意图：前置门禁——目标非空 + 层级齐 + 验收标准可判 + 无矛盾，才许进 F。mode: gate_all det
gate_all :- goal(G), nonvar(G), layer(l_task,_,_,_,_,_,_),
            \+ (ac(_,_,J,_), \+ ac_judge_ok(J)),
            contradiction_free.
```

### 15.2 最小 `meta/prolog/exec.pl` 骨架（执行 agent 用，≤20 行）

```prolog
/*  meta/prolog/exec.pl —— 执行 agent 局部逻辑世界（不含全局层级图、不改全局规则） */
% 意图：所有权表；首参路径。mode: owner(+Path,-Agent) det
owner('meta/prolog/exec.pl', executor).
owner('task-exec.md', executor).
owner('meta/prolog/main.pl', planner).   % 执行 agent 只判不写

% 意图：Agent 只能写自己名下的文件，越权判 forbidden。mode: gate(+Agent,+Path,?V) semidet
gate(A, P, allowed)   :- owner(P, A).
gate(A, P, forbidden) :- owner(P, Other), Other \== A.

% 意图：R7 门禁——执行 agent 不可写 main.pl / task.md。mode: check_no_cross_write det
check_no_cross_write :-
    \+ gate(executor, 'meta/prolog/main.pl', allowed),
    gate(executor, 'meta/prolog/exec.pl', allowed).

% 意图：前置门禁总闸——写交付物之前必须成立。mode: gate_all det
gate_all :- check_no_cross_write.
```

### 15.3 三条完整规则示例（谓词定义 + 意图注释 + 正例 + 反例）

> 与 `examples/sample-rules.pl` 互补：那个文件演示 `rule/3` + `pos/2` + `neg/2` 的表格写法，下面三条演示**直接写检查谓词**的写法（三条为示意片段，未随附可实跑文件）。

**规则 A（pre 档 · 前置门禁）：跨权写入必须被拒**

```prolog
% 意图：每个文件只有一个属主；agent 只能写自己名下的文件，跨权写入在 F 之前就拒。
% mode: gate(+Agent, +Path, +Action, -Verdict)
% determinism: semidet
owner('meta/prolog/main.pl', planner).
owner('task.md', planner).
owner('meta/prolog/exec.pl', executor).
owner('task-exec.md', executor).
agent_action(planner, write).
agent_action(executor, write).
gate(A, P, Act, allowed)   :- agent_action(A, Act), owner(P, A).
gate(A, P, Act, forbidden) :- agent_action(A, Act), owner(P, O), O \== A.
```

- 正例：`?- gate(executor, 'meta/prolog/exec.pl', write, allowed).` → 期望成功
- 反例：`?- gate(executor, 'meta/prolog/main.pl', write, allowed).` → 期望**无解**
  （`gate(..., main.pl, write, forbidden)` 应成功，证明确是「判为越权」而非「查不到」）

**规则 B（invariant 档 · 不变量）：窗口内两任务不重叠（CLP(FD)）**

```prolog
% 意图：task1 占 2 槽、task2 占 3 槽，窗口 0..7，两者不重叠；用域约束不用 is/2，
%       关系要能反向求解、能枚举全部合法排期。
% mode: schedule(+S1, -S2)
% determinism: nondet
:- use_module(library(clpfd)).
schedule(S1, S2) :-
    S1 in 0..7, S2 in 0..7,
    S1 + 2 #=< S2, S2 + 3 #=< 8,
    label([S1, S2]).
```

- 正例：`?- schedule(0, S2).` → 期望 `S2 = 2`（首解）
- 反例：`?- schedule(6, S2).` → 期望**无解**

**规则 C（post 档 · 动态断言）：依赖可达性（`:- table` + 预算）**

```prolog
% 意图：reachable/2 求传递闭包；图中有环（b→c→d→b），左递归不加 table 不终止。
% mode: reachable(+From, ?To)
% determinism: nondet
:- table reachable/2.          % 指令变体写法 [未核实]
edge(a,b). edge(b,c). edge(c,d). edge(d,b).
reachable(X, Y) :- edge(X, Y).
reachable(X, Z) :- edge(X, Y), reachable(Y, Z).
```

- 正例（带预算）：`?- call_with_inference_limit(reachable(a, d), 100000, R).` → 期望成功
- 反例：`?- reachable(d, a).` → 期望**无解**
- `call_with_time_limit/2` 在部分构建下是否可用 `[未核实]`；二选一时优先 `call_with_inference_limit/3`。

---

## 16. references（一手来源）

1. **The Power of Prolog**（Markus Triska，`https://www.metalevel.at/prolog/`；各章页 URL 拼写 `[未核实]`）：
   - _Purity_：纯谓词、`\+` 与实例化、关系式写法（本文件 §12、§14 的依据）。
   - _Coding Horror_：红 cut、副作用、`assert/retract` 一类「看着能跑」的写法。
   - _Efficiency_：子句索引与参数顺序（首参分派值）、避免无效回溯点。
   - _Memoization_：表格化与左递归不终止。
   - _CLP(Z)/CLP(FD)_：`#=` / `ins` / `labeling`，整数关系为何不用 `is/2`。
2. **Covington, Leuschel, Bagnara 等，《Coding Guidelines for Prolog》**，`arXiv:0911.2899`：
   谓词命名、mode / determinism 注释约定、模块与导出规范、单例变量与 cut 使用规范（具体条号 `[未核实]`）。
3. **SWI-Prolog 手册**（`call_with_time_limit/2`、`call_with_inference_limit/3`、`table/1`、`forall/2`、`findall/3`、风格检查机制）：
   本环境不可达；`:- table` 指令变体与风格检查 flag 名一律 `[未核实]`。
