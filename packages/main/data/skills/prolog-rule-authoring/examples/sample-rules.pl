/* ============================================================
   sample-rules.pl —— 「prolog-rule-authoring」示范规则库（可照抄起点）

   示范规则库：可照抄起点，配套 SKILL.md §9.3 的 5 条验证查询。

   用途：演示 SKILL.md 要求的全部写法：
     1) 框架钉死签名
     2) fact/4
     3) layer/7 + refines/2 + supports/2 + evidence_source/2 + 完整性检查
     4) rule/3 + 正例/反例（正例不被规则拒绝、反例被规则拒绝）
     5) rule_change/9 审计记录合法性
   ============================================================ */

:- discontiguous fact/4, layer/7, gap/2, fidelity_level/2, pos/2, neg/2, case/2, rule/3.

/* ---------- 1. 事实（fact/4：Statement 不得编造，没核实标 unverified） ---------- */
fact(f1, '§7.1 的 5 个签名由框架钉死，不得自创变体', 'SKILL.md §7.1', verified).
fact(f2, '本文件 5 条验证查询实跑：all_pos_ok / all_neg_ok / rule_change_valid(rc1) 有解，rule_change_valid(rc_bad) 与 violates(r1_fidelity_no_upload, case_ok_rule_over_direct) 无解', 'prolog_query 实跑返回原文', verified).
fact(f3, '未核实示例：本文件在其他 Prolog 实现上的可移植性', '暂无来源', unverified).

fact_status(verified).
fact_status(unverified).

/* ---------- 2. 保真等级（框架钉死序：direct > simulation > rule > human > unverified） ---------- */
fidelity_rank(direct, 5).
fidelity_rank(simulation, 4).
fidelity_rank(rule, 3).
fidelity_rank(human, 2).
fidelity_rank(unverified, 1).

level(direct). level(simulation). level(rule). level(human). level(unverified).

gap_required_level(rule).
gap_required_level(human).
gap_required_level(unverified).

/* 等级不得上传：上层等级 <= 支撑它的下层最低等级 */
fidelity_upload_violation(Upper, Lower) :-
    fidelity_rank(Upper, RU),
    fidelity_rank(Lower, RL),
    RU > RL.

/* ---------- 3. 层级图（layer/7 六要素齐全） ---------- */
layer(l_evidence,
      'T: 判定必须落在可复算的证据上',
      'M: .md / .pl 文件文本与查询返回',
      'F: 读文件 + 逐条比对 + prolog_query',
      'E: prolog_query 查询原文与解',
      'R: 六要素齐全、签名一致、AC 逐条判定',
      'V: prolog_query + 自检清单').

layer(l_rule,
      'T: 规则用它钉死的签名与值域，不自创变体',
      'M: SKILL.md §7 模板',
      'F: 按 sig_arity 比对元数、按值域比对 Action/Verdict/Level',
      'E: rulesub 钉死的签名清单',
      'R: r1_fidelity_no_upload + r2_gap_required + r3_rule_change_wellformed',
      'V: §9.3 的 5 条查询').

layer(l_doc,
      'T: 文档可被人直接照抄',
      'M: SKILL.md 全文',
      'F: 人读后判断可读性',
      'E: 人读判断（无查询记录）',
      'R: 无机器可查规则',
      'V: 人读复核').

/* Upper 精化 Lower；Lower 支撑 Upper */
refines(l_rule, l_evidence).
refines(l_doc, l_rule).
supports(l_evidence, l_rule).
supports(l_rule, l_doc).

evidence_source(l_evidence, 'e_record 查询原文（prolog_query 返回逐字）').
evidence_source(l_rule, 'SKILL.md §7.1 钉死签名清单').
evidence_source(l_doc, '人读判断，无查询记录').

fidelity_level(l_evidence, direct).
fidelity_level(l_rule, rule).
fidelity_level(l_doc, human).

/* 用了 rule/human/unverified 就必须写 gap */
gap(l_rule, '残余 intent gap：只比对签名元数，未证明语义等价。').
gap(l_doc, '残余 intent gap：人读不可复算，缺可查询证据。').

/* ---------- 4. 规则（rule/3）与检查谓词 ---------- */
rule(r1_fidelity_no_upload,
     '上层保真等级不得高于支撑它的下层等级',
     check_fidelity_no_upload).
rule(r2_gap_required,
     '用了 rule/human/unverified 就必须写 gap/2',
     check_gap_required).
rule(r3_rule_change_wellformed,
     'rule_change/9 记录必须 Action 合法且各字段非空',
     check_rule_change_wellformed).

/* --- R1 检查：案例形如 case(Id, upload(Upper, Lower)) --- */
case(case_ok_rule_over_direct,     upload(rule, direct)).
case(case_ok_human_over_rule,      upload(human, rule)).
case(case_bad_direct_over_unverified, upload(direct, unverified)).
case(case_bad_simulation_over_human,  upload(simulation, human)).

violates(r1_fidelity_no_upload, Case) :-
    case(Case, upload(Upper, Lower)),
    fidelity_upload_violation(Upper, Lower).

pos(r1_fidelity_no_upload, case_ok_rule_over_direct).
pos(r1_fidelity_no_upload, case_ok_human_over_rule).
neg(r1_fidelity_no_upload, case_bad_direct_over_unverified).
neg(r1_fidelity_no_upload, case_bad_simulation_over_human).

/* --- R2 检查：案例形如 case(Id, gap_case(Level, present|absent)) --- */
case(case_ok_direct_no_gap, gap_case(direct, absent)).
case(case_ok_rule_with_gap, gap_case(rule, present)).
case(case_bad_rule_no_gap,  gap_case(rule, absent)).

violates(r2_gap_required, Case) :-
    case(Case, gap_case(Lev, absent)),
    gap_required_level(Lev).

pos(r2_gap_required, case_ok_direct_no_gap).
pos(r2_gap_required, case_ok_rule_with_gap).
neg(r2_gap_required, case_bad_rule_no_gap).

/* --- R3 检查：审计记录（签名照抄 SKILL.md §7.1，9 参数） --- */
rule_change(rc1, add, r1_fidelity_no_upload,
            '引入保真等级不上传规则',
            'skills/prolog-rule-authoring/SKILL.md §7.1',
            case_ok_rule_over_direct,
            case_bad_direct_over_unverified,
            v2, authoring_agent).

/* 反例夹具：Action 不在值域、Reason 为空 */
rule_change(rc_bad, nuke, r1_fidelity_no_upload,
            '', 'none', 'none', 'none',
            v2, authoring_agent).

rule_change_action(add). rule_change_action(modify). rule_change_action(remove).
rule_change_action(downgrade). rule_change_action(inherit).
rule_change_action(mark_inapplicable).

nonempty_atom(X) :- atom(X), X \= ''.

violates(r3_rule_change_wellformed, Id) :-
    rule_change(Id, Action, RuleId, Reason, Evidence, Pos, Neg, Version, Actor),
    ( \+ rule_change_action(Action)
    ; \+ forall(member(X, [RuleId, Reason, Evidence, Pos, Neg, Version, Actor]),
                nonempty_atom(X))
    ).

rule_change_valid(Id) :-
    rule_change(Id, _, _, _, _, _, _, _, _),
    \+ violates(r3_rule_change_wellformed, Id).

pos(r3_rule_change_wellformed, rc1).
neg(r3_rule_change_wellformed, rc_bad).

/* ---------- 5. 正反例总校验 + 层级完整性检查 ---------- */
all_pos_ok :- forall(pos(R, C), \+ violates(R, C)).
all_neg_ok :- forall(neg(R, C), violates(R, C)).

completeness_violation(L, empty_element) :-
    layer(L, T, M, F, E, R, V),
    ( T == '' ; M == '' ; F == '' ; E == '' ; R == '' ; V == '' ).

completeness_violation(L, no_evidence_source) :-
    layer(L, _, _, _, _, _, _),
    \+ evidence_source(L, _).

completeness_violation(L, missing_gap) :-
    fidelity_level(L, Lev),
    gap_required_level(Lev),
    \+ gap(L, _).

completeness_violation(Upper, fidelity_upload) :-
    supports(Lower, Upper),
    fidelity_level(Lower, LL),
    fidelity_level(Upper, LU),
    fidelity_upload_violation(LU, LL).

completeness_violation(L, refine_cycle) :- refine_cycle(L).

refine_cycle(X) :- refines(X, X).
refine_cycle(X) :- refines(X, Y), refines(Y, X).
refine_cycle(X) :- refines(X, Y), refines(Y, Z), refines(Z, X).

/* ---------- 6. 判定记录示例（judge_rule/5）：IntentNote 必写两部分 ---------- */
judge_rule(j1,
           'T: 规则签名不自创变体',
           prolog_query,
           v2,
           '形式化了 T 中「签名元数一致」这一部分；残余 intent gap：未形式化「重命名后语义是否等价」').
