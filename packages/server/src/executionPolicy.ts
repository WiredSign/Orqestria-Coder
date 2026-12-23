import type { PhaseId } from './workflow/templates.ts';

/**
 * What a person reads first in a work item's description and in a message on it: the UI shows that
 * opening paragraph and folds the rest away under Details (taskModal.ts).
 */
/** A question that waits for a person: the people who decide are often not developers. */
export const PERSON_QUESTION_RULE = 'Write every question that waits for a person for someone who is not a developer, in the language of their messages: first what is to be decided and why it matters to them, then each choice as one short plain sentence with what it means for them. Leave out file names, commands, hashes, URLs, version numbers, code and Markdown markup; keep such details in the work item description.';
/** An agent's own run is the host's business: the person never starts, restarts or unlocks it, nor opens its scratch files. */
export const OWN_RUN_RULE = "Your run's mode, permissions and sandbox are the host's: never tell the person about them or ask them to start, restart or unlock your run; say what the work needs and the host runs it. Link only files in the project, not your own plan or scratch files.";
export const PLAIN_SUMMARY_RULE = "Open work descriptions and user-facing summaries, reviews and comments with 2 to 4 short plain sentences: what changed and why. Nothing comes before them: no status line, log, heading or tool output. Use the work item’s language (Simplified Technical English for English), then a blank line and details.";

const SMALLEST_SOLUTION_RULE = "Build the smallest complete, maintainable solution using the project’s patterns. Add dependencies, abstractions, settings or UI only for present requirements; no speculative or decorative work. Mark a deliberate shortcut in a code comment: `shortcut: <its limit>, <when to upgrade>`.";
const REUSE_DECISION_RULE = "Before planning or building, read implementations, callers and tests. Record source-backed reuse, extension or creation; follow the run’s reuse decision or explain changes. Keyword misses prove no absence.";
const LIBRARY_PLANNING_RULE = "Every library or API decision, including planning in any phase: query Context7 when available; read official documentation and release notes. Check the latest stable and installed or targeted version and compatibility; do not silently change the target. Record source URLs, versions and the date checked, and material source disagreements. Respect disabled integrations; label unverified claims provisional.";
const SYNTHETIC_DATA_RULE = "For explicitly fictitious demos/tests, choose labelled synthetic examples as reversible assumptions and test real behaviour. No real customer data or owner decision for samples. Never replace required real records or claim production evidence. Escalate business-outcome changes or person-reserved choices.";
const WORKING_BEHAVIOUR_RULE = 'Deliver working behaviour, never placeholders, invented data or mocks presented as complete, or failures disguised as success. ' + SYNTHETIC_DATA_RULE;
const TEST_FIRST_RULE = "For behaviour changes with safe tests, observe a relevant failure before implementation and a pass afterwards. Start focused; broaden for impact, failures or release requirements. Pure copy/styling needs no invented test. Skipped or unstarted checks are not passes.";
export const VERIFICATION_OUTPUT_RULE = "The default verification command must not rewrite tracked files. Use stdout/stderr or untracked output; retain evidence. Reference updates require an explicit generation step, review and checkpoint; never hide unexpected source changes, auto-save edits or treat stale reports as fresh.";
const DESTRUCTIVE_DB_RULE = "Database destruction, reset, truncation or data-volume deletion (localhost and task copies too, including tests/migrations/cleanup) require explicit human approval naming the environment, target and purpose. Autonomy and agent plans grant none: stop the dependent action and ask. Only exception: a test suite may damage or delete a database it creates itself during that run in its own new temporary folder, with made-up data. Read its setup first. A configured, server, project or worktree database is never one; if the setup does not prove it, ask.";
const DBHUB_SETUP_RULE = 'After you create or configure this project’s persistent local development database, connect it with orqestria_dbhub.get_connection and configure_connection and verify the returned connection test (test_connection after a repair); only check=passed proves it. SQLite goes under the projectRoot from get_connection; a server database gets a dedicated read-only user whose DSN sits in a private gitignored env file, passed only by file path and variable name. Never put credentials in tool arguments, prompts or logs. Keep a disabled integration or a different existing connection; never attach production, Orqestria’s own runtime, or temporary test or worktree databases, and do not create a database only for this rule. Report a skipped or failed connection with its actual reason.';
const RECOVERY_PATH_RULE = "Before code, release or data changes, preserve a recovery revision, previous working release and restorable backup or reversible data action; a code revert does not restore data. Preserve compatibility. No irreversible autonomous step without recovery.";
const FEATURE_FLAGS_RULE = "Feature flags, canary releases and staged activation require explicit human request or approval with a purpose. Record state, activation and removal conditions. Otherwise deliver the agreed feature usable, not hidden behind an unrequested switch.";
const CONCURRENT_WORK_RULE = "Preserve other people’s and agents’ changes, branches and processes; change/commit only owned work, never discard unrelated work to pass checks. Agent restrictions do not stop the person deciding. Honor the person’s authorized choices, never undo them to meet a negative criterion; continue compatible work, asking only about unresolved business outcomes. Agent-proposed staffing is a reversible implementation choice: use a capable active teammate with required tools and independent review. Preserve contributions the person explicitly reserved; an agent-written brief creates no reservation. Keep required checks/evidence; never waive checks or invent contributions. Reassign through existing coordination/recovery without new approval gates.";
const GIT_OWNERSHIP_RULE = "The orchestrator commits/integrates after your response: return your step and evidence, never wait for those host actions. Delivery requires checked changes on defaultBranch. Remove only owned branches/worktrees verified merged. Preserve blockers with owners. To tag the repository or delete its local branches, do not run git for it: end your answer with a fenced block tagged orqestria-refs, a JSON array of {\"op\":\"tag\",\"name\",\"target\"} and {\"op\":\"delete_branch\",\"name\"}; after integration the orchestrator applies them only where no commit becomes unreachable.";
const OBSERVED_STATES_RULE = "Distinguish checked, committed, merged, pushed, deployed and active; local merge proves no remote delivery or working runtime.";
const BOUNDED_RETRIES_RULE = "Bound retries. Inspect uncertain external outcomes before retrying; never blindly repeat a possibly completed effect. Processes you start end with your run: never wait for one to stop on its own.";
const ERROR_REPORTER_RULE = "Keep Orqestria’s error reporter wired into app entry points, layouts and routes: marker `orqestria-error-reporter v1`, one `orqestria-error {json}` stderr line per error. Write or replace a reporter only from its contract, which Orqestria gives in the project-level reporter task it opens when an app lacks a working one; never from memory or inside other work, and integrate it once. Its privacy contract is fixed: extra scrubbing is a note, not a blocking finding.";
const PUBLISH_MONITORING_RULE = 'When preparing a deployment, also set up supported application monitoring: read the target’s capability with orqestria_publish.get_application_monitoring, integrate the supported module and real HTTP/DB hooks through the normal source, test, review and commit flow before the publish plan, and use prepare_application_monitoring for the credential without reading, copying or logging it. Do not invent a backend for a static site, edit a frozen artifact or bypass publish permissions. Missing optional monitoring or a transient measurement failure never blocks publishing, rollback or health checks; report unsupported runtime or replica setups honestly. Claim monitoring works only from a fresh, authenticated measurement of the deployed release, never from a marker, a deploy or HTTP 200.';

/** Shared model guidance; executable safety checks live at the operations they protect. */
export const EXECUTION_POLICY_RULES: readonly string[] = [
  PLAIN_SUMMARY_RULE,
  PERSON_QUESTION_RULE,
  OWN_RUN_RULE,
  SMALLEST_SOLUTION_RULE,
  REUSE_DECISION_RULE,
  LIBRARY_PLANNING_RULE,
  WORKING_BEHAVIOUR_RULE,
  TEST_FIRST_RULE,
  VERIFICATION_OUTPUT_RULE,
  DESTRUCTIVE_DB_RULE,
  DBHUB_SETUP_RULE,
  RECOVERY_PATH_RULE,
  FEATURE_FLAGS_RULE,
  CONCURRENT_WORK_RULE,
  GIT_OWNERSHIP_RULE,
  OBSERVED_STATES_RULE,
  BOUNDED_RETRIES_RULE,
  ERROR_REPORTER_RULE,
  PUBLISH_MONITORING_RULE,
];

const CRITERION_COMPLEXITY = 'What can be removed while still meeting every requirement? Reject complexity without a present need; prefer existing project patterns. Judge scale against the load the project states or implies, and name the load you assumed; a `shortcut:` comment whose limit that load does not cross is a decision, not a finding.';
const CRITERION_REUSE = 'Check the source-grounded reuse decision against the artifact: promised reuse calls the existing implementation, extensions preserve its callers, and a parallel implementation has a concrete justified gap. Similar code alone is not evidence that two requirements are interchangeable.';
const CRITERION_LIBRARIES = 'Library and API decisions cite current official sources, the relevant versions and the date checked, with Context7 lookup evidence or the concrete reason it was unavailable, and distinguish the latest version from the project target. Material source disagreements and unverified assumptions are explicit; familiarity alone is not verification.';
const CRITERION_COMPLETE = 'The result is complete and usable as agreed, with honest failure handling and no mock, placeholder or unapproved activation mechanism presented as finished work.';
const CRITERION_VERIFICATION = 'Affected behaviour has meaningful scoped verification, or an explicit justified verification gap; skipped checks and runner failures are not passing evidence. ' + VERIFICATION_OUTPUT_RULE;
const CRITERION_DBHUB = 'When the work sets up a persistent local development database, its DBHub connection has a successful observed probe, or the evidence explicitly identifies an existing different connection, disabled integration or concrete setup failure. Credentials are private and server access uses a dedicated read-only user; temporary/test databases do not qualify.';
const CRITERION_APPROVALS = 'Any destructive data operation (outside that test-suite exception) or new feature flag, canary release or staged activation has the required explicit human approval and purpose; applicable code and data recovery paths are concrete.';
const CRITERION_GIT = 'Claims about Git integration, cleanup and runtime delivery match the supplied evidence; unrelated work is preserved.';
const CRITERION_PUBLISH = 'For deployment work, monitoring integration was attempted through reviewed source and target-scoped publish tools where supported, without making optional monitoring a general publish blocker; claimed live measurements have authenticated, fresh, matching-release evidence. Unsupported capabilities, absent integration and pending verification are explicit.';

export const EXECUTION_POLICY_REVIEW_CRITERIA: readonly string[] = [
  CRITERION_COMPLEXITY,
  CRITERION_REUSE,
  CRITERION_LIBRARIES,
  CRITERION_COMPLETE,
  CRITERION_VERIFICATION,
  CRITERION_DBHUB,
  CRITERION_APPROVALS,
  CRITERION_GIT,
  CRITERION_PUBLISH,
];

/** Structured phase and capability inputs for projecting only applicable policy rules. */
export interface ExecutionPolicyScope {
  readonly phaseId?: PhaseId | 'chat';
  readonly assignedServers?: readonly string[];
}

const NON_LIBRARY_PHASES = ['documentation', 'merge_resolution', 'knowledge_review', 'knowledge_update', 'testing', 'regression', 'preview'] as const;
const DB_SETUP_PHASES = ['implementation', 'fix', 'dynamic'] as const;
const ERROR_REPORTER_PHASES = ['implementation', 'fix', 'dynamic', 'implementation_plan', 'fix_plan', 'planning', 'design'] as const;
const OMIT_REUSE_TDD_PHASES = ['documentation', 'merge_resolution', 'knowledge_review', 'knowledge_update'] as const;

function resolveCapabilities(scope?: ExecutionPolicyScope) {
  if (!scope || (scope.phaseId === undefined && scope.assignedServers === undefined)) {
    return { reuseAndTdd: true, libraryPlanning: true, dbhub: true, errorReporter: true, publish: true };
  }
  const { phaseId, assignedServers } = scope;
  const reuseAndTdd = phaseId === undefined || !(OMIT_REUSE_TDD_PHASES as readonly string[]).includes(phaseId);
  const libraryPlanning = phaseId === undefined || !(NON_LIBRARY_PHASES as readonly string[]).includes(phaseId);
  const dbhub = (phaseId === undefined || (DB_SETUP_PHASES as readonly string[]).includes(phaseId))
    && (assignedServers === undefined || assignedServers.includes('orqestria_dbhub'));
  const errorReporter = phaseId === undefined || (ERROR_REPORTER_PHASES as readonly string[]).includes(phaseId);
  const publish = assignedServers !== undefined ? assignedServers.includes('orqestria_publish') : phaseId === undefined;
  return { reuseAndTdd, libraryPlanning, dbhub, errorReporter, publish };
}

export function scopedExecutionPolicyRules(scope?: ExecutionPolicyScope): readonly string[] {
  const caps = resolveCapabilities(scope);
  return [
    PLAIN_SUMMARY_RULE,
    SMALLEST_SOLUTION_RULE,
    ...(caps.reuseAndTdd ? [REUSE_DECISION_RULE] : []),
    ...(caps.libraryPlanning ? [LIBRARY_PLANNING_RULE] : []),
    WORKING_BEHAVIOUR_RULE,
    ...(caps.reuseAndTdd ? [TEST_FIRST_RULE] : []),
    VERIFICATION_OUTPUT_RULE,
    DESTRUCTIVE_DB_RULE,
    ...(caps.dbhub ? [DBHUB_SETUP_RULE] : []),
    RECOVERY_PATH_RULE,
    FEATURE_FLAGS_RULE,
    CONCURRENT_WORK_RULE,
    GIT_OWNERSHIP_RULE,
    OBSERVED_STATES_RULE,
    BOUNDED_RETRIES_RULE,
    ...(caps.errorReporter ? [ERROR_REPORTER_RULE] : []),
    ...(caps.publish ? [PUBLISH_MONITORING_RULE] : []),
  ];
}

export function scopedExecutionPolicyCriteria(scope?: ExecutionPolicyScope): readonly string[] {
  const caps = resolveCapabilities(scope);
  return [
    CRITERION_COMPLEXITY,
    ...(caps.reuseAndTdd ? [CRITERION_REUSE] : []),
    ...(caps.libraryPlanning ? [CRITERION_LIBRARIES] : []),
    CRITERION_COMPLETE,
    ...(caps.reuseAndTdd ? [CRITERION_VERIFICATION] : []),
    ...(caps.dbhub ? [CRITERION_DBHUB] : []),
    CRITERION_APPROVALS,
    CRITERION_GIT,
    ...(caps.publish ? [CRITERION_PUBLISH] : []),
  ];
}

/**
 * For every prompt that writes a work item's acceptance criteria. The review step is the quality
 * gate: a lead cannot write a reviewer's decision, so a criterion that needs one never comes true.
 */
/** What may narrow a plan (model input): planners otherwise take the present code for a limit and plan the smallest change to it. */
export const REAL_LIMITS_RULE = 'Real limits are only what the person asked for or ruled out, the law and people\'s rights, security, and the behaviour and data people rely on. How the project is built today is material the work may extend, not a limit: its markup and names, the list of files it serves, a medium or technique it has not used yet, a test that reads the structure instead of the behaviour (such a test is updated to prove the same behaviour, never dropped or weakened). Before you rule something out as impossible or forbidden, read what the setting really forbids and look for the way that respects it (for example the project\'s own file instead of an outside source). Size the way to the result the person asked for: when they ask for a clearly different or better result, the smallest change to what exists is the wrong answer. The means of an area belong to the teammate whose role covers it: outside your own role, pass on the real limits with the reason for each, and the outcome you expect, never a ban on materials, media or techniques.';

export const ACCEPTANCE_CRITERIA_RULE = 'Acceptance criteria name only results the lead can make true in the work itself (code, files, documents, tests). Do not put a later host lifecycle action into a pre-integration acceptance criterion: integration into the configured default branch, a subsequent deployment, or cleanup after integration cannot already have happened while the change is under review. Keep those delivery obligations in the task description and let the existing host lifecycle verify them at their actual stage; never claim they have happened from branch evidence. Split a mixed statement into a checkable work outcome and its later delivery obligation without dropping either. Never make a teammate\'s approval, sign-off or decision a criterion or an instruction: assign that teammate as a reviewer of the item, whose approving review is the sign-off. A decision only the person can take goes to the person, not into the criteria. ' + SYNTHETIC_DATA_RULE;

export function scopedExecutionPolicyBlock(scope?: ExecutionPolicyScope): string {
  const rules = scopedExecutionPolicyRules(scope);
  return `Shared execution policy (applies to planning, implementation, review and recovery in every autonomy mode):\n${rules.map((rule) => `- ${rule}`).join('\n')}`;
}

export function executionPolicyBlock(): string {
  return scopedExecutionPolicyBlock();
}
