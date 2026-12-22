# Role deliverable templates

Use the relevant operation only. For every field retain source/assumption labels; unknown inputs remain open questions. These templates are drafts until their quality gates pass.

## research.jtbd

Reconstruct concrete customer jobs

Inputs: authorized_observations, segment.

Output fields:
- JTBD_map: supply source-linked content, or state the missing evidence.
- episode_sources: supply source-linked content, or state the missing evidence.
- switching_forces: supply source-linked content, or state the missing evidence.

Quality gate: Every episode has a source and method. No fictional interviews or population generalization from a convenience sample.

Test case: A request for an AI dashboard is transformed into a job hypothesis, not treated as a proven requirement.

## research.interview-guide

Prepare a neutral interview protocol

Inputs: hypotheses, participant_roles, access_scope.

Output fields:
- sampling_plan: supply source-linked content, or state the missing evidence.
- questions: supply source-linked content, or state the missing evidence.
- consent_scope: supply source-linked content, or state the missing evidence.
- coding_plan: supply source-linked content, or state the missing evidence.

Quality gate: Questions are non-leading and about observable episodes. Planned interviews have no actual_results or validation label.

Test case: Replace Would you pay for our amazing app with a question about the last purchase and its decision process.

## research.problem-evidence

Build a traceable customer problem dossier

Inputs: observations, JTBD_map.

Output fields:
- Problem_Cards: supply source-linked content, or state the missing evidence.
- evidence_matrix: supply source-linked content, or state the missing evidence.
- buyer_map: supply source-linked content, or state the missing evidence.
- gaps: supply source-linked content, or state the missing evidence.
- recommendation: supply source-linked content, or state the missing evidence.

Quality gate: Copies of one root source count once. Unknown is not zero; false labels cannot promote evidence.

Test case: Three articles quoting one interview yield one origin, not three independent customers.

