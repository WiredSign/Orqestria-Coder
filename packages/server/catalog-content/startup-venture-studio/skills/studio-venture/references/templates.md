# Role deliverable templates

Use the relevant operation only. For every field retain source/assumption labels; unknown inputs remain open questions. These templates are drafts until their quality gates pass.

## venture.brief

Record a bounded venture research mandate

Inputs: input_mode, idea_or_problem, known_context.

Output fields:
- project_id: supply source-linked content, or state the missing evidence.
- business_owner: supply source-linked content, or state the missing evidence.
- objective: supply source-linked content, or state the missing evidence.
- ICP: supply source-linked content, or state the missing evidence.
- constraints: supply source-linked content, or state the missing evidence.
- non_goals: supply source-linked content, or state the missing evidence.
- success: supply source-linked content, or state the missing evidence.
- open_questions: supply source-linked content, or state the missing evidence.

Quality gate: One project ID, one accountable VENTURE; missing budget never authorizes spending. Ideas remain hypotheses until evidence supports them.

Test case: An imported Opportunity Card with no interviews must remain an unvalidated input.

## venture.hypothesis-map

Find the decision-driving uncertainty

Inputs: brief, evidence_register.

Output fields:
- hypotheses: supply source-linked content, or state the missing evidence.
- current_bottleneck: supply source-linked content, or state the missing evidence.
- ordered_tests: supply source-linked content, or state the missing evidence.
- stop_condition: supply source-linked content, or state the missing evidence.

Quality gate: Each task has owner, inputs, output and bound. No downstream conclusion assumes an unfinished upstream result.

Test case: With no buyer and elaborate product ideas, prioritize buyer evidence rather than feature refinement.

## venture.red-team

Obtain bounded independent challenge

Inputs: full_dossier, reviewer_identity, review_budget.

Output fields:
- findings: supply source-linked content, or state the missing evidence.
- critical_open: supply source-linked content, or state the missing evidence.
- decisive_tests: supply source-linked content, or state the missing evidence.
- review_status: supply source-linked content, or state the missing evidence.

Quality gate: Self-critique cannot be labeled independent review. A critical unresolved supported objection blocks advance.

Test case: At the review-round cap escalate or pause; do not silently mark approved.

## venture.gate-decision

Record a justified and authorized venture decision

Inputs: gate_evidence, review_findings, approval_record.

Output fields:
- decision_record: supply source-linked content, or state the missing evidence.
- gate_status: supply source-linked content, or state the missing evidence.
- next_action: supply source-linked content, or state the missing evidence.

Quality gate: Missing evidence blocks the relevant gate, not every harmless preparation task. Recommendation is distinct from authorization to execute.

Test case: An approved-looking PRD without a real approval record must not enter BUILD_HANDOFF.

## venture.exec-report

Synthesize a Hungarian decision report

Inputs: project_state, all_dossiers, cost_observations.

Output fields:
- executive_report: supply source-linked content, or state the missing evidence.
- 14_30_90_actions: supply source-linked content, or state the missing evidence.
- traceability_index: supply source-linked content, or state the missing evidence.

Quality gate: Missing score inputs are not imputed zero or full marks. Unmeasured cost/time is unknown, never free.

Test case: Two negative findings can be a successful research result despite no MVP recommendation.

## venture.dev-handoff

Transfer an approved MVP without changing business ownership

Inputs: approved_PRD, approval_record, technical_owner.

Output fields:
- ticket_package: supply source-linked content, or state the missing evidence.
- dependency_graph: supply source-linked content, or state the missing evidence.
- handoff_record: supply source-linked content, or state the missing evidence.

Quality gate: One project ID across tickets and evidence. Human approval and technical owner exist; no unresolved critical blocker.

Test case: Reject a handoff that lacks acceptance criteria or tries to replace VENTURE with a technical owner.

