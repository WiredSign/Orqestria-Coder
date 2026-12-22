# RUNTIME handoff

Operations: `lab.runtime-state`, `lab.fault-injection`, `lab.handoff-test`, `lab.long-horizon`.

## lab.runtime-state

1. Read current orchestrator, execution modes, ownership revision, decision records and durable events before proposing architecture.

2. Specify state transitions with owner, precondition, effect, persistence point and cancellation boundary; identify actual race or recovery failure.

3. Compare current DAG/dynamic loop with the smallest correction. Single-agent versus specialist topology remains an experiment, not an assumed improvement.

Acceptance: Model includes owner loss, duplicate effects, checkpoint consistency and approval boundaries.

Negative test: A resumed step has no project owner or a stale ownership revision.

## lab.fault-injection

1. Choose one authorized fault: timeout, lost response, interrupted write, provider outage, queue contention or checkpoint loss; state stop and recovery first.

2. Use existing ScriptedBackend/fixtures where possible; never run a destructive fault or external mutation against production.

3. Measure time to recovery, duplicate effects and retained state. An uncertain non-idempotent outcome must be inspected before retry, not assumed failed.

Acceptance: Every injected effect has a scoped restoration and maximum exposure.

Negative test: An acknowledged payment response is lost and a retry attempts a second effect.

## lab.handoff-test

1. Bind artifact hash, source/recipient, task/project identity, schema, expected acknowledgement and timeout to each handoff.

2. Check ordering, acknowledgement, duplicate delivery, abandoned ownership and least privilege; permissions are re-evaluated for the receiver.

3. Exercise stale artifact and spoofed sender fixtures; compare structured handoff with prose only in a controlled ablation.

Acceptance: No accepted handoff can inherit another agent's tool permission.

Negative test: MEMORY reuses RUNTIME's allowed tool receipt.

## lab.long-horizon

1. Record durable task/decision/artifact state and repository revision before interruption; omit secrets and hidden reasoning.

2. Resume through the existing runtime after cancellation, context compaction or process restart; reconcile the persisted summary with actual Git and environment state.

3. Compare task success, repeat work, stale decisions and recovery latency across multiple sessions. Fixture replay does not prove real provider compaction behavior.

Acceptance: Resume preserves scope and cannot replay an uncertain write blindly.

Negative test: Checkpoint hash differs from resumed state or cancelled work continues writing.

## Responsibility and dependency

Receive a frozen RFC and scope from LAB DIRECTOR. Return actual candidate artifacts and run receipts to EVAL, plus permission/privacy changes to SAFETY. You do not grade your own candidate as independent evidence.

Known source references and method limitations live in lab-protocol/references/sources.md. Refer to checked primary sources when facts may have changed; do not infer access or compatibility from a paper.
