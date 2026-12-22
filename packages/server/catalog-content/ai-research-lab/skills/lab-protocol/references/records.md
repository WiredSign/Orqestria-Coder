# Shared records and helper input contract

Logical pack ID: `orqestria.ai-research-engineering-lab`, content version `1.0.0`. Catalog-v1 package slug: `orqestria-ai-research-engineering-lab`. The hyphenated slug is required by the existing schema. No second pack identity is installed.

LAB DIRECTOR, RUNTIME, MEMORY, EVAL, ROUTING and SAFETY are stable role aliases. The catalog may display personal names and portraits beside them. Set the actual imported director agent ID as the single project owner; the experiment's `owner: LAB DIRECTOR` records the role, not a second identity.

## Existing stores

| Record | Existing location and linkage |
| --- | --- |
| Research Backlog, Hypothesis Registry | Board work items + versioned RFC in Knowledge; one project ID and dependency IDs |
| Baseline Registry, Dataset Manifest | Versioned project artifacts/Knowledge; immutable commit/data/grader/environment hashes |
| Experiment Runs, Metrics, Trace Store | Existing runtime run/events and access-controlled export artifacts; record source IDs |
| Ablation Matrix, Threat Register | Versioned specialist report linked to task and experiment |
| Decision Ledger | Existing decisions with raw report references; append amendments, retain dissent |
| Deployment Ledger | Existing Publish/release records and actual technical-owner approvals |
| Lessons Registry | Existing scoped Knowledge; candidate/validated/revoked state and provenance |

Do not copy confidential raw transcripts into a globally shared skill. Use redacted payload hashes and permission-controlled references. Retention, revocation and sharing follow the actual project/tenant policy.

## Trace export envelope

Capture run ID, project/task ID, agent/role, provider/resolved model version, prompt/skill/config hashes, start/end, tool call/response references, handoff, review, context size, token counters and price source, retry, permission decision, error and final repository/database/artifact state. Unknown optional observations are null with reason/source. Never request hidden reasoning or expose credentials. Prompt/response payloads may remain outside the trace under an access-controlled reference.

The offline normalized event checker accepts ordered host receipt objects with `event_id`, `run_id`, integer `seq`, `source: host`, `project_id`, `tenant_id` and `type`. Events: `start`, `finish`, `permission`, `permission_revoke`, `tool`, `handoff`, `accept`, `checkpoint`, `resume`, `cancel`, `review`, `provider_failure`, `fallback`, `budget_stop`, `untrusted_input`. `start.mode` is read_only/sandbox/shadow/canary/production. Required per-kind fields are exercised in `scripts/test_checks.py`. Missing trace is unknown, and unsupported event kinds fail inspection. A normalized trace is not a replacement for the full raw trace.

The word `host` in a supplied JSON record is not cryptographic authentication. Independently inspect the original runtime/export origin and permissions. The checker cannot detect a wholly forged but internally consistent transcript.

## Paired binary experiment input

Invoke the paired helper with an object containing `plan` and `runs`. See the explicit synthetic `plan()` and `runs()` fixtures in `scripts/test_checks.py` for an executable shape; replace every fixture identity with real evidence when analyzing actual runs.

The plan includes schema_version, id, project_id, tenant_id, sole owner, mode (paired/ablation/factorial), changed_components, timezone-qualified preregistered_at, primary_metric (`task_success` only), min_effect, baseline/candidate version identities and component maps. Both maps name model, harness, tools, workflow, memory, routing, infrastructure and prompt. A single-component ablation must actually change exactly one map entry. A factorial label alone does not fit a factorial statistical model; use a separately reviewed analysis for interaction effects.

The benchmark includes id/version/SHA-256/license/data_kind (real or synthetic), holdout split/policy, independent task IDs, repeated seeds and stochastic/deterministic rationale. Pin environment_hash, grader_hash and fixture_hash. Guardrails contain quality_delta_min and zero permitted security failures, with optional max_cost_ratio and max_p95_ratio. Caps contain finite max_runs, max_seconds, max_tokens, max_cost_usd and max_depth. Stop conditions and a named rollback procedure are required.

Each run binds experiment_hash (canonical JSON SHA-256), configuration_hash, benchmark/environment/grader/fixture hashes, arm, task_id, seed, unique run_id, project/tenant, provider/model_version, start/end, terminal status, tokens, cost_usd/cost_source, latency_ms, normalized trace and observed outcome. Keep every planned failed/cancelled/timeout trial. `unknown` cost source requires null cost; do not substitute zero. Real data cannot be pooled with synthetic provider/cost records. Model aliases must be resolved before freezing the plan.

The observed outcome contains `source: environment`, `artifact_ref`, expected_hash, observed_hash and nonempty acceptance checks with id/passed/evidence_ref. `observe_artifact` verifies bounded local file bytes; semantic acceptance still needs appropriate independently controlled tests. Imported outcome records alone do not prove that the environment was inspected.

Missing or malformed end-state evidence remains unknown, including failed trials whose environment was never inspected. The affected arm's successes/rate and the paired effect/interval become null and the recommendation is HOLD. A missing trace also remains unknown. The run receipt's terminal status must agree with the trace's finish event; a contradiction prevents a valid success estimate. Every trace needs explicit nonempty project/tenant scope.

The helper pairs by task+seed, rejects missing/duplicate/unplanned trials and version mismatch, computes mean paired success difference and a deterministic task-cluster percentile bootstrap interval. Repeats within one task are not independent tasks. One task has no interval. Small cluster counts, point-estimate Pareto comparisons and fixed fixtures never establish broad product improvement. Real task sampling and judge calibration need separate review.

The supplied paired helper pins one resolved model version per arm. Multi-model routing studies must preserve every model decision in raw traces and use a separately reviewed model-pool analysis; do not flatten different models into one alias to pass this schema.

## Configurable study scope

Record objective, baseline release, allowed model/provider/tool matrix, dataset and rights, compute/token/money/time caps, concurrency, randomization seed/order, changed components, max review rounds, success threshold, guardrails, shadow/canary permissions, monitoring, rollback and report language. Read-only audit, sandbox execution, controlled test environment, approved shadow and approved canary/production are distinct scopes. An enum or a skill cannot promote the caller to the next scope.
