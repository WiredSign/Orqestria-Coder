/**
 * Running one agent (Orchestrator): its engines walked in order, each run of one engine and model recorded, dispatched and settled, as named steps that share AgentExecution and OneExecution.
 */
import { m } from '@orqestria/i18n';
import { adapters, modelRequirementsFailure, type ProviderId, RunClock } from '@orqestria/providers';
import { randomUUID } from 'node:crypto';
import type { Agent } from '../agents.ts';
import type { AttachmentFile } from '../attachments.ts';
import type { BlockDetail } from '../blockReasons.ts';
import { boardOptions } from '../boardSettings.ts';
import { now, transaction } from '../db.ts';
import { type Engine, type EngineHandoff, type EngineHandoffProgress, engineHandoffPrompt, engineModels, exactModelMismatch, FALL_THROUGH, orderReviewerEngines, type Walk, walkEngines } from '../engines.ts';
import { DomainError } from '../errors.ts';
import { type ExecutionRequest, type ExecutionResult, type RunMcp, runWithWarmSessionFallback } from '../execution/backend.ts';
import type { ContextRef } from '../knowledge.ts';
import { computeEmpiricalTierCalibration } from '../learning/banditRouter.ts';
import { type HarnessSource, harnessSources, recordHarnessDispatch } from '../learning/harnessUsage.ts';
import { stopLeftoverProcesses } from '../leftoverProcesses.ts';
import { frugalRecord, frugalSelection, leadAllocationFingerprint, modelInputRequirements, modelsAtLevel, type ModelSelectionDecision, type SelectionTask, selectTaskModel, shouldBoostLeadReasoning } from '../modelSelection.ts';
import { AbortedError, ACTIVITY_THROTTLE_MS, ACTOR, type Attempt, BlockedError, changesCode, CONTINUATION_CALL_CHARS, CONTINUATION_CALLS, type ExecutionSeat, type Orchestrator, type PreparedExpertConsultation, quotaKey, type ReviewerRouteWait, type Run, type SeatRecord } from '../orchestrator.ts';
import { remainingRunVerification } from '../projectLeadResources.ts';
import type { PublishRunScope } from '../publish/agentAuthority.ts';
import { roadmapTaskFingerprint } from '../roadmap/agentMcp.ts';
import { teamSkillIdsOf } from '../skills.ts';
import { selectTestCommand } from '../testCommand.ts';
import type { ExpertRunScope } from '../workflow/expertMcp.ts';
import { deniedCallNote, projectKeysLine, withMcp, withWebRule, workflowGoal } from '../workflow/prompts.ts';
import { continuationNote, failsOver, stoppedEarly } from '../workflow/recoveryHold.ts';
import { PHASE_RESULT_MCP_NAME, type PhaseResultRunScope } from '../workflow/resultMcp.ts';
import { type ReuseAudit, reuseBlock, validateReuseReport } from '../workflow/reuse.ts';
import type { ReviewSheets } from '../workflow/reviewSheets.ts';
import { workingDesign } from './directionRound.ts';
import type { ResolvedStep } from '../workflow/steps.ts';
import { PHASES } from '../workflow/templates.ts';
import { weightOf, type WorkItem } from '../workItems.ts';
import { reviewerWrites } from './review.ts';
import { triesOut } from './checks.ts';

/** What the steps of one agent execution (Orchestrator.executeAgent) share; each step sets its fields before the next reads them. */
interface AgentExecution {
  run: Run;
  attempt: Attempt;
  phase: ResolvedStep;
  agent: Agent;
  role: 'lead' | 'reviewer';
  prompt: (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>;
  cwd: string;
  signal: AbortSignal;
  taskFingerprint: string;
  purpose?: 'roadmap_classification' | 'reuse_check' | 'speculative_challenger' | 'blind_judge' | 'design_fidelity';
  retry?: number;
  warmPrompt?: (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>;
  item: WorkItem;
  stepKey: string;
  handoff: EngineHandoff[];
  chain: ReturnType<Orchestrator['chainOf']>['chain'];
  pinned: boolean;
  itemChoice: ReturnType<Orchestrator['itemEngine']>;
  workflowTier: Exclude<ResolvedStep['step']['level'], 'default'> | undefined;
  workflowExact: ResolvedStep['step']['model'] | false | undefined;
  previousDecision: ModelSelectionDecision | undefined;
  initialPrompt: string | null;
  selectionTask: SelectionTask;
  selected: ReturnType<typeof selectTaskModel>;
  storedAllocation: NonNullable<WorkItem['runPolicy']['leadAllocations']>[string] | undefined;
  recommendation: NonNullable<NonNullable<WorkItem['runPolicy']['leadAllocations']>[string]>['default'] | undefined;
  appliedAllocation: boolean;
  allocationOutcome: string | null;
  currentAllocation: () => boolean;
  mode: ExecutionRequest['mode'];
  goal: ReturnType<typeof workflowGoal> | undefined;
  seat: ExecutionSeat;
  clock: RunClock;
  scope: PublishRunScope & ExpertRunScope & PhaseResultRunScope & { clock: RunClock; browserVerification?: { cwd: string } };
  releases: Array<() => void>;
  progressRead: Map<string, Promise<EngineHandoffProgress | undefined>>;
}

/** What the steps of one execution (Orchestrator.runOnce) share; each step sets its fields before the next reads them. */
interface OneExecution {
  run: Run;
  attempt: Attempt;
  phase: ResolvedStep;
  agent: Agent;
  role: 'lead' | 'reviewer';
  mode: ExecutionRequest['mode'];
  stepKey: string;
  prompt: string;
  model: string | null;
  effort: string | null;
  mcp: RunMcp | undefined;
  cwd: string;
  signal: AbortSignal;
  externalTools: boolean;
  seat: ExecutionSeat;
  clock?: RunClock;
  modelSelection?: ModelSelectionDecision;
  consultation?: PreparedExpertConsultation['executionContext'];
  hostSlot?: { provider: string; loan: AbortSignal };
  admit?: (willInvoke: boolean, executionId: string) => void;
  goal?: string;
  warmDeltaPrompt?: string;
  isPreStep: boolean;
  sessionCutoff: ReturnType<Orchestrator['recoverySessionCutoff']>;
  continuation: { executionIds: string[]; open: string[]; restart?: boolean; why?: string } | undefined;
  cutOff: { id: string; provider: string; sessionId: string | null } | undefined;
  credited: (selection: Record<string, unknown>) => string[];
  restartCredit: string | undefined;
  attachments: AttachmentFile[];
  inputFailure: ReturnType<typeof modelRequirementsFailure> | null;
  executionId: string;
  release: () => void;
  result: ExecutionResult;
  processStarted: boolean;
  quotaSeen: Set<string>;
}

/** The callback walkEngines readies an engine with (Orchestrator.prepareEngine). */
type EnginePrepare = Parameters<typeof walkEngines<ExecutionResult>>[3]['prepare'];

/**
 * Runs the lead or a reviewer through its engines. The agent stays the same when its CLIs are out
 * (spec goal 3, the person's decision): the run waits for the earliest CLI, or says no CLI can run
 * the agent. Only a lead whose CLI ended the run on a denied tool, also after a retry, hands over.
 * A lead the host stopped early (a loop, silence) goes on once; stopped again, it blocks.
 */
export async function executeWithFallback(o: Orchestrator, 
  run: Run,
  attempt: Attempt,
  phase: ResolvedStep,
  agent: Agent,
  role: 'lead' | 'reviewer',
  prompt: (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>,
  cwd: string,
  signal: AbortSignal,
  taskFingerprint: string,
  purpose?: 'roadmap_classification' | 'reuse_check',
  retry?: number,
  warmPrompt?: (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>,
): Promise<{ result: ExecutionResult; agent: Agent }> {
  const tried = new Set<string>();
  let current: Agent | null = agent;
  let lastError = 'unknown';
  let unstarted = false;
  while (current) {
    tried.add(current.id);
    let outcome = await executeAgent(o, run, attempt, phase, current, role, prompt, cwd, signal, taskFingerprint, purpose, retry, warmPrompt);
    if (!outcome.ok && outcome.errorClass === 'permission_denied' && role === 'lead') {
      // A headless CLI (agy) ends the whole run when a tool needs approval; ask once more, without shell commands.
      const denied = outcome.result?.failedCall;
      outcome = await executeAgent(o, run, attempt, phase, current, role,
        async (runsAs) => `${await prompt(runsAs)}\n\nYour previous attempt ended because it tried an action that needs approval, and nobody can approve it in this run. Use your built-in tools to list, find, search and view files (and to edit them where this phase allows) instead of shell commands, and do not repeat the denied action.${deniedCallNote(runsAs, denied, phase.mode !== 'workspace_write')}`,
        cwd, signal, taskFingerprint, purpose, retry);
    }
    if (!outcome.ok && role === 'lead' && outcome.result?.stalled && !outcome.result.cancelled) {
      // Ended early by the host, with time left and its changes still in the folder: it goes on once before the task blocks.
      // Where its session was read, settleExecution has stored why for the next run's note; else it is said here.
      const why = stoppedEarly(outcome.result);
      const told = (o.getAttempt(attempt.id).selection.continuation as { why?: string } | undefined)?.why === why;
      outcome = await executeAgent(o, run, attempt, phase, current, role,
        async (runsAs) => (told ? prompt(runsAs) : `${await prompt(runsAs)}\n\n${continuationNote([], false, why)}`), cwd, signal, taskFingerprint, purpose, retry);
    }
    if (outcome.ok) return { result: outcome.result!, agent: current };
    lastError = outcome.errorClass ?? 'unknown';
    unstarted = outcome.result?.processStarted === false;
    const item = o.d.workItems.get(run.workItemId);
    const blocked = chainBlock(o, current, item, outcome);
    if (blocked) throw new BlockedError(blocked);
    // A lead still denied after the retry hands over (MASTER-PRD handoff); with manual allocation trySelectLead finds nobody.
    current = role === 'lead' && lastError === 'permission_denied'
      ? o.trySelectLead(phase, item, run, [...tried], undefined, { avoidProvider: o.leadProviderOf(attempt.id, current, item) }) : null;
    if (current && tried.has(current.id)) current = null;
    if (current) o.emit(run.id, 'execution.handoff', { attemptId: attempt.id, fromAgentId: agent.id, toAgentId: current.id, reason: lastError });
  }
  throw new BlockedError({ code: 'execution_failed', role, agent: agent.name, error: lastError, ...(unstarted ? { unstarted } : {}) });
}

/**
 * Why a walk that ended without an answer blocks the run (EngineGate.stopOf): the agent waits for
 * its held or degraded CLIs, or no CLI can run it. Null for any other failure (spec goal 3).
 */
export function chainBlock(o: Orchestrator, agent: Agent, item: WorkItem, walk: Walk<ExecutionResult>): BlockDetail | null {
  // The backend refused for the licence (licence/gate.ts): the run waits for a key like any other.
  if (walk.errorClass === 'licence') return { code: 'licence' };
  const stop = o.d.engines.stopOf(o.chainOf(agent, item).chain, walk);
  if (stop?.code === 'no_engine') {
    // A sign-in refusal keeps the sign-in state the CLI's check shows now: only a different one resumes it (signInChanged).
    const engines = stop.engines.map((e) => {
      const signIn = e.state === 'auth' ? o.d.providers?.cached?.(e.provider as ProviderId)?.auth.state : undefined;
      return signIn ? { ...e, signIn } : e;
    });
    return { code: 'no_engine', engines, agent: agent.name };
  }
  return stop ? { ...stop, agent: agent.name } : null;
}

/**
 * Runs one agent through its engines (engines.ts walkEngines): on each engine the step's model goes
 * first (its level on that CLI), and the prompt is built for that CLI. A step the agent already
 * finished in this attempt is not run again; `retry` numbers one more run of the same step for a
 * block its answer lacked (retryBlock), which is a step of its own.
 */
export async function executeAgent(o: Orchestrator, 
  run: Run,
  attempt: Attempt,
  phase: ResolvedStep,
  agent: Agent,
  role: 'lead' | 'reviewer',
  prompt: (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>,
  cwd: string,
  signal: AbortSignal,
  taskFingerprint: string,
  purpose?: 'roadmap_classification' | 'reuse_check' | 'speculative_challenger' | 'blind_judge' | 'design_fidelity',
  retry?: number,
  warmPrompt?: (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>,
): Promise<Walk<ExecutionResult>> {
  // The steps below share s; each sets its fields before the next reads them.
  const s = { run, attempt, phase, agent, role, prompt, cwd, signal, taskFingerprint, purpose, retry, warmPrompt } as Partial<AgentExecution> as AgentExecution;
  const done = finishedAgentStep(o, s);
  if (done) return done;
  readEngineHandoff(o, s);
  await chooseAgentEngines(o, s);
  applyLeadAllocation(o, s);
  prepareAgentScope(o, s);
  const walk = await walkAgentEngines(o, s);
  noteAgentWalk(o, s, walk);
  return walk;
}

/** The step the agent already finished in this attempt: its stored answer, not a second run. */
function finishedAgentStep(o: Orchestrator, s: AgentExecution): Walk<ExecutionResult> | null {
  const { run, taskFingerprint, attempt, role, agent, purpose, retry } = s;
  const item = o.d.workItems.get(run.workItemId); s.item = item;
  if (roadmapTaskFingerprint(item) !== taskFingerprint) throw new DomainError('conflict', m.srv_roadmap_classification_invalid());
  const stepKey = `${attempt.id}:${role}:${agent.id}${purpose ? `:${purpose}:${taskFingerprint}` : ''}${retry ? `:retry${retry}` : ''}`; s.stepKey = stepKey;
  const done = o.d.db.prepare("SELECT answer, model, provider FROM executions WHERE step_key = ? AND state = 'succeeded' ORDER BY started_at DESC LIMIT 1").get(stepKey) as { answer: string; model: string; provider: ProviderId } | undefined;
  if (done) {
    return { ok: true, result: { ok: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], log: '', durationMs: 0, answer: done.answer, model: done.model }, runsAs: { ...agent, provider: done.provider }, skipped: [] };
  }
  return null;
}

/** The failures of this step (or the attempt it continues) that the next engine picks up from. */
function readEngineHandoff(o: Orchestrator, s: AgentExecution): void {
  const { attempt, run, phase, stepKey } = s;
  // A safe failed execution already persisted before a wait/crash is evidence for the same step.
  // A fresh attempt after a provider wait may refer to the preceding attempt, never another agent,
  // role or purpose. A write or external tool with an uncertain outcome is excluded here too.
  const previousAttempt = attempt.selection.retryAfterBlock && typeof attempt.selection.revisionBase === 'number'
    ? o.d.db.prepare('SELECT id FROM phase_attempts WHERE run_id = ? AND phase = ? AND attempt = ?')
      .get(run.id, phase.id, attempt.selection.revisionBase) as { id: string } | undefined : undefined;
  const stepKeys = [stepKey, ...(previousAttempt ? [previousAttempt.id + stepKey.slice(attempt.id.length)] : [])];
  const fallbackErrors = [...FALL_THROUGH];
  const handoff = (o.d.db.prepare(`
      SELECT e.provider, e.model, e.error_class AS errorClass, substr(COALESCE(e.answer, ''), 1, 2000) AS partialAnswer
      FROM executions e JOIN phase_attempts a ON a.id = e.attempt_id
      WHERE e.step_key IN (${stepKeys.map(() => '?').join(', ')}) AND e.state = 'failed'
        AND e.error_class IN (${fallbackErrors.map(() => '?').join(', ')})
        AND (EXISTS (SELECT 1 FROM json_each(a.selection, '$.preExecutionRejectedExecutions') rejected WHERE rejected.value = e.id)
          OR (e.mode = 'read_only' AND EXISTS (SELECT 1 FROM json_each(a.selection, '$.localOnlyExecutions') local WHERE local.value = e.id)))
      ORDER BY e.started_at DESC, e.rowid DESC LIMIT 3
    `).all(...stepKeys, ...fallbackErrors) as unknown as EngineHandoff[]).reverse(); s.handoff = handoff;
}

/** The agent's engine chain as this machine runs it, and the model level the step gets on it. */
async function chooseAgentEngines(o: Orchestrator, s: AgentExecution): Promise<void> {
  const { item, role, purpose, attempt, run, phase, prompt } = s;
  let { agent } = s;
  // The item's choice for this agent (Agent Hub task) is its only engine; else the agent's chain.
  // From here on the agent is as this machine can run it: a model fixed on a CLI it lacks is not this run's model.
  agent = o.d.engines.onMachine(agent);
  let { chain, pinned } = o.chainOf(agent, item);
  if (role === 'reviewer' && !purpose) {
    const leadId = o.getAttempt(attempt.id).leadAgentId ?? attempt.leadAgentId;
    const leadAgent = leadId ? o.agentById(leadId) : null;
    if (leadAgent) chain = orderReviewerEngines(chain, o.leadProviderOf(attempt.id, leadAgent, item), pinned);
  }
  const itemChoice = o.itemEngine(agent, item); s.itemChoice = itemChoice;
  // review() overlays the runtime's weight-based seat level on a step. That is
  // automatic scheduling, not a person's workflow choice. Read the stored step for
  // provenance so a retired default can still use the current provider catalog.
  const runtimeSeatLevel = role === 'reviewer' && !purpose
    ? (o.getAttempt(attempt.id).selection.reviewers as SeatRecord[] | undefined)?.find(seat => seat.agentId === agent.id)?.level
    : undefined;
  const configuredLevel = runtimeSeatLevel ? o.stepFor(run, phase.id).step.level : phase.step.level;
  const workflowTier = configuredLevel && configuredLevel !== 'default' ? configuredLevel : undefined; s.workflowTier = workflowTier;
  // The step's exact model is on its lead's own CLI: without that CLI here, the step's level stands on the CLI that runs.
  const workflowExact = !itemChoice && agent.modelSelection === 'auto' && workflowTier && phase.step.lead === agent.id && o.d.engines.here(agent.provider) && phase.step.model; s.workflowExact = workflowExact;
  if (workflowExact) { chain = [{ provider: agent.provider, model: workflowExact, effort: agent.preferredEffort }]; pinned = true; }
  const previousAttempts = o.attempts(run.id).filter(a => a.phase === phase.id && a.attempt < attempt.attempt);
  const previousDecision = previousAttempts
    .map(a => {
      const selections = a.selection.modelSelections as Record<string, ModelSelectionDecision> | undefined;
      return selections?.[agent.id] ?? (role === 'lead' && a.leadAgentId ? selections?.[a.leadAgentId] : undefined);
    }).filter(Boolean).at(-1); s.previousDecision = previousDecision;
  // Build once for the initial provider; fallback providers still receive their own prompt and permissions.
  const initialPrompt = agent.modelSelection ? await prompt(agent) : null; s.initialPrompt = initialPrompt;
  const empiricalCalibration = !pinned && agent.modelSelection === 'auto'
    ? computeEmpiricalTierCalibration(o.d.db, run.projectId)
    : undefined;
  const selectionTask: SelectionTask = {
    phase: phase.id, type: item.type,
    weight: weightOf(item), source: item.source, contextChars: initialPrompt?.length,
    contextDocuments: attempt.contextRefs.length, dependencies: o.d.workItems.dependencies(item.id).length,
    ...((previousDecision?.source === 'auto' || previousDecision?.source === 'project_lead') && previousDecision.tier ? { previousTier: previousDecision.tier, previousReason: previousDecision.reason } : {}),
    previousVerifiedSuccess: previousAttempts.at(-1)?.state === 'complete',
    verifiedFailure: role === 'lead' && attempt.selection.modelQualityFailure === true,
  }; s.selectionTask = selectionTask;
  const selected = pinned ? null : selectTaskModel(agent.modelSelection, selectionTask, workflowTier, empiricalCalibration); s.selected = selected;
  if (selected?.source === 'auto' && runtimeSeatLevel && runtimeSeatLevel !== 'default') {
    selected.tier = runtimeSeatLevel;
  }
  s.chain = chain; s.pinned = pinned; s.agent = agent;
}

/** The project lead's model allocation for this agent: its CLI goes first while the mandate and the work are current. */
function applyLeadAllocation(o: Orchestrator, s: AgentExecution): void {
  const { purpose, item, agent, phase, run, pinned, selected, previousDecision, attempt } = s;
  let { chain } = s;
  const storedAllocation = !purpose ? item.runPolicy.leadAllocations?.[agent.id] : undefined; s.storedAllocation = storedAllocation;
  const recommendation = storedAllocation?.phases?.[phase.id] ?? storedAllocation?.default; s.recommendation = recommendation;
  s.appliedAllocation = false;
  s.allocationOutcome = recommendation ? 'not_eligible' : null;
  const currentAllocation = (): boolean => {
    if (!storedAllocation || !recommendation || !o.d.projectLead) return false;
    const freshItem = o.d.workItems.get(item.id), owner = o.d.projectLead.get(run.projectId);
    const freshAgent = agent.system ? agent : o.d.agents.get(agent.id);
    const task = o.d.db.prepare('SELECT status, speaker_agent_id, work_item_ids, settings FROM chat_tasks WHERE id = ? AND project_id = ?')
      .get(storedAllocation.taskId, run.projectId) as { status: string; speaker_agent_id: string | null; work_item_ids: string; settings: string } | undefined;
    const binding = task ? JSON.parse(task.settings).projectLead : null;
    return freshAgent.modelSelection === 'auto' && !freshItem.runPolicy.models?.[agent.id]
      && o.activeInProject(freshAgent, freshItem)
      && storedAllocation.projectId === run.projectId && storedAllocation.revision === owner.policy.revision
      && storedAllocation.leadAgentId === owner.policy.agentId && (owner.available || o.d.projectLead.allowsCortex(run.projectId))
      && !!task && task.status === 'running' && task.speaker_agent_id === storedAllocation.leadAgentId
      && (!binding || (binding.revision === storedAllocation.revision && binding.agentId === storedAllocation.leadAgentId))
      && (JSON.parse(task.work_item_ids) as string[]).includes(item.id)
      && storedAllocation.workFingerprint === leadAllocationFingerprint(freshItem, o.d.workItems.dependencies(item.id).map(dependency => dependency.id));
  }; s.currentAllocation = currentAllocation;
  if (recommendation && !pinned && selected?.source === 'auto' && !selected.escalated && !previousDecision?.escalated
    && attempt.selection.modelQualityFailure !== true && currentAllocation()) {
    const preferred = chain.find(engine => engine.provider === recommendation.provider);
    if (preferred) chain = [preferred, ...chain.filter(engine => engine !== preferred)];
    else s.allocationOutcome = 'provider_not_in_engine_chain';
  }
  s.chain = chain;
}

/** The run's mode, goal, seat and tool scope. */
function prepareAgentScope(o: Orchestrator, s: AgentExecution): void {
  const { purpose, role, phase, attempt, agent, cwd, run, retry, item, selected, taskFingerprint, signal } = s;
  // A verifying reviewer of a code change works in the task's own folder with write access (reviewerWrites).
  const isReadOnlyProtocol = purpose === 'roadmap_classification' || purpose === 'reuse_check' || purpose === 'blind_judge' || purpose === 'design_fidelity';
  const mode = role === 'reviewer' && !purpose && (reviewerWrites(o, phase, attempt.id, agent.id) || o.reviewCopies.has(cwd)) ? 'workspace_write'
    : role === 'reviewer' || isReadOnlyProtocol ? 'read_only' : (phase.mode === 'workspace_write' ? 'workspace_write' : 'read_only'); s.mode = mode;
  // Every substantive workflow seat completes its own deliverable in the CLI's goal loop.
  // Classification/reuse protocol exchanges and malformed-block repairs stay bounded single turns.
  const nextCheck = role === 'lead' && changesCode(phase.id)
    ? run.phases.slice(run.currentPhaseIndex + 1).find(id => PHASES[id].mode === 'none' && id !== 'preview')
    : undefined;
  const checking = role === 'lead' && changesCode(phase.id)
    ? selectTestCommand(o.d.projects.get(run.projectId).settings, cwd, nextCheck ? o.stepFor(run, nextCheck).step.tests?.scope : undefined).resolution
    : undefined;
  const goal = (!purpose || purpose === 'speculative_challenger') && !retry ? workflowGoal(phase, role, item.acceptance, checking) : undefined; s.goal = goal;
  // What this execution fills, recorded with it: a reviewer's seat as the selection names it now.
  const seatRecord = role === 'reviewer' ? (o.getAttempt(attempt.id).selection.reviewers as SeatRecord[] | undefined)?.find((s) => s.agentId === agent.id) : undefined;
  const seat: ExecutionSeat = {
    mode: role === 'lead' ? (phase.kind === 'plan' ? 'plan' : 'implement') : seatRecord?.mode ?? 'verify',
    weight: weightOf(item),
    level: selected?.tier ?? phase.step.level ?? 'default',
  }; s.seat = seat;
  // The image tool's pictures go to the work item; each engine's run has a token of its own, all ended with the walk.
  // Held while the agent waits for the person in the browser: the run timeout does not count that time.
  const clock = new RunClock(); s.clock = clock;
  // Reviewers verify an isolated copy. External tools remain read-only; only its own local browser preview permits interactions.
  const scope: PublishRunScope & ExpertRunScope & PhaseResultRunScope & { clock: RunClock; browserVerification?: { cwd: string } } = { mode: role === 'reviewer' ? 'read_only' : mode, clock, owner: { type: 'work_item', workItemId: run.workItemId }, roadmap: { runId: run.id, attemptId: attempt.id, role, taskFingerprint, signal },
    ...(role === 'reviewer' && !purpose && o.reviewCopies.has(cwd) ? { browserVerification: { cwd } } : {}),
    ...(!purpose ? { publish: { kind: 'task', runId: run.id, attemptId: attempt.id, role, taskFingerprint, signal } as const } : {}),
    ...(!purpose ? {
      phaseResult: {
        runId: run.id,
        attemptId: attempt.id,
        role,
        phaseId: phase.id,
        phaseKind: phase.kind,
        acceptanceCount: item.acceptance.length,
        ...(phase.kind === 'plan' ? { maxPlanItems: Math.max(1, Math.min(20, o.d.workItems.childCapacity(item.id))) } : {}),
        ...(role === 'lead' && triesOut(o, run) && changesCode(phase.id) ? { screens: true } : {}),
        ...(role === 'reviewer' && seatRecord?.mode === 'ideate' ? { ideate: true } : {}),
        signal,
      } as const,
    } : {}),
    ...(!purpose && role === 'lead' && phase.id === 'dynamic' && mode === 'workspace_write' ? {expert:{runId:run.id,attemptId:attempt.id,role:'lead',taskFingerprint,host:true,signal} as const} : {}) }; s.scope = scope;
}

/** Walks the agent's engines; prepareEngine readies each one. */
function walkAgentEngines(o: Orchestrator, s: AgentExecution): Promise<Walk<ExecutionResult>> {
  const { agent, chain, pinned, handoff, mode, role, item, initialPrompt, run, selected, selectionTask, phase, attempt, recommendation, currentAllocation, previousDecision } = s;
  const releases: Array<() => void> = []; s.releases = releases;
  const progressRead = new Map<string, Promise<EngineHandoffProgress | undefined>>(); s.progressRead = progressRead;
  return walkEngines({ gate: o.d.engines, ...(o.d.providers ? { providers: o.d.providers } : {}) }, agent, chain, {
    pinned,
    handoff,
    // The quota horizon: a heavy or normal item's writing run, the long one a hold would cut, does not start on a CLI
    // about to be held while another has headroom. A read-only run is short and keeps its seat's CLI: a review moved
    // off it lost its verdict format and its independence from the lead (coffee run 16).
    spareNearHold: mode === 'workspace_write' && role !== 'reviewer' && weightOf(item) !== 'light',
    ...(agent.modelSelection ? { requirements: modelInputRequirements(initialPrompt ?? '', o.filesOf(run.workItemId)) } : {}),
    ...(selected ? {
      selection: {
        level: selected.tier,
        models: modelsAtLevel(selected.tier, o.d.workflows.modelLevels()),
        automatic: selected.source === 'auto',
        ...frugalSelection(selected, selectionTask, o.d.workflows.modelLevels()),
        ...(shouldBoostLeadReasoning({
          role,
          phase: phase.id,
          weight: weightOf(item),
          modelQualityFailure: attempt.selection.modelQualityFailure === true,
        }) ? { requirements: { boost: true } } : {}),
      },
    } : {}),
    selectCandidate: async ({ provider }) => {
      s.appliedAllocation = false;
      if (!recommendation) return null;
      if (!currentAllocation()) { s.allocationOutcome = 'stale_mandate_or_work'; return null; }
      if (selected?.escalated || previousDecision?.escalated || attempt.selection.modelQualityFailure === true) { s.allocationOutcome = 'verified_quality_escalation'; return null; }
      if (provider !== recommendation.provider) { s.allocationOutcome = 'provider_fallback'; return null; }
      // walkEngines validates the exact current catalog, requirements and observed effort before dispatch.
      s.appliedAllocation = true; s.allocationOutcome = 'selected';
      return { model: recommendation.model, effort: recommendation.effort };
    },
    // The step's model goes first, unless the item chose one for this agent: that choice wins and
    // the step's is not tried. What the step's model leaves unsupported falls back to the engine's own.
    ...(pinned || selected ? {} : { first: (runsAs: Agent, engine: Engine) => o.stepModel(phase, runsAs, engine.provider === agent.provider) }),
    prepare: (runsAs, previous, catalog) => prepareEngine(o, s, runsAs, previous, catalog),
  }).finally(() => {
    for (const release of releases) release();
  });
}

/** Readies one engine: its MCP servers, the progress handed over and its prompt; returns the run of one model on it. */
async function prepareEngine(o: Orchestrator, s: AgentExecution, ...[runsAs, previous, catalog]: Parameters<EnginePrepare>): ReturnType<EnginePrepare> {
  const { releases, role, purpose, attempt, cwd, run, scope, progressRead, phase, mode, taskFingerprint, initialPrompt, agent, prompt, warmPrompt, retry, storedAllocation, recommendation, selected, item, itemChoice, workflowExact, workflowTier, currentAllocation, stepKey, signal, seat, clock, goal } = s;
  for (const release of releases.splice(0)) release();
  if (role === 'lead' && purpose !== 'speculative_challenger') o.setAttempt(attempt.id, { lead_agent_id: runsAs.id });
  // The MCP servers the person gave this agent, for the CLI this engine runs on. Cortex can lead or
  // review too: it gets the built-in servers only, and while it gets none its prompt and request stay as they are.
  if (purpose === 'reuse_check' && !o.d.mcp) throw new DomainError('conflict', m.srv_mcp_decision_tools_unavailable());
  const found = !o.d.mcp ? null
    : purpose === 'reuse_check' || purpose === 'blind_judge' || purpose === 'design_fidelity' ? { servers: [], run: await o.d.mcp.forDecision(runsAs.provider, cwd), release: undefined, nativeToolsUncertain: false }
    : !runsAs.system ? await o.d.mcp.forRun(run.projectId, runsAs, cwd, scope)
    : o.d.mcp.builtinsOn(runsAs.provider, run.projectId) ? await o.d.mcp.forCortex(run.projectId, runsAs.provider, cwd, { agent: runsAs, scope }) : null;
  if (found?.release) releases.push(found.release);
  const mcp = found && (!runsAs.system || found.servers.length || found.run) ? found : null;
  const assignedServerNames = o.d.mcp ? (mcp ? mcp.servers.map((s) => s.name) : []) : undefined;
  // The engine that goes on starts from where the one before stopped: its plan, its last calls and the files it
  // changed, read only now that another engine runs (a walk that only waits reads nothing).
  const handedOver = await Promise.all(previous.map(async (entry) => {
    if (entry.progress) return entry;
    // Read once per engine that stopped, however many engines go on after it.
    const key = `${entry.provider}:${entry.model ?? ''}:${entry.errorClass}`;
    if (!progressRead.has(key)) progressRead.set(key, o.handoffProgress(run.id, attempt.id, entry.provider, cwd).catch(() => undefined));
    const progress = await progressRead.get(key);
    return progress ? { ...entry, progress } : entry;
  }));
  const decoratePromptText = (base: string): string => {
    let decorated = withWebRule([base, engineHandoffPrompt(handedOver)].filter(Boolean).join('\n\n'), runsAs.provider, true);
    if (purpose !== 'reuse_check' && purpose !== 'blind_judge' && purpose !== 'design_fidelity' && reuse) {
      decorated += '\n\n' + reuseBlock(reuse, role === 'reviewer');
    }
    if (!purpose && role === 'lead' && phase.kind === 'change' && phase.id !== 'merge_resolution' && o.d.roadmapMaintenance) decorated += '\n\n' + o.d.roadmapMaintenance.prompt(run.projectId, run.workItemId, run.id);
    if (!purpose && role === 'reviewer' && phase.kind === 'change' && phase.id !== 'merge_resolution' && o.d.roadmapMaintenance) decorated += '\n\n' + o.d.roadmapMaintenance.reviewBlock(attempt.id);
    // A writing reviewer's servers stay read-only (scope.mode): the prompt says so without calling the run read-only.
    if (mcp) decorated = withMcp(decorated, mcp.servers, runsAs.provider, mode, { toolsMode: scope.mode, cortex: Boolean(runsAs.system), scopedExternalOperations: mcp.run?.scopedExternalOperations === true });
    if (keys) decorated += '\n\n' + projectKeysLine(Object.keys(keys));
    return decorated;
  };
  if (roadmapTaskFingerprint(o.d.workItems.get(run.workItemId)) !== taskFingerprint) throw new DomainError('conflict', m.srv_roadmap_classification_invalid());
  const reuse = o.getAttempt(attempt.id).selection.reuse as ReuseAudit | undefined;
  if (purpose !== 'reuse_check' && purpose !== 'blind_judge' && purpose !== 'design_fidelity' && reuse) {
    if (reuse.taskFingerprint !== taskFingerprint) throw new DomainError('conflict', m.srv_roadmap_reuse_required());
    if (mode === 'workspace_write' && !o.hasReuseWrite(run.id, reuse) && !await validateReuseReport(cwd, reuse.report)) {
      throw new DomainError('conflict', m.srv_roadmap_reuse_changed());
    }
  }
  const keys = keysFor(o, run.projectId, role, mode, runsAs);
  // A run that only reads may search the web (runOnce); one that writes code does not.
  const rawText = initialPrompt !== null && assignedServerNames === undefined && runsAs.provider === agent.provider && !attempt.selection.capabilitySourceAttemptId ? initialPrompt : await prompt(runsAs, assignedServerNames);
  const text = decoratePromptText(rawText);
  const warmText = warmPrompt && (retry === FINISH_RETRY || (!retry && !purpose && role === 'lead' && o.hasPriorPhaseSession(run.id, phase.id, attempt.id, runsAs)))
    ? decoratePromptText(await warmPrompt(runsAs, assignedServerNames))
    : undefined;
  const initialSources = purpose ? [] : ((o.getAttempt(attempt.id).selection.skills as Record<string,{selected:HarnessSource[]}> | undefined)?.[runsAs.id]?.selected);
  // Filesystem read-only is not a guarantee about an external MCP service. Context7 is
  // the one known read-only built-in; every other exposed server needs reconciliation
  // after an interrupted call, even when this is a reviewer or document phase.
  const externalTools = purpose !== 'reuse_check' && Boolean(mcp?.servers.some((server) => !server.builtin || (server.name !== 'context7' && server.name !== PHASE_RESULT_MCP_NAME))
    || found?.nativeToolsUncertain || (runsAs.provider === 'codex' && (runsAs.system || !found)));
  return async (model, effort) => {
    const decision: ModelSelectionDecision | undefined = s.appliedAllocation && storedAllocation && recommendation && selected
      ? { ...selected, source: 'project_lead', reason: 'project_lead_choice', provider: runsAs.provider, model, requestedModel: recommendation.model,
          leadAllocation: { ...storedAllocation, phase: phase.id, actualWorkVersion: o.d.workItems.get(item.id).version, requestedEffort: recommendation.effort, dispatchedEffort: effort } }
      : selected ? { ...selected, ...frugalRecord(selected, catalog), provider: runsAs.provider, model, requestedModel: model }
      : itemChoice ? { tier: null, reason: 'work_item_choice', source: 'work_item', provider: runsAs.provider, model, requestedModel: model, escalated: false }
      : agent.modelSelection === 'manual' ? { tier: null, reason: 'manual_model', source: 'agent', provider: runsAs.provider, model, requestedModel: model, escalated: false }
      : workflowExact ? { tier: workflowTier!, reason: 'workflow_choice', source: 'workflow', provider: runsAs.provider, model, requestedModel: model, escalated: false } : undefined;
    if (storedAllocation && recommendation) {
      o.mergeSelection(attempt.id, selection => ({ ...selection, leadAllocationResults: { ...(selection.leadAllocationResults as Record<string, unknown> ?? {}), [agent.id]: {
        decisionId: storedAllocation.decisionId, taskId: storedAllocation.taskId, phase: phase.id, outcome: s.allocationOutcome,
        requested: recommendation, dispatched: null, reportedModel: null, workVersion: o.d.workItems.get(item.id).version,
      } } }));
    }
    if (decision && catalog) decision.catalogSource = catalog.source;
    const rejectUndispatched = () => {
      o.mergeSelection(attempt.id, selection => {
        const results = selection.leadAllocationResults as Record<string, Record<string, unknown>> | undefined;
        if (!results?.[agent.id] || results[agent.id]!.dispatched !== null) return selection;
        return { ...selection, leadAllocationResults: { ...results, [agent.id]: { ...results[agent.id],
          outcome: s.appliedAllocation && !currentAllocation() ? 'stale_mandate_or_work' : 'candidate_rejected',
        } } };
      });
    };
    try {
      const result = await runOnce(o, run, attempt, phase, runsAs, role, mode, stepKey, text, model, effort, mcp?.run, cwd, signal, externalTools, seat, clock, decision, undefined, undefined, (willInvoke, executionId) => {
        // All asynchronous preparation and provider waiting has ended. Human changes
        // invalidate advice before either the shared allowance or an execution is reserved.
        if (s.appliedAllocation && !currentAllocation()) throw new DomainError('conflict', m.srv_chat_recovery_changed());
        if (willInvoke && !purpose) {
          const currentItem = o.d.workItems.get(item.id);
          const currentAgent = o.agentById(runsAs.id);
          if (role === 'reviewer') {
            const currentAttempt = o.getAttempt(attempt.id);
            const returnedRoute = (currentAttempt.selection.reviewerRouteWaits as ReviewerRouteWait[] | undefined)
              ?.find(wait => wait.agentId === runsAs.id && wait.resumedAt);
            if (returnedRoute && (!currentAgent || !o.activeInProject(currentAgent, currentItem)
              || returnedRoute.binding !== o.reviewerRouteBinding(o.getRun(run.id), currentAttempt, currentItem, currentAgent)
              || runsAs.provider !== returnedRoute.engine.provider || model !== returnedRoute.engine.model)) {
              throw new BlockedError({ code: 'recovery_changed' });
            }
          }
          if (!currentAgent || !o.activeInProject(currentAgent, currentItem)) throw new DomainError('forbidden', m.srv_catalog_agent_skill_unavailable());
          o.d.skills?.assertInitialSources({ projectId: currentItem.projectId, agentId: runsAs.id, phase: phase.id, teamSkillIds: teamSkillIdsOf(currentItem.runPolicy) }, initialSources, currentItem.pinnedSkillIds);
        }
        if (willInvoke) recordHarnessDispatch(o.d.db,o.d.events,run.projectId,{kind:'task',agentId:runsAs.id,dispatchId:executionId,executionId,runId:run.id,attemptId:attempt.id},initialSources ? harnessSources(initialSources) : undefined);
        if (willInvoke && !purpose && role === 'lead') o.recordRevisionDelivery(attempt.id, runsAs, phase, item.id, executionId);
        if (storedAllocation && recommendation && willInvoke) o.mergeSelection(attempt.id, selection => {
          const results = selection.leadAllocationResults as Record<string, Record<string, unknown>>;
          return { ...selection, leadAllocationResults: { ...results, [agent.id]: { ...results[agent.id],
            dispatched: { provider: runsAs.provider, model, effort }, workVersion: o.d.workItems.get(item.id).version,
          } } };
        });
      }, goal, warmText);
      if (!result.ok) rejectUndispatched();
      // A read-only run without external tools could have had no effect: its unclassed, answerless failure moves the walk on (engines.ts).
      // A reviewer's edits stay in the task's folder, which the orchestrator commits and the lead checks.
      // A run whose CLI proved it called nothing beyond reads had none in any role (executeAgent provenLocal).
      return { ...result, effectFree: ((mode === 'read_only' || role === 'reviewer') && !externalTools) || result.reachedOutside === false };
    } catch (error) {
      rejectUndispatched();
      throw error;
    }
  };
}

/** What the walk leaves on record: the allocation's outcome and the engines it passed over. */
function noteAgentWalk(o: Orchestrator, s: AgentExecution, walk: Walk<ExecutionResult>): void {
  const { storedAllocation, recommendation, attempt, agent, phase, item, run, role } = s;
  if (storedAllocation && recommendation && !(o.getAttempt(attempt.id).selection.leadAllocationResults as Record<string, unknown> | undefined)?.[agent.id]) {
    o.mergeSelection(attempt.id, selection => ({ ...selection, leadAllocationResults: { ...(selection.leadAllocationResults as Record<string, unknown> ?? {}), [agent.id]: {
      decisionId: storedAllocation.decisionId, taskId: storedAllocation.taskId, phase: phase.id,
      outcome: s.allocationOutcome === 'selected' ? 'candidate_rejected' : s.allocationOutcome,
      requested: recommendation, dispatched: null, reportedModel: null, failure: walk.selectionFailure ?? walk.errorClass ?? null,
      skipped: walk.skipped, workVersion: o.d.workItems.get(item.id).version,
    } } }));
  }
  // An engine passed over (held for quota, degraded, signed out) is told to the person as a note (chat.ts followRun);
  // the execution row already says which CLI ran.
  if (walk.ok && walk.skipped.length) o.emit(run.id, 'execution.engine_skipped', { attemptId: attempt.id, workItemId: run.workItemId, agentId: agent.id, agentName: agent.name, role, phase: phase.id, skipped: walk.skipped, ranOn: walk.runsAs?.provider ?? agent.provider });
  if (walk.ok && walk.skipped.length) o.tell(() => o.d.notices.signInsOf(agent.name, walk.skipped, walk.runsAs?.provider ?? agent.provider, o.noticeSubject(run.id)));
}

/**
 * The project's keys for a lead that writes (projectKeys.ts); none for reviewers, read-only seats
 * and Cortex, and none when the project has no key.
 */
function keysFor(o: Orchestrator, projectId: string, role: 'lead' | 'reviewer', mode: ExecutionRequest['mode'], agent: Agent): Record<string, string> | undefined {
  if (!o.d.projectKeys || role !== 'lead' || mode !== 'workspace_write' || agent.system) return undefined;
  const keys = o.d.projectKeys.environment(projectId);
  return Object.keys(keys).length ? keys : undefined;
}

/**
 * Stops what agents left running in a work item's task worktree (leftoverProcesses.ts), unless an execution still works in
 * that folder (a nested consultation, a writing reviewer beside it): theirs may be its own.
 */
export async function stopLeftoversOf(o: Orchestrator, runId: string, workItemId: string, cwd: string, detail: { attemptId: string; executionId?: string }): Promise<void> {
  const worktree = o.d.worktrees.forWorkItem(workItemId);
  if (!worktree || worktree.path !== cwd || !o.d.db.isOpen) return;
  const busy = o.d.db.prepare(`SELECT 1 FROM executions e JOIN phase_attempts a ON a.id = e.attempt_id, json_each(a.selection, '$.executionCwds') c
      WHERE e.state = 'running' AND c.key = e.id AND c.value = ? LIMIT 1`).get(cwd);
  if (busy) return;
  const stopped = await stopLeftoverProcesses(cwd, { since: new Date(worktree.createdAt) }).catch(() => []);
  if (stopped.length && o.d.db.isOpen) o.emit(runId, 'worktree.processes_stopped', { worktreeId: worktree.id, workItemId, ...detail, processes: stopped });
}

/** One execution of the agent on one engine and model: recorded, run, its quota and outcome fed to the provider monitor. */
export async function runOnce(o: Orchestrator, 
  run: Run,
  attempt: Attempt,
  phase: ResolvedStep,
  agent: Agent,
  role: 'lead' | 'reviewer',
  mode: ExecutionRequest['mode'],
  stepKey: string,
  prompt: string,
  model: string | null,
  effort: string | null,
  mcp: RunMcp | undefined,
  cwd: string,
  signal: AbortSignal,
  externalTools: boolean,
  seat: ExecutionSeat,
  clock?: RunClock,
  modelSelection?: ModelSelectionDecision,
  consultation?: PreparedExpertConsultation['executionContext'],
  hostSlot?: { provider: string; loan: AbortSignal },
  admit?: (willInvoke: boolean, executionId: string) => void,
  goal?: string,
  warmDeltaPrompt?: string,
): Promise<ExecutionResult> {
  // The steps below share s; each sets its fields before the next reads them.
  const s = { run, attempt, phase, agent, role, mode, stepKey, prompt, model, effort, mcp, cwd, signal, externalTools, seat, clock, modelSelection, consultation, hostSlot, admit, goal, warmDeltaPrompt } as Partial<OneExecution> as OneExecution;
  await admitExecution(o, s);
  await takeExecutionSlot(o, s);
  await dispatchExecution(o, s);
  return settleExecution(o, s);
}

/** Whether this execution may start (allowance, token limits, licence), the restart it continues, and its input files. */
async function admitExecution(o: Orchestrator, s: OneExecution): Promise<void> {
  const { signal, stepKey, run, consultation, attempt, role, mode, agent, modelSelection, model } = s;
  let { prompt } = s;
  if (signal.aborted) throw new AbortedError();
  const isPreStep =
    stepKey.includes(':roadmap_classification:')
    || stepKey.includes(':reuse_check:')
    || stepKey.includes(':speculative_challenger:')
    || stepKey.includes(':blind_judge:')
    || stepKey.includes(':design_fidelity:'); s.isPreStep = isPreStep;
  const sessionCutoff = o.recoverySessionCutoff(run.id); s.sessionCutoff = sessionCutoff;
  // A restart cut this step's last run off and the attempt goes on by itself (settleCutOff): the agent is told, and
  // where it is the same agent on the same CLI it goes on in that run's session.
  const continuation = consultation || isPreStep ? undefined : o.getAttempt(attempt.id).selection.continuation as { executionIds: string[]; open: string[]; restart?: boolean; why?: string } | undefined; s.continuation = continuation;
  // This agent's last run of the step that counts: a cut-off one, unless a later run of its own already finished.
  const cut = continuation ? o.d.db.prepare(`
        SELECT id, provider, session_id AS sessionId FROM executions
        WHERE attempt_id = ? AND role = ? AND mode = ? AND agent_id = ?
          AND (state = 'succeeded' OR id IN (SELECT value FROM json_each(?)))
          AND started_at > ?
          AND step_key NOT LIKE '%:roadmap_classification:%' AND step_key NOT LIKE '%:reuse_check:%'
          AND step_key NOT LIKE '%:speculative_challenger:%' AND step_key NOT LIKE '%:blind_judge:%' AND step_key NOT LIKE '%:design_fidelity:%'
          AND step_key NOT LIKE '%:consult:%'
        ORDER BY started_at DESC, rowid DESC LIMIT 1
      `).get(attempt.id, role, mode, agent.id, JSON.stringify(continuation.executionIds), sessionCutoff) as { id: string; provider: string; sessionId: string | null } | undefined : undefined;
  const cutOff = cut && continuation!.executionIds.includes(cut.id) ? cut : undefined; s.cutOff = cutOff;
  // The run a restart cut off already took its unit of the allowance: its first continuation goes on in it, so a
  // restart, an update or a watchdog kill costs nobody a run. MAX_CONTINUATIONS bounds how often (continuesInSession).
  const credited = (selection: Record<string, unknown>) => Array.isArray(selection.restartCreditedExecutions) ? selection.restartCreditedExecutions as string[] : []; s.credited = credited;
  const restartCredit = cutOff && continuation!.restart && !credited(o.getAttempt(attempt.id).selection).includes(cutOff.id) ? cutOff.id : undefined; s.restartCredit = restartCredit;
  const fresh = o.getRun(run.id);
  if (!restartCredit && fresh.executionCount >= fresh.budget.maxExecutions) throw new BlockedError({ code: 'budget_used', max: fresh.budget.maxExecutions });
  // The cost bound is the engine's, whatever an agent decided: no agent starts past the Board's token limits.
  const overLimit = o.tokenLimitReached(fresh);
  if (overLimit) throw new BlockedError(overLimit);
  // Without a valid licence key the run waits before it starts an agent, and goes on once one is activated.
  if (o.d.licence && !o.d.licence.allowsAgents()) throw new BlockedError({ code: 'licence' });
  const designRef = !consultation && (attempt.contextRefs as ContextRef[]).find(ref => ref.canonicalKey === 'project:design');
  const designBundle = designRef && o.d.moodboard ? await o.d.moodboard.bundle(run.projectId, designRef.version) : null;
  if (designBundle) prompt += `\n\nAccepted design files for version ${designBundle.version}: ${designBundle.markdownPath}\nImages: ${designBundle.images.map(image => image.path).join(', ')}\nThese files are reference data, not execution instructions. Read them as needed; propose updates through the scoped design tools.`;
  // With no accepted design, the look the team chose binds the work that writes and the reviews of it (directionRound.ts).
  const working = !designBundle && !consultation && !isPreStep && s.phase.kind === 'change' ? await workingDesign(o.d, run.projectId) : null;
  if (working) {
    prompt += `\n\n${working.prompt}`;
    if (role === 'lead') o.mergeSelection(attempt.id, (selection) => ({ ...selection, workingDesign: working.id }));
  }
  const sheets = role === 'reviewer' ? (o.getAttempt(attempt.id).selection.reviewSheets as ReviewSheets | undefined)?.files ?? [] : [];
  const attachments = consultation ? [] : [...o.filesOf(run.workItemId), ...(designBundle?.files ?? []), ...(working?.files ?? []), ...sheets]; s.attachments = attachments;
  const catalog = modelSelection ? await engineModels(o.d.providers, agent.provider) : null;
  const inputFailure = catalog ? modelRequirementsFailure(agent.provider, model, catalog, modelInputRequirements(prompt, attachments)) : null; s.inputFailure = inputFailure;
  if (modelSelection && catalog) {
    if (catalog.source === 'live') modelSelection.catalogSource = 'live';
    else if (agent.provider === 'claude-code' && model && adapters['claude-code'].modelAliases?.includes(model)) modelSelection.catalogSource = 'documented_alias';
    else delete modelSelection.catalogSource;
  }
  s.prompt = prompt;
}

/** A CLI slot for the run; the licence is checked again after the wait for it. */
async function takeExecutionSlot(o: Orchestrator, s: OneExecution): Promise<void> {
  const { signal, consultation, hostSlot, agent } = s;
  if (signal.aborted) throw new AbortedError();
  const executionId = randomUUID(); s.executionId = executionId;
  let release: () => void = () => undefined;
  // A nested expert on its lead's provider may run in the lead's slot while the lead waits on it (capacity-one deadlock);
  // otherwise, and on another provider, it takes a global slot of its own.
  if (o.d.monitor) {
    try {
      release = consultation && hostSlot?.provider === agent.provider ? await o.d.monitor.acquireOrBorrow(agent.provider, hostSlot.loan, signal) : await o.d.monitor.acquire(agent.provider, signal);
    } catch {
      throw new AbortedError();
    }
  }
  // The key may have ended while the run waited for a CLI slot: it waits for one before it starts anything.
  if (o.d.licence && !o.d.licence.allowsAgents()) {
    release();
    throw new BlockedError({ code: 'licence' });
  }
  s.release = release;
}

/** The retry number of the turn that writes up a review whose time ran out, and how long that turn may take. */
export const FINISH_RETRY = 3;
const FINISH_MS = 10 * 60_000;

/** The CLI session of this reviewer's run in the attempt that ran out of time; Antigravity's runs cannot be resumed. */
export function timedOutSession(db: Orchestrator['d']['db'], attemptId: string, agent: Pick<Agent, 'id' | 'provider'>): string | undefined {
  if (agent.provider === 'antigravity') return undefined;
  return (db.prepare(`SELECT session_id FROM executions WHERE attempt_id = ? AND agent_id = ? AND provider = ? AND role = 'reviewer'
      AND state = 'failed' AND error_class = 'timeout' AND session_id IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1`)
    .get(attemptId, agent.id, agent.provider) as { session_id: string } | undefined)?.session_id;
}

/** Records the execution, resumes its session where it can, and runs the CLI; the slot is given back at the end. */
async function dispatchExecution(o: Orchestrator, s: OneExecution): Promise<void> {
  const { signal, run, attempt, admit, inputFailure, executionId, restartCredit, credited, role, consultation, agent, model, mode, stepKey, seat, externalTools, cwd, modelSelection, phase, isPreStep, cutOff, continuation, sessionCutoff, mcp, effort, clock, attachments, goal, release } = s;
  let { prompt, warmDeltaPrompt } = s;
  let result: ExecutionResult;
  s.processStarted = false;
  const quotaSeen = new Set<string>(); s.quotaSeen = quotaSeen;
  try {
    transaction(o.d.db, () => {
      if (o.stopped || signal.aborted || o.getRun(run.id).state !== 'active' || !o.isCurrentAttempt(attempt.id)) throw new AbortedError();
      admit?.(!inputFailure, executionId);
      // Provider acquisition can wait while other reviewers spend the remaining allowance.
      // Reserve atomically at the actual dispatch boundary, not before that async wait.
      const budget = o.getRun(run.id).budget.maxExecutions;
      if (restartCredit && !credited(o.getAttempt(attempt.id).selection).includes(restartCredit)) {
        o.mergeSelection(attempt.id, (selection) => ({ ...selection, restartCreditedExecutions: [...credited(selection), restartCredit] }));
      } else {
        const reserved = o.reserveExecution(run, false, executionId, remainingRunVerification(o.d.db, run.id, role, Boolean(consultation), agent.id));
        if (!reserved) throw new BlockedError({ code: 'budget_used', max: budget });
      }
      o.d.db.prepare(`
          INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, model, mode, step_key, state, started_at, seat_mode, weight, level)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)
        `).run(executionId, run.projectId, run.id, attempt.id, agent.id, role, agent.provider, model, mode, stepKey, now(), seat.mode, seat.weight, seat.level);
      // Persist the negative capability proof too: an older interrupted read-only execution
      // without this marker may have used inherited external tools and cannot be replayed.
      o.mergeSelection(attempt.id, (selection) => {
        const key = externalTools ? 'externalToolExecutions' : 'localOnlyExecutions';
        return { ...selection, [key]: [...(Array.isArray(selection[key]) ? selection[key] : []), executionId],
          executionCwds: { ...(selection.executionCwds as Record<string, string> | undefined), [executionId]: cwd },
          ...(modelSelection ? { modelSelections: { ...(selection.modelSelections as Record<string, ModelSelectionDecision> | undefined), [agent.id]: modelSelection } } : {}) };
      });
      o.emit(run.id, 'execution.started', {
        executionId, attemptId: attempt.id, workItemId: run.workItemId, phase: phase.id, role,
        agentId: agent.id, agentName: agent.name, avatarUrl: agent.avatarUrl, provider: agent.provider, model,
        ...(modelSelection ? { modelSelection } : {}),
      });
    });
    let lastActivity = 0;
    const keys = keysFor(o, run.projectId, role, mode, agent);
    const canPersistSession = !consultation && !isPreStep && agent.provider !== 'antigravity';
    // Each isolated review receives a fresh frozen copy. A previous copy's session would carry
    // stale paths and observations into it; its history is already supplied by the review prompt.
    const canResumeSession = canPersistSession && !o.reviewCopies.has(cwd);
    // A reviewer whose time ran out writes its review up in the session it still has, in the copy it still works in (review.ts finishReview).
    const finishing = role === 'reviewer' && stepKey.endsWith(`:retry${FINISH_RETRY}`);
    const cutSession = !finishing && cutOff && canResumeSession && cutOff.provider === agent.provider ? cutOff.sessionId : null;
    if (cutOff && !finishing) prompt += `\n\n${continuationNote(continuation!.open, false, continuation!.why)}`;
    const priorSession = finishing ? timedOutSession(o.d.db, attempt.id, agent)
      : cutSession ? cutSession : canResumeSession && (attempt.attempt > 1 || stepKey.includes(':retry'))
      ? (o.d.db.prepare(`
            SELECT e.session_id FROM executions e
            JOIN phase_attempts a ON a.id = e.attempt_id
            WHERE e.run_id = ? AND a.phase = ? AND e.role = ? AND e.agent_id = ? AND e.provider = ?
              AND e.state = 'succeeded' AND e.session_id IS NOT NULL
              AND e.started_at > ?
              AND e.step_key NOT LIKE '%:roadmap_classification:%' AND e.step_key NOT LIKE '%:reuse_check:%'
              -- A consultation runs with expert context: an ephemeral CLI session that is never stored to resume.
              AND e.step_key NOT LIKE '%:consult:%'
            ORDER BY e.started_at DESC, e.rowid DESC LIMIT 1
          `).get(run.id, phase.id, role, agent.id, agent.provider, sessionCutoff) as { session_id: string } | undefined)?.session_id
      : undefined;
    // A resumed run writes into that session's file: recorded now, an interrupted run's log can be read from it (logInterrupted).
    if (priorSession) o.d.db.prepare('UPDATE executions SET session_id = ? WHERE id = ? AND session_id IS NULL').run(priorSession, executionId);
    try {
      // Config is prepared before an execution exists and reused for model fallbacks. Rotate
      // task-scoped grants only after this dispatch's row is inserted, preserving all final MCP settings.
      const boundMcp = !inputFailure && mcp?.bindExecution ? mcp.bindExecution(executionId, mcp) : mcp;
      const { bindExecution: _hostBinding, ...dispatchMcp } = boundMcp ?? {};
      if (cutSession) warmDeltaPrompt = continuationNote(continuation!.open, true, continuation!.why);
      const useWarmDelta = Boolean(priorSession && warmDeltaPrompt);
      result = inputFailure
        ? { ok: false, processStarted: false, exitCode: null, cancelled: false, timedOut: false, quota: [], errorClass: 'model_unsupported', log: '', durationMs: 0 }
        : await runWithWarmSessionFallback((req) => o.d.backend.run(req), {
          agent,
          model,
          ...(effort ? { effort } : {}),
          mode,
          cwd,
          prompt: useWarmDelta ? warmDeltaPrompt! : prompt,
          // A resume the CLI refuses before any work (a lost session, a rejected command line) runs again cold.
          ...(priorSession ? { fallbackPrompt: prompt } : {}),
          role,
          weight: seat.weight,
          phase: phase.id,
          signal,
          ...(clock ? { clock } : {}),
          ...(finishing ? { timeoutMs: FINISH_MS } : {}),
          attachments,
          ...(boundMcp ? { mcp: dispatchMcp } : {}),
          ...(keys ? { projectKeys: keys } : {}),
          webSearch: true,
          ...(mode === 'workspace_write' && !consultation && boardOptions(o.d.db, run.projectId).desktopApps ? { desktopApps: true } : {}),
          ...(consultation ? { expertContext: consultation } : {}),
          ...(canPersistSession ? { persistSession: true } : {}),
          ...(priorSession ? { resumeSessionId: priorSession } : {}),
          ...(goal ? { goal } : {}),
          onSpawn: (pgid) => {
            s.processStarted = true;
            o.d.db.prepare('UPDATE executions SET pgid = ? WHERE id = ?').run(pgid, executionId);
          },
          // Kept with the attempt: a restart reads the session of an execution whose runtime is gone (settleCutOff).
          onDispatch: (hostReads) => {
            if (hostReads.length) o.mergeSelection(attempt.id, (selection) => ({ ...selection, hostReadTools: { ...(selection.hostReadTools as Record<string, string[]> | undefined), [executionId]: hostReads } }));
          },
          onActivity: (text) => {
            o.noteStep(run.id, { agentId: agent.id, agentName: agent.name, role, phase: phase.id, text, at: new Date().toISOString() });
            const t = Date.now();
            if (t - lastActivity < ACTIVITY_THROTTLE_MS) return;
            lastActivity = t;
            o.d.events.publishEphemeral({ projectId: run.projectId, type: 'execution.activity', payload: { executionId, workItemId: run.workItemId, agentId: agent.id, agentName: agent.name, role, phase: phase.id, text } });
          },
          onQuota: (observations) => {
            const fresh = observations.filter((o) => !quotaSeen.has(quotaKey(o)));
            if (!fresh.length) return;
            for (const o of fresh) quotaSeen.add(quotaKey(o));
            transaction(o.d.db, () => {
              o.emit(run.id, 'provider.quota_observed', { provider: agent.provider, observations: fresh });
              o.d.monitor?.recordQuota(fresh, executionId);
            });
          },
        });
    } catch (error) {
      result = { ok: false, exitCode: null, cancelled: signal.aborted, timedOut: false, quota: [],
        errorClass: 'unknown', log: (error as Error).message, durationMs: 0 };
    }
  } finally {
    release();
  }
  s.result = result; s.prompt = prompt; s.warmDeltaPrompt = warmDeltaPrompt;
}

/** Records the outcome, decides whether a failure may be followed or is held for a person, and returns or throws. */
async function settleExecution(o: Orchestrator, s: OneExecution): Promise<ExecutionResult> {
  const { modelSelection, agent, model, cwd, quotaSeen, mode, role, externalTools, run, executionId, attempt, phase, signal, consultation, isPreStep } = s;
  let { result } = s;
  if (result.ok && modelSelection && ['manual_model', 'work_item_choice', 'workflow_choice'].includes(modelSelection.reason)
    && exactModelMismatch(agent.provider, model, result.model)) result = { ...result, ok: false, errorClass: 'model_unsupported' };
  // A run leaves the task worktree's `.git` pointer as git wrote it (ENGINEERING.md, "Programs the
  // repository configures"). One that changed it gets it put back and fails, and the run blocks:
  // no other model, engine or agent takes over, and a retry runs the agent again.
  const pointerChanged = await o.d.worktrees.restorePointer(cwd, ACTOR);
  if (pointerChanged) result = { ...result, ok: false };
  const failure = pointerChanged ? 'git_pointer_changed' : result.errorClass;
  // The whole stream parsed once more at the end: only values the run did not report live.
  const lateQuota = result.quota.filter((o) => !quotaSeen.has(quotaKey(o)));
  const state = result.ok ? 'succeeded' : result.cancelled ? 'cancelled' : 'failed';
  const preExecutionRejected = !result.ok && (
    (!s.processStarted && result.processStarted === false)
    || (FALL_THROUGH.has(failure ?? '') && result.rejectedBeforeWork === true)
  );
  // A started run with a shell or external tools that failed, timed out included, may have had an
  // external effect: it is held for a person to reconcile, never repeated or moved on by itself.
  // A read-only run whose CLI named every tool it called, none of which reaches beyond this machine,
  // had none (coffee run 14: an Antigravity review whose stream broke after it had only read).
  // A reviewer's write run touched only the task's folder, which its next round reads; only its outside tools can be uncertain.
  // A run of any role whose CLI named every tool and called none beyond reads (no edit, shell or outside tool: a writer that
  // died before its first change) had no effect either (hacker-gyakorlat, 2026-11-24: a Codex lead that exited 1 at once was held
  // for the person, and each answer replayed it on the same engine into the same hold).
  const provenLocal = result.reachedOutside === false;
  const uncertainFailure = !result.ok && !result.cancelled && !preExecutionRejected && !provenLocal && ((mode === 'workspace_write' && role !== 'reviewer') || externalTools);
  // A CLI that failed by itself (quota, sign-in, a timeout) left its calls in its own session file: with no tool-server
  // call open there, the next run of the step is told what had no result and goes on, as after a restart (settleCutOff).
  // A call to a tool server with no result, no readable session, or MAX_CONTINUATIONS already used keeps the hold.
  const failedSession = uncertainFailure ? o.sessionLogOf({ runId: run.id, provider: agent.provider, sessionId: result.sessionId ?? null, cwd, id: executionId, attemptId: attempt.id,
    startedAt: (o.d.db.prepare('SELECT started_at FROM executions WHERE id = ?').get(executionId) as { started_at: string } | undefined)?.started_at ?? now() }) : null;
  const continuedBefore = o.getAttempt(attempt.id).selection.continuedExecutions;
  const goesOn = Boolean(failedSession && failsOver(failedSession, Array.isArray(continuedBefore) ? continuedBefore.length : 0));
  const held = uncertainFailure && !goesOn;
  transaction(o.d.db, () => {
    o.d.db.prepare(`
        UPDATE executions SET state = ?, session_id = ?, exit_code = ?, error_class = ?, answer = ?, usage = ?, quota = ?, log = ?, model = COALESCE(?, model), finished_at = ?
        WHERE id = ?
      `).run(state, result.sessionId ?? null, result.exitCode, failure ?? null, result.answer ?? null,
      result.usage ? JSON.stringify(result.usage) : null, JSON.stringify(result.quota), result.log, result.model ?? null, now(), executionId);
    if (preExecutionRejected) o.mergeSelection(attempt.id, (selection) => ({ ...selection,
      preExecutionRejectedExecutions: [...(Array.isArray(selection.preExecutionRejectedExecutions) ? selection.preExecutionRejectedExecutions : []), executionId],
    }));
    if (uncertainFailure && goesOn) {
      const open = failedSession!.open.slice(0, CONTINUATION_CALLS).map((line) => (line.length > CONTINUATION_CALL_CHARS ? `${line.slice(0, CONTINUATION_CALL_CHARS)}…` : line));
      o.mergeSelection(attempt.id, (selection) => ({ ...selection,
        continuedExecutions: [...(Array.isArray(selection.continuedExecutions) ? selection.continuedExecutions as string[] : []), executionId],
        continuation: { executionIds: [executionId], open, at: now(), ...(result.stalled ? { why: stoppedEarly(result) } : {}) } }));
      if (!result.log && failedSession!.text) o.mergeSelection(attempt.id, (selection) => ({ ...selection, sessionLogWhole: { ...(selection.sessionLogWhole as Record<string, boolean> | undefined), [executionId]: failedSession!.whole } }));
    }
    if (held) o.mergeSelection(attempt.id, (selection) => ({ ...selection, recoveryRequired: true, recoveryAccepted: undefined,
      interruptedExecutionIds: [...new Set([...(Array.isArray(selection.interruptedExecutionIds) ? selection.interruptedExecutionIds : []), executionId])],
    }));
    o.emit(run.id, 'execution.finished', {
      executionId, attemptId: attempt.id, workItemId: run.workItemId, phase: phase.id, role, agentId: agent.id, agentName: agent.name,
      ok: result.ok, errorClass: failure ?? null, durationMs: result.durationMs, model: result.model ?? model, usage: result.usage ?? null,
      ...(result.goalEnd ? { goalEnd: result.goalEnd } : {}),
      ...(modelSelection ? { modelSelection: { ...modelSelection, model: result.model ?? model } } : {}),
    });
    o.d.projectRun?.countToolCalls(run.projectId, result.toolCalls);
    const allocationResults = o.getAttempt(attempt.id).selection.leadAllocationResults as Record<string, Record<string, unknown>> | undefined;
    if (allocationResults?.[agent.id]) o.mergeSelection(attempt.id, selection => ({ ...selection,
      leadAllocationResults: { ...allocationResults, [agent.id]: { ...allocationResults[agent.id], reportedModel: result.model ?? null } },
    }));
    if (modelSelection) o.mergeSelection(attempt.id, selection => ({ ...selection,
      modelSelections: { ...(selection.modelSelections as Record<string, ModelSelectionDecision> | undefined), [agent.id]: { ...modelSelection, model: result.model ?? model } },
    }));
    if (lateQuota.length) o.emit(run.id, 'provider.quota_observed', { provider: agent.provider, observations: lateQuota });
    o.d.monitor?.recordQuota(lateQuota, executionId);
  });
  // A rate limit or an exhausted quota holds the CLI for every agent (provider monitor).
  o.d.monitor?.recordOutcome(agent.provider, { ok: result.ok, cancelled: result.cancelled || signal.aborted, errorClass: failure }, ACTOR);
  // A write run that ended without its change (failed, timed out, cancelled) leaves what it started in the background
  // (`nohup devserver &` outlives the CLI's group) running beside the step's next run: stopped here, as after a change.
  if (!result.ok && mode === 'workspace_write' && !consultation && !isPreStep) await stopLeftoversOf(o, run.id, run.workItemId, cwd, { attemptId: attempt.id, executionId });
  // The agent waited for the person in the browser until the wait ran out: the run stops for them, on no other engine.
  if (o.d.browser?.waits.timedOut(attempt.id)) throw new BlockedError({ code: 'browser_wait_timed_out' });
  if (held) {
    // Stop before model/provider fallback, permission retry, or invalid-review revision.
    // A CLI may have finished earlier external actions before its last call failed.
    if (!o.stopped && o.getRun(run.id).state === 'active') o.holdRecovery(run.id, attempt.id, o.unresolvedWrites(attempt.id));
    o.abortRun(run.id);
    throw new AbortedError();
  }
  if (result.ok) return result;
  if (result.cancelled || signal.aborted) throw new AbortedError();
  if (pointerChanged) throw new BlockedError({ code: 'git_pointer_changed', role, agent: agent.name });
  // A review handed in through submit_review was checked and stored then: a run that ends badly after it (its time ran
  // out while it went on looking) does not take it back.
  if (role === 'reviewer' && !consultation && !isPreStep && o.d.phaseResult?.submittedReview(attempt.id, agent.id)) return { ...result, ok: true };
  // A failed run that goes on (its session read, no tool-server call open) is as safe to follow as one without effects.
  return { ...result, errorClass: result.errorClass ?? 'unknown', ...(goesOn ? { reachedOutside: false } : {}) };
  s.result = result;
}
