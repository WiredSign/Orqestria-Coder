/**
 * One attempt of a run's phase (Orchestrator.processAttempt) as named steps that share one AttemptWork: source and lead ready, the lead's turn up to a frozen artifact, its gates and review, then approval or the settled failure.
 */
import { m } from '@orqestria/i18n';
import type { Agent } from '../agents.ts';
import { BASE_REPAIR_MARKER } from '../baseCheck.ts';
import { blockReason } from '../blockReasons.ts';
import { boardOptions } from '../boardSettings.ts';
import { extractDecisions } from '../chatTasks.ts';
import { transaction } from '../db.ts';
import { DomainError } from '../errors.ts';
import { gitText } from '../git.ts';
import { type ContextRef, docTypesFor, KNOWLEDGE_STEP_CHARS } from '../knowledge.ts';
import { directionConfirmPrompt } from '../knowledgeDecisions.ts';
import { recordAttemptMemoryInjection } from '../learning/creditAssignment.ts';
import { limitsBlock } from '../learning/knownLimits.ts';
import { lessonsBlock } from '../learning/lessons.ts';
import { stopLeftoverProcesses } from '../leftoverProcesses.ts';
import { AbortedError, ACTOR, type Artifact, type Attempt, BlockedError, changesCode, GOAL_OBSTACLE_CHARS, keyRequestNote, materializeWorktreeKnowledge, type Orchestrator, type OrchestratorDeps, previewOutcome, type Run, satisfyWorktreeReads, skillSummary, type StoredUpdate, testFailureTarget, UPDATE_DOC_CHARS } from '../orchestrator.ts';
import { parseScreens, type Screen, SCREENS_BLOCK, SCREENS_FENCE } from '../preview.ts';
import { allowedKeyName } from '../projectKeys.ts';
import { leadTaskForWorkItem } from '../projectLeadResources.ts';
import type { Project } from '../projects.ts';
import { leadRevisionGuidance } from '../workflow/reviewHistory.ts';
import { roadmapTaskFingerprint } from '../roadmap/agentMcp.ts';
import type { TaskFollowup } from '../taskFollowups.ts';
import { commandLine, selectTestCommand, type TestResolution } from '../testCommand.ts';
import { placePackages } from '../testPackages.ts';
import { extractAffectedTests } from '../workflow/affectedTests.ts';
import { taskAllowances } from '../workflow/allowances.ts';
import { hasFence, mergeRetriedLeadAnswer } from '../workflow/blockRetry.ts';
import { formatSiblingConflictBlock, type SiblingMergeConflict } from '../workflow/commutativity.ts';
import { analyzeDiffCoupling, formatCouplingEvidenceBlock } from '../workflow/couplingGraph.ts';
import { isOwnerQuestion } from '../workflow/expertMcp.ts';
import { extractKeyRequest, KEY_REQUEST_BLOCK, KEY_REQUEST_FENCE, type KeyRequest, MAX_KEY_REQUESTS } from '../workflow/keyRequest.ts';
import { KNOWLEDGE_REVIEW_BLOCK, KNOWLEDGE_UPDATE_BLOCK, parseReviewAnswer, parseUpdateAnswer, renderUpdateArtifact, reviewLeadBlock, reviewNotes, type ReviewResult, type UpdateCandidate, updateLeadBlock, type UpdateResult } from '../workflow/knowledgeSteps.ts';
import { extractLeadQuestion, LEAD_QUESTION_BLOCK, LEAD_QUESTION_FENCE, type LeadQuestion, MAX_LEAD_QUESTIONS } from '../workflow/leadQuestion.ts';
import { formatMutationEvidenceBlock, runDifferentialMutationProbe } from '../workflow/mutationGate.ts';
import { parsePlan, PLAN_BLOCK } from '../workflow/planning.ts';
import { preReviewDiffFindings } from '../workflow/preReviewGate.ts';
import { buildLeadPrompt, buildWarmLeadRevisionPrompt, type ContextDocument, type PreReviewTestEvidence } from '../workflow/prompts.ts';
import { RUNTIME_ACTOR } from '../workflow/recoveryHold.ts';
import { projectDecidedAnswer, recordReviewDecision } from '../workflow/reviewDecisions.ts';
import { aggregate, approvalsKeptAfterCheck, diffFiles, eligibleCarryForwardReviews, type Finding, repeatedFindings, requiredDynamicReviewers, type ReviewCapabilityRequest, reviewRevisionFingerprint, type ReviewScope, type StoredReview } from '../workflow/reviews.ts';
import { riskSignal, sensitivePatterns } from '../workflow/riskSignals.ts';
import { planSeats } from '../workflow/seats.ts';
import { type ResolvedStep, updateSettings } from '../workflow/steps.ts';
import { PHASES } from '../workflow/templates.ts';
import { weightOf, type WorkItem } from '../workItems.ts';
import type { Worktree } from '../worktrees.ts';
import { carryForwardReview, changedBeforeReview as changedBeforeReviewOf, decidedScope, freezeArtifact, review, reviewerWrites, revisionContext } from './review.ts';
import { executeWithFallback } from './execution.ts';
import { executeLeadWithOptionalTournament } from './tournament.ts';
import { lookBeforeReview, takeLook } from './earlyLook.ts';
import { capturePreview, ensureBaseRepairOf, previewable, recordPreview, runPreview, runTests, triesOut } from './checks.ts';

/** What the steps of one attempt (Orchestrator.processAttempt) share; each step sets its fields before the next reads them. */
interface AttemptWork {
  attempt: Attempt;
  signal: AbortSignal;
  run: Run;
  phase: ResolvedStep;
  item: WorkItem;
  project: Project;
  worktree: Worktree;
  mergeConflict: { ref: string; files: string[] } | null;
  index: ReturnType<OrchestratorDeps['knowledge']['index']> | null;
  review: ReturnType<Orchestrator['reviewOfRun']>;
  resumed: boolean;
  update: Awaited<ReturnType<Orchestrator['updateCandidates']>> | null;
  candidates: UpdateCandidate[] | null;
  shownText: (documentId: string) => string;
  lead: Agent;
  seats: ReturnType<typeof planSeats>;
  keptReviewers: Agent[] | null;
  initialLeadProvider: ReturnType<Orchestrator['leadProviderOf']>;
  reviewers: Agent[];
  context: ReturnType<OrchestratorDeps['knowledge']['contextFor']>;
  artifact: Artifact | null;
  leadAnswer: string;
  usedLead: Agent;
  frozen: string;
  reviewSummary: string;
}

/** What the lead's execution hands to the later steps of its turn. */
interface LeadTurn {
  result: Awaited<ReturnType<typeof executeLeadWithOptionalTournament>>['result'];
  mayAsk: boolean;
  askKeys: boolean;
  reviseCriteria: boolean;
  nameTests: boolean;
  retryLead: (addendum: string) => Promise<string>;
}

/**
 * One attempt of one step, as named steps in order. Each step reads and sets the shared state `s`; a step that
 * returns true has settled the attempt (completed, sent back, waiting or blocked) and the rest does not run.
 */
export async function processAttempt(o: Orchestrator, attemptId: string, signal: AbortSignal): Promise<void> {
  const attempt = o.getAttempt(attemptId);
  const run = o.getRun(attempt.runId);
  const item = o.d.workItems.get(run.workItemId);
  // The fields not set here are set by the steps, each before the next reads them.
  const s = {
    attempt, signal, run, item,
    phase: o.stepFor(run, attempt.phase),
    project: o.d.projects.get(run.projectId),
    worktree: o.d.worktrees.forWorkItem(item.id),
    mergeConflict: null,
    leadAnswer: '',
    reviewSummary: '',
  } as AttemptWork;
  try {
    await prepareAttemptSource(o, s);
    if (await settleWithoutAgents(o, s)) return;
    await prepareLead(o, s);
    // executing: the lead, unless a successful lead execution for this attempt already exists
    o.setAttempt(attempt.id, { state: 'executing' });
    s.artifact = attempt.artifactId ? o.artifact(attempt.artifactId) : null;
    if (!s.artifact) {
      if (await runLead(o, s)) return;
    } else {
      s.leadAnswer = o.leadAnswer(attempt.id) ?? '';
    }
    if (await gateFrozenArtifact(o, s)) return;
    if (await lookBeforeReview(o, s)) return;
    if (await reviewArtifact(o, s)) return;
    await approveAttempt(o, s);
  } catch (error) {
    settleFailedAttempt(o, s, error);
  }
}

/** The worktree is in place, the runtime snapshot current, the brief present and a pending merge started. */
async function prepareAttemptSource(o: Orchestrator, s: AttemptWork): Promise<void> {
  if (!o.isCurrentAttempt(s.attempt.id) || s.run.state !== 'active' || s.signal.aborted) throw new AbortedError();
  if (!s.worktree || s.worktree.status === 'removed') throw new BlockedError({ code: 'worktree_missing' });
  // A folder that vanished (a disk cleanup, a person) is rebuilt from the branch at the same path; only a lost branch blocks.
  await o.d.worktrees.ensure(s.worktree.id, ACTOR).catch(() => { throw new BlockedError({ code: 'worktree_missing' }); });
  // The lead may have made the app runnable since this run was planned. Promote the runtime
  // snapshot once, so prompts, check selection and evidence requirements agree. A later loss
  // of the recipe must not discard checks the run has already undertaken.
  if (s.run.phases.includes('preview') && s.run.steps?.preview?.checksWithoutApp === true && previewable(o, s.project, s.worktree.path)) {
    const steps = { ...s.run.steps, preview: { ...s.run.steps.preview, checksWithoutApp: false } };
    transaction(o.d.db, () => o.setRun(s.run.id, { steps: JSON.stringify(steps) }, 'run.preview_available', ACTOR));
    s.run = o.getRun(s.run.id);
    s.phase = o.stepFor(s.run, s.attempt.phase);
  }
  // Classify before every phase, including workflows with only automatic checks or empty knowledge steps.
  if (s.phase.needsBrief && !s.item.description.trim() && !s.item.acceptance.some((a) => a.trim())) {
    throw new BlockedError({ code: 'needs_brief', phase: s.phase.id });
  }
  // Prepare the source before source-bound inspection: a host dependency merge must not
  // invalidate the reuse decision immediately before the first implementation write.
  s.mergeConflict = null;
  const ownsMerge = s.phase.id === 'dynamic' && !s.run.phases.includes('merge_resolution');
  if ((s.phase.id === 'merge_resolution' || ownsMerge) && !s.attempt.artifactId) {
    let reviewBase = ownsMerge ? o.mergeReviewBase(s.run) : undefined;
    if (ownsMerge && !reviewBase && (s.worktree.mergeState.inProgress || s.worktree.mergeState.pending.length)) {
      reviewBase = { ref: s.project.defaultBranch, commitSha: await gitText(s.worktree.path, ['rev-parse', '--verify', `refs/heads/${s.project.defaultBranch}^{commit}`]) };
      if (s.signal.aborted) throw new AbortedError();
      o.mergeSelection(s.attempt.id, selection => ({ ...selection, mergeReviewBase: reviewBase }));
      s.phase = o.stepFor(s.run, s.phase.id);
    }
    s.mergeConflict = await o.d.worktrees.mergeNextPending(s.worktree.id, ACTOR, reviewBase?.commitSha);
    if (s.signal.aborted) throw new AbortedError();
  }
}

/** Steps that need no agent (checks only, nothing to merge, review or update) settle here. */
async function settleWithoutAgents(o: Orchestrator, s: AttemptWork): Promise<boolean> {
  await o.ensureReuseDecision(s.run, s.attempt, s.phase, s.item, s.worktree, s.signal);
  if (!await o.ensureRoadmapClassification(s.run, s.attempt, s.phase, s.item, s.worktree, s.signal)) return true;
  o.bindRoadmapAttemptScope(s.run, s.attempt, s.item);
  if (s.phase.mode === 'none') {
    if (s.phase.id === 'preview') await runPreview(o, s.run, s.attempt, s.phase, s.project, s.item, s.worktree, s.signal);
    else await runTests(o, s.run, s.attempt, s.phase, s.project, s.worktree, s.signal);
    return true;
  }
  // Even an empty standalone merge phase still passes classification and scope binding.
  if (!s.mergeConflict && s.phase.id === 'merge_resolution' && !s.attempt.artifactId) {
    transaction(o.d.db, () => {
      o.setAttempt(s.attempt.id, { state: 'complete', outcome: 'no conflicts left to resolve' });
      o.advance(s.run.id, ACTOR);
    });
    return true;
  }

  // A Knowledge review looks across the approved documents of its types; with none, it has
  // nothing to review and completes without agents, as Merge resolution with nothing to resolve.
  s.index = s.phase.id === 'knowledge_review' ? o.d.knowledge.index(s.project.id, docTypesFor(s.phase.step.reads)) : null;
  if (s.index && !s.index.length) {
    transaction(o.d.db, () => {
      o.setAttempt(s.attempt.id, { state: 'complete', outcome: 'no approved knowledge to review' });
      o.advance(s.run.id, ACTOR);
    });
    return true;
  }
  // What the run's approved Knowledge review hands to the later steps.
  s.review = s.phase.id === 'knowledge_review' ? null : o.reviewOfRun(s.run);
  // A Knowledge update checks the documents the run touched; with none, it completes without agents.
  // An attempt whose lead already answered (resumed after a pause or a restart) keeps the list and
  // the versions that lead was shown: a document written meanwhile must be flagged, not overwritten.
  const shownBefore = s.phase.id === 'knowledge_update' ? s.attempt.selection.knowledgeUpdate as StoredUpdate | undefined : undefined;
  s.resumed = Boolean(shownBefore && (s.attempt.artifactId || o.leadAnswer(s.attempt.id) !== null));
  s.update = s.phase.id === 'knowledge_update' && !s.resumed ? await o.updateCandidates(s.run, s.item, s.project, s.worktree, s.phase) : null;
  if (s.signal.aborted) throw new AbortedError();
  s.candidates = s.update ? s.update.candidates : s.resumed ? shownBefore!.candidates.map((c) => ({ ...c, content: null })) : null;
  s.shownText = (documentId: string): string => {
    const fresh = s.update?.candidates.find((c) => c.documentId === documentId);
    if (fresh) return fresh.content ?? '';
    const before = shownBefore?.candidates.find((c) => c.documentId === documentId);
    return before ? o.d.knowledge.revision(documentId, before.version).content : '';
  };
  if (s.update && !s.update.candidates.length) {
    transaction(o.d.db, () => {
      o.setAttempt(s.attempt.id, { state: 'complete', outcome: 'no documents to check' });
      o.advance(s.run.id, ACTOR);
    });
    return true;
  }
  return false;
}

/** preparing: the lead, the reviewer seats and the approved knowledge the lead reads. */
async function prepareLead(o: Orchestrator, s: AttemptWork): Promise<void> {
  // preparing: agents and approved knowledge
  s.lead = s.attempt.leadAgentId ? o.d.agents.get(s.attempt.leadAgentId) : await o.selectLead(s.phase, s.item, s.run, []);
  // The seats by the item's weight (seats.ts); an interrupted attempt keeps the reviewers it had.
  // Both are planned again when the weight rises during the attempt (a sensitive path below).
  s.seats = s.phase.id === 'dynamic' ? o.dynamicReviewSeats(s.phase, s.item) : planSeats(s.phase, s.item);
  s.keptReviewers = s.attempt.reviewerAgentIds.length ? s.attempt.reviewerAgentIds.map((id) => o.d.agents.get(id)) : null;
  s.initialLeadProvider = o.leadProviderOf(s.attempt.id, s.lead, s.item);
  s.reviewers = o.planReviewers(s.attempt.id, s.phase, s.lead, s.item, s.keptReviewers, s.seats);
  // No reviewer left only because their CLIs are held or degraded: wait for them rather than
  // hand the review to a person. With at least one reviewer the phase goes on, and the smaller
  // number of independent reviews is recorded in the selection.
  if (s.seats.count > 0 && s.reviewers.length === 0 && !s.attempt.reviewerAgentIds.length) {
    const waiting = o.reviewersWaiting(s.lead, s.item);
    if (waiting) throw new BlockedError({ ...waiting, agent: s.lead.name });
  }
  s.context = s.resumed ? o.d.knowledge.entriesAt(s.attempt.contextRefs as ContextRef[], { budget: KNOWLEDGE_STEP_CHARS, perDocument: UPDATE_DOC_CHARS })
    : s.update ? s.update.context
    : s.index ? o.d.knowledge.contextFor(s.project.id, s.item, { reads: s.phase.step.reads, budget: KNOWLEDGE_STEP_CHARS, related: 10, competencies: `${s.lead.role} ${s.lead.persona.expertise ?? ''}`, runId: s.run.id })
    : o.d.knowledge.contextFor(s.project.id, s.item, { reads: s.phase.step.reads, competencies: `${s.lead.role} ${s.lead.persona.expertise ?? ''}`, runId: s.run.id, ...(s.review?.handOn ? { selected: s.review.result.relevant.filter(r => r.version !== undefined).map(r => ({ documentId: r.documentId, version: r.version!, sectionIds: r.sectionIds })), relevant: s.review.result.relevant.filter(r => r.version === undefined).map(r => r.documentId), selectedDecisions: s.review.result.decisions } : {}) });
  const leadSkills = o.selectSkills(s.lead, s.phase, s.project, s.item);
  const stepLeadSkipped = s.attempt.leadAgentId ? null : o.stepLeadSkipped(s.phase, s.lead, s.item);
  o.mergeSelection(s.attempt.id, (selection) => ({
    ...selection,
    lead: { agentId: s.lead.id, reason: s.attempt.leadAgentId ? 'continuing lead' : o.leadReason(s.phase, s.lead, s.item) },
    ...(stepLeadSkipped ? { stepLeadSkipped } : {}),
    allocation: s.item.allocationMode,
    skills: { ...(selection.skills as Record<string, unknown> | undefined), [s.lead.id]: skillSummary(leadSkills) },
    // What the update's lead was shown, so its reviewers and its approval read the same list.
    ...(s.update ? { knowledgeUpdate: { candidates: s.update.candidates.map(({ content, ...rest }) => ({ ...rest, shown: content !== null })), stat: s.update.stat } } : {}),
  }));
  o.setAttempt(s.attempt.id, { lead_agent_id: s.lead.id, context_refs: JSON.stringify(s.context.map((c) => c.ref)) });
  o.d.knowledge.recordRead(s.project.id, s.attempt.id, { reason: 'initial_context', currentState: o.d.knowledge.currentState(s.project.id), refs: s.context.map(c => c.ref), agentId: s.lead.id, role: 'lead' });
  o.d.knowledge.resolveStale(s.item.id, s.context.map((c) => c.ref), ACTOR);

  // Detect the existing final-review requirement before paid implementation.
  if (s.phase.id === 'dynamic' && s.seats.count > 0) o.requireDynamicReviewers(s.lead, s.item, s.reviewers);
}

/** The lead's turn, from its execution to the frozen artifact. True when the lead stopped the attempt. */
async function runLead(o: Orchestrator, s: AttemptWork): Promise<boolean> {
  const turn = await executeLead(o, s);
  if (await handleLeadStop(o, s, turn)) return true;
  await readLeadBlocks(o, s, turn);
  await settleLeadReadsAndDecisions(o, s, turn);
  await freezeAndReplan(o, s);
  return false;
}

/** Runs the lead (or its tournament) and returns what the later steps of its turn use, with a retry for a missing block. */
async function executeLead(o: Orchestrator, s: AttemptWork): Promise<LeadTurn> {
  // A Knowledge update revises its own answer, not the diffs its reviewers saw.
  // A code step learns how the task is checked, and finds the project's packages in place when tests run here.
  let checking: TestResolution | undefined;
  if (changesCode(s.phase.id)) {
    const nextCheck = s.run.phases.slice(s.run.currentPhaseIndex + 1).find(id => PHASES[id].mode === 'none' && id !== 'preview');
    checking = selectTestCommand(s.project.settings, s.worktree.path, nextCheck ? o.stepFor(s.run, nextCheck).step.tests?.scope : undefined).resolution;
    if (checking.kind === 'command') await placePackages(s.project.repoPath, s.worktree.path, { signal: s.signal });
    if (s.signal.aborted) throw new AbortedError();
  }
  const previous = !s.attempt.findings.length || s.phase.kind === 'change' ? null
    : s.phase.id === 'knowledge_update' ? o.previousAnswer(s.run.id, s.phase.id, s.attempt.attempt)
    : o.previousArtifact(s.run.id, s.phase.id, s.attempt.attempt);
  // Read only the preceding version of this phase, once for both the resumed and standalone prompts.
  const prior = s.attempt.attempt > 1
    ? o.attempts(s.run.id).find(a => a.phase === s.phase.id && a.attempt === s.attempt.attempt - 1)
    : undefined;
  const revisionGuidance = prior?.artifactId && prior.selection.roadmapTaskFingerprint === roadmapTaskFingerprint(s.item)
    ? leadRevisionGuidance({
      criteria: s.item.acceptance.length, strictness: s.item.runPolicy.strictness,
      findings: s.attempt.findings, previousFindings: prior.findings,
      artifactHash: o.artifact(prior.artifactId).contentHash, reviews: o.reviews(prior.id),
      retryAfterBlock: s.attempt.selection.retryAfterBlock === true,
    }) : '';
  // A change or document step can wait for a teammate's answer (leadQuestion.ts); the other steps cannot.
  const mayAsk = s.phase.kind === 'change' || s.phase.kind === 'document';
  // A step that writes runs the project's code, so it gets the project keys and may ask for a missing one (keyRequest.ts).
  const askKeys = mayAsk && s.phase.mode === 'workspace_write' && Boolean(o.d.projectKeys);
  // A writing step of a task the person gave autonomy: its lead may rewrite a criterion the work proved wrong (criteriaRevision.ts).
  const reviseCriteria = o.leadMayReviseCriteria(s.item, s.phase);
  // A code step whose later check runs the affected tests: its developer names the tests of its change (affectedTests.ts).
  const nameTests = o.namesAffectedTests(s.run, s.phase, s.project);
  // Built for each engine a lead runs on: its identity and the CLI's own rules (agy's) go with that CLI,
  // and a lead that hands over must not pass on its identity.
  // A project run's research or business slice writes the document later slices build on: its lead gets its document rules.
  const documentStage = ['research', 'business'].includes(o.projectRunStageOf(s.item) ?? '');
  const prompt = async (runsAs: Agent, assignedServers?: readonly string[]) => {
    const prepared = o.prepareRevisionSkills(s.attempt.id, runsAs, s.phase, s.project, s.item);
    const authorLessons = documentStage ? lessonsBlock(o.d.knowledge, s.project.id, runsAs.id, 'document') : '';
    const lessonSel = changesCode(s.phase.id) || s.phase.kind === 'change'
      ? o.repoLessonsSelectionFor(s.project, s.item, s.worktree)
      : { block: '', ruleIds: [] };
    if (s.attempt.attempt === 1) {
      recordAttemptMemoryInjection(o.d.db, s.attempt.id, {
        repoRuleIds: lessonSel.ruleIds,
        skillHashes: prepared.skills.selected.map((s) => s.contentHash),
        weight: weightOf(s.item),
      });
    }
    const combinedLessons = [authorLessons, lessonSel.block, limitsBlock({ db: o.d.db, knowledge: o.d.knowledge }, s.project.id, 'lead')].filter(Boolean).join('\n\n');
    return buildLeadPrompt({
      agent: runsAs,
      project: s.project,
      item: s.item,
      phase: s.phase,
      ...(assignedServers ? { assignedServers } : {}),
      ...(combinedLessons ? { lessons: combinedLessons } : {}),
      ...o.projectGoal(s.project.id),
      ...o.projectGoals(s.project.id),
      attempt: s.attempt.attempt,
      ...(typeof s.attempt.selection.recoveryPlanRevision === 'number' ? { recoveryPlanRevision: s.attempt.selection.recoveryPlanRevision } : {}),
      context: [{ title: 'Current project evidence and knowledge index', canonicalKey: 'host:knowledge', version: 1, content: o.d.knowledge.contextHeader(s.project.id) }, ...s.context.map<ContextDocument>((c) => ({ title: c.title, canonicalKey: c.ref.canonicalKey, version: c.ref.version, content: c.content }))],
      findings: s.attempt.findings, revisionGuidance,
      ...(previous ? { previous: { attempt: previous.attempt, content: previous.content } } : {}),
      humanNotes: o.userNotes(s.run),
      ...(s.phase.kind === 'plan' ? {
        maxPlanItems: Math.max(1, Math.min(20, o.d.workItems.childCapacity(s.item.id))),
        workflows: o.d.workflows.list(),
        existingWorkItems: o.d.workItems.list(s.project.id).filter(existing => existing.id !== s.item.id).map(existing => ({ id: existing.id, parentId: existing.parentId, title: existing.title, state: existing.state })),
      } : {}),
      skills: prepared.skills.selected,
      ...(prepared.remediation ? { capabilityRemediation: prepared.remediation } : {}),
      ...(s.mergeConflict ? { mergeConflict: s.mergeConflict } : {}),
      attachments: o.attachmentBlock(s.item.id),
      screens: triesOut(o, s.run) && changesCode(s.phase.id),
      ...(changesCode(s.phase.id) ? o.roadmapWork(s.project.id, s.item.id, s.attempt.id) : {}),
      ...(checking ? { tests: checking, testStep: s.run.phases.some((p) => PHASES[p].kind === 'test' && p !== 'preview') } : {}),
      ...(await o.fileList(runsAs, s.worktree)),
      ...(s.index ? { knowledgeStep: reviewLeadBlock(s.index) } : {}),
      ...(s.update ? { knowledgeStep: updateLeadBlock(s.update.candidates, { stat: s.update.stat, note: s.update.note }, updateSettings(s.phase.step)) } : {}),
      ...(s.review ? { reviewNotes: reviewNotes(s.review.brief, s.review.result), contradictionsListed: s.review.result.contradictions.length > 0 } : {}),
      ...(mayAsk ? { teammates: o.d.agents.listForProject(s.project.id).filter((a) => a.id !== runsAs.id).slice(0, 30).map((a) => `${a.name} (${a.role})`) } : {}),
      ...(askKeys && !runsAs.system ? { askKeys: true } : {}),
      ...(reviseCriteria ? { reviseCriteria: true } : {}),
      ...(nameTests ? { nameAffectedTests: true } : {}),
      ...(s.phase.mode === 'workspace_write' ? { desktopApps: boardOptions(o.d.db, s.project.id).desktopApps } : {}),
    });
  };
  const warmPrompt = s.attempt.attempt > 1
    ? async (runsAs: Agent, _assignedServers?: readonly string[]) => {
      const prepared = o.prepareRevisionSkills(s.attempt.id, runsAs, s.phase, s.project, s.item);
      return buildWarmLeadRevisionPrompt({
        agent: runsAs,
        project: s.project,
        item: s.item,
        phase: s.phase,
        attempt: s.attempt.attempt,
        ...(typeof s.attempt.selection.recoveryPlanRevision === 'number' ? { recoveryPlanRevision: s.attempt.selection.recoveryPlanRevision } : {}),
        findings: s.attempt.findings, revisionGuidance,
        humanNotes: o.userNotes(s.run),
        ...(s.phase.mode === 'workspace_write' ? { desktopApps: boardOptions(o.d.db, s.project.id).desktopApps } : {}),
        ...(s.phase.kind === 'plan' ? { maxPlanItems: Math.max(1, Math.min(20, o.d.workItems.childCapacity(s.item.id))) } : {}),
        ...(prepared.remediation ? { capabilityRemediation: prepared.remediation } : {}),
        ...(s.mergeConflict ? { mergeConflict: s.mergeConflict } : {}),
        screens: triesOut(o, s.run) && changesCode(s.phase.id),
        ...(s.index ? { knowledgeStep: reviewLeadBlock(s.index) } : {}),
        ...(s.update ? { knowledgeStep: updateLeadBlock(s.update.candidates, { stat: s.update.stat, note: s.update.note }, updateSettings(s.phase.step)) } : {}),
        ...(reviseCriteria ? { reviseCriteria: true } : {}),
      });
    }
    : undefined;
  // Windows: a CLI that cannot be confined there may write into the person's own checkout. It
  // is compared before and after the lead's run (runGuard.ts); a change stops the item below.
  const cleanupLeadDocs = materializeWorktreeKnowledge(s.worktree.path, o.d.knowledge, s.context.map((c) => c.ref));
  const window = s.phase.mode === 'workspace_write' ? await o.guard.open(s.project.id, s.run.id, s.project.repoPath) : null;
  const { result, agent: firstLead } = await executeLeadWithOptionalTournament(o, 
    s.run, s.attempt, s.phase, s.project, s.item, s.lead, prompt, s.context, s.worktree, s.signal, warmPrompt,
  ).finally(() => {
    if (window) o.closeCheckoutWindow(window, s.run, s.attempt, s.phase);
    else cleanupLeadDocs();
  });
  cleanupLeadDocs();
  if (s.signal.aborted) throw new AbortedError();
  s.usedLead = firstLead;
  if (s.usedLead.id !== s.lead.id) o.setAttempt(s.attempt.id, { lead_agent_id: s.usedLead.id });
  s.leadAnswer = result.answer ?? '';
  if (s.attempt.attempt > 1) {
    if (prior?.outcome === 'fast gate deferred to testing' && o.hasPriorPhaseSession(s.run.id, s.phase.id, s.attempt.id, s.usedLead)) {
      const merged = mergeRetriedLeadAnswer(o.leadAnswer(prior.id) ?? '', s.leadAnswer);
      if (merged !== s.leadAnswer) {
        s.leadAnswer = merged;
        o.updateLatestLeadAnswer(s.attempt.id, s.leadAnswer);
      }
    }
  }
  // One more run of the lead for a block its answer lacked (retryBlock): when the current attempt
  // already holds a warm CLI session for `runsAs`, send only the delta `addendum`; otherwise include
  // the step's prompt. Carry forward deliverable fences from the earlier turn of this attempt.
  let retries = 0;
  const retryLead = async (addendum: string): Promise<string> => {
    const priorAnswer = s.leadAnswer;
    const cleanupRetryDocs = materializeWorktreeKnowledge(s.worktree.path, o.d.knowledge, s.context.map((c) => c.ref));
    const retried = await executeWithFallback(o, s.run, s.attempt, s.phase, s.usedLead, 'lead', async (runsAs) => (
      o.hasAttemptSession(s.attempt.id, 'lead', runsAs) ? addendum : `${await prompt(runsAs)}\n\n${addendum}`
    ), s.worktree.path, s.signal, roadmapTaskFingerprint(s.item), undefined, ++retries)
      .finally(() => cleanupRetryDocs());
    if (s.signal.aborted) throw new AbortedError();
    if (retried.agent.id !== s.usedLead.id) {
      s.usedLead = retried.agent;
      o.setAttempt(s.attempt.id, { lead_agent_id: s.usedLead.id });
    }
    const merged = mergeRetriedLeadAnswer(priorAnswer, retried.result.answer ?? '');
    if (merged !== (retried.result.answer ?? '')) o.updateLatestLeadAnswer(s.attempt.id, merged);
    return merged;
  };
  return { result, mayAsk, askKeys, reviseCriteria, nameTests, retryLead };
}

/** The lead stopped on its own: a question, a missing key, a blocked goal, a follow-up, or conflict markers left. */
async function handleLeadStop(o: Orchestrator, s: AttemptWork, turn: LeadTurn): Promise<boolean> {
  const { result, mayAsk, askKeys, reviseCriteria, nameTests, retryLead } = turn;
  // The lead stopped to ask a teammate: nothing is frozen or reviewed; the answer resumes the
  // step as a note (resume). The question stays on the attempt, so the run's questions can be counted.
  let question = mayAsk ? extractLeadQuestion(s.leadAnswer) : null;
  // A question block that does not parse: the lead meant to ask, so it is asked for the block once
  // more; a retry that drops the block asks nothing and is reviewed as it is.
  if (mayAsk && !question && hasFence(s.leadAnswer, LEAD_QUESTION_FENCE)) {
    const questionProblem = 'its JSON does not parse, it lacks "agent" or "question", or a question with class owner lacks "matters" (why the decision matters to the person) or 2 or 3 "choices" ({"label", "means"}, and "recommend" with the reason on the one you would take) written for the person';
    const retried = await o.retryBlock<LeadQuestion | null>(s.run, s.attempt, s.phase, s.usedLead, 'lead', LEAD_QUESTION_BLOCK, { answer: s.leadAnswer, problem: questionProblem }, (answer) => {
      if (!hasFence(answer, LEAD_QUESTION_FENCE)) return { value: null };
      const asked = extractLeadQuestion(answer);
      return asked ? { value: asked } : { problem: questionProblem };
    }, retryLead);
    s.leadAnswer = retried.answer;
    question = retried.value;
  }
  if (s.phase.id === 'dynamic') {
    const ownerQuestion = o.getAttempt(s.attempt.id).selection.dynamicOwnerQuestion as LeadQuestion | undefined;
    if (ownerQuestion) question = {...ownerQuestion,class:'owner'};
    if (question && !ownerQuestion && o.d.expert) {
      const latest = o.d.db.prepare("SELECT id FROM executions WHERE attempt_id = ? AND agent_id = ? AND role = 'lead' AND mode = 'workspace_write' AND state = 'succeeded' ORDER BY rowid DESC LIMIT 1").get(s.attempt.id,s.usedLead.id) as {id:string}|undefined;
      if (!latest) throw new BlockedError({code:'internal',error:m.srv_dynamic_core_missing_proof()});
      const reply = o.d.expert.fallbackQuestion({projectId:s.run.projectId,workItemId:s.item.id,runId:s.run.id,attemptId:s.attempt.id,leadAgentId:s.usedLead.id,leadExecutionId:latest.id,taskFingerprint:roadmapTaskFingerprint(s.item),host:true},
        {...question,role:question.role ?? 'opinion',class:question.class ?? 'technical'});
      question = {...question,questionId:reply.questionId,...(reply.toPerson ? {class:'owner' as const} : {})};
      if (reply.decided || reply.decideNow) {
        const note = reply.decided ? `Answer from the existing decision record: ${reply.answer}` : reply.instruction ?? 'Your technical consultation allowance is exhausted. Choose a reversible approach within the original scope and record the decision as assumed with its reason.';
        transaction(o.d.db,()=>{
          o.mergeSelection(s.attempt.id,selection=>({...selection,dynamicConsultLimit:reply.decideNow===true,leadQuestion:question}));
          o.setAttempt(s.attempt.id,{state:'failed',outcome:'consultation answered by policy'});
          const next=o.nextAttemptNumber(s.run.id,s.phase.id);
          o.createAttempt(s.run.id,s.phase.id,next,s.usedLead.id,[...s.attempt.findings,{severity:'major',location:'user',evidence:note,fix:''}],{retryAfterBlock:true,revisionBase:next-1});
        });
        return true;
      }
    }
  }
  if (question) {
    o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, leadQuestion: question }));
    // A question the project already decided is answered from the record: no teammate run, no
    // block. The next attempt reads the answer as a note with the findings it was fixing, as it
    // would after a resume.
    const decided = question.class !== 'owner' && question.contextLevel !== 'question' && question.questionId ? projectDecidedAnswer(o.d.knowledge, s.item.projectId, question.questionId, false, s.item.id) : null;
    // A lead that keeps asking what the record already told it goes to the Hub's limit, like any other question.
    const answered = o.attempts(s.run.id).filter((a) => a.phase === s.phase.id && typeof a.selection.decidedAnswer === 'string').length;
    if (decided !== null && answered < MAX_LEAD_QUESTIONS) {
      transaction(o.d.db, () => {
        const current = o.getAttempt(s.attempt.id);
        const open = (current.selection.pendingFindings as Finding[] | undefined) ?? current.findings;
        const noted: Finding = { severity: 'major', location: 'user', evidence: `Answer from the project's decision record to your question "${question.question}": ${decided}`, fix: '' };
        o.setAttempt(s.attempt.id, { state: 'failed', outcome: `asked a question the project had decided (${question.questionId})` });
        const next = o.nextAttemptNumber(s.run.id, s.phase.id);
        // The lead that asked goes on (the stored row; the caller's copy predates the selection).
        o.createAttempt(s.run.id, s.phase.id, next, current.leadAgentId, [...open, noted], { retryAfterBlock: true, revisionBase: next - 1, decidedAnswer: question.questionId });
        o.emit(s.run.id, 'run.question_answered', { attemptId: s.attempt.id, workItemId: s.run.workItemId, phase: s.phase.id, questionId: question.questionId, agent: question.agent });
      });
      return true;
    }
    throw new BlockedError({ code: 'lead_question', ...question });
  }
  // The lead rewrote criteria the work proved wrong: they take effect at once, before the work is checked on them.
  if (reviseCriteria && o.applyLeadCriteria(s.run.id, s.attempt.id, s.item.id, s.leadAnswer, s.usedLead.name)) { s.item = o.d.workItems.get(s.item.id); s.attempt.selection = o.getAttempt(s.attempt.id).selection; }
  // The lead stopped for a project key: the person stores it and the run resumes (resumeForKeys).
  let keyRequest = askKeys ? extractKeyRequest(s.leadAnswer) : null;
  // A key block that does not parse: the lead meant to stop for a key, so it is asked for the block once
  // more; a retry that drops the block asks for nothing and is reviewed as it is.
  if (askKeys && !keyRequest && hasFence(s.leadAnswer, KEY_REQUEST_FENCE)) {
    const keyProblem = 'its JSON does not parse, or it names no key in capitals such as STRIPE_KEY';
    const retried = await o.retryBlock<KeyRequest | null>(s.run, s.attempt, s.phase, s.usedLead, 'lead', KEY_REQUEST_BLOCK, { answer: s.leadAnswer, problem: keyProblem }, (answer) => {
      if (!hasFence(answer, KEY_REQUEST_FENCE)) return { value: null };
      const asked = extractKeyRequest(answer);
      return asked ? { value: asked } : { problem: keyProblem };
    }, retryLead);
    s.leadAnswer = retried.answer;
    keyRequest = retried.value;
  }
  if (keyRequest) {
    o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, keyRequest }));
    // Stored means readable: a key whose value is gone is asked for again.
    const stored = new Set(Object.keys(o.d.projectKeys!.environment(s.item.projectId)));
    const missing = keyRequest.names.filter((name) => allowedKeyName(name) && !stored.has(name));
    if (missing.length) throw new BlockedError({ code: 'missing_project_key', names: missing, reason: keyRequest.reason });
    // A lead that keeps asking for what it has or cannot have waits for the person after the limit.
    if (o.attempts(s.run.id).filter((a) => a.selection.keyRequest).length > MAX_KEY_REQUESTS) {
      throw new BlockedError({ code: 'missing_project_key', names: keyRequest.names, reason: keyRequest.reason });
    }
    // Nothing the person can add: the lead goes on with a note saying why.
    transaction(o.d.db, () => {
      const current = o.getAttempt(s.attempt.id);
      const open = (current.selection.pendingFindings as Finding[] | undefined) ?? current.findings;
      o.setAttempt(s.attempt.id, { state: 'failed', outcome: 'asked for project keys it has or cannot have' });
      const next = o.nextAttemptNumber(s.run.id, s.phase.id);
      o.createAttempt(s.run.id, s.phase.id, next, current.leadAgentId, [...open, { severity: 'major', location: 'user', evidence: keyRequestNote(keyRequest, stored), fix: '' }], { retryAfterBlock: true, revisionBase: next - 1 });
    });
    return true;
  }
  // The CLI's own goal judge ended the loop as blocked (ExecutionResult.goalEnd): by the lead's own account the
  // criteria are not met and more turns of its own would not meet them. That is not finished work to freeze, test
  // and review: the run stops with the lead's account of the obstacle, and the recovery decides the next step from
  // it (a question or a key request above is the lead's own, more exact way to stop, and came first).
  // Not a second time for a step whose obstacle is already kept as an open point: that work is frozen, tested and reviewed as it is.
  if (result.goalEnd === 'blocked' && !o.getRun(s.run.id).openPoints?.some((point) => point.phase === s.phase.id && point.gate === 'obstacle')) {
    // The lead's machine blocks (its decisions, checks) are read elsewhere; the person reads only its account.
    // keyword-ok: an orqestria-* fence is machine syntax the host defines, not prose.
    const account = s.leadAnswer.replace(/```orqestria-[\w-]*[^\n]*\n[\s\S]*?(?:```|$)/g, '').trim();
    throw new BlockedError({ code: 'goal_blocked', phase: s.phase.id, agent: s.usedLead.name, obstacle: account.slice(0, GOAL_OBSTACLE_CHARS) });
  }
  // The tests the lead named for its change: the next check runs them instead of the whole suite (executeTestCheck).
  if (nameTests) {
    const named = extractAffectedTests(s.leadAnswer);
    if (named) o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, affectedTests: named }));
  }
  // Only a successfully finished lead can park. Questions/keys above and uncertain execution
  // recovery take precedence. An old request from a failed fallback engine is never reused.
  const followup = o.getAttempt(s.attempt.id).selection.followup as TaskFollowup | undefined;
  if (followup && followup.taskFingerprint === roadmapTaskFingerprint(o.d.workItems.get(s.item.id))) {
    const completed = o.d.db.prepare("SELECT id FROM executions WHERE attempt_id = ? AND role = 'lead' ORDER BY rowid DESC LIMIT 1").get(s.attempt.id) as { id: string } | undefined;
    const succeeded = o.d.db.prepare("SELECT 1 FROM executions WHERE id = ? AND state = 'succeeded'").get(followup.executionId);
    if (completed?.id === followup.executionId && succeeded) {
      o.mergeSelection(s.attempt.id, selection => ({ ...selection, followupCheckpoint: s.leadAnswer }));
      throw new BlockedError({ code: 'scheduled_followup', until: followup.until, reason: followup.reason, requestId: followup.requestId, agent: s.usedLead.name });
    }
  }
  // Conflict markers are never committed: they go back to the lead as findings.
  if (s.phase.kind === 'change') {
    const markers = await o.d.worktrees.conflictMarkers(s.worktree.id);
    if (s.signal.aborted) throw new AbortedError();
    if (markers.length) {
      const files = [...new Set(markers.map((m) => m.file))];
      o.revise(s.run, s.attempt, s.phase, markers.slice(0, 10).map<Finding>((m) => ({
        severity: 'major',
        location: `${m.file}:${m.line}`,
        evidence: `A conflict marker is still in the file: "${m.text}"`,
        fix: 'Resolve the conflict and remove every <<<<<<<, ======= and >>>>>>> line',
      })), [`conflict markers left in ${files.join(', ')}; nothing was committed`]);
      return true;
    }
  }
  return false;
}

/** The machine blocks of the lead's answer (knowledge update, Roadmap, knowledge review, plan, screens), retried once when unusable. */
async function readLeadBlocks(o: Orchestrator, s: AttemptWork, turn: LeadTurn): Promise<void> {
  const { retryLead } = turn;
  // A Knowledge update's answer is checked before its reviewers see it, as the diffs it makes. An
  // answer whose block cannot be used is asked for once more; still unusable, nothing is changed,
  // confirmed or flagged, and the artifact says why.
  s.frozen = s.leadAnswer;
  if (s.candidates) {
    const settings = updateSettings(s.phase.step);
    const parse = (answer: string): { value: UpdateResult } | { problem: string } => {
      const parsed = parseUpdateAnswer(answer, s.candidates!, settings);
      return 'error' in parsed ? { problem: parsed.error } : { value: parsed.result };
    };
    const first = parse(s.leadAnswer);
    let update: UpdateResult;
    if ('value' in first) update = first.value;
    else {
      const retried = await o.retryBlock(s.run, s.attempt, s.phase, s.usedLead, 'lead', KNOWLEDGE_UPDATE_BLOCK, { answer: s.leadAnswer, problem: first.problem }, parse, retryLead);
      s.leadAnswer = retried.answer;
      update = retried.value ?? { changes: [], revalidated: [], outdated: [], dropped: [`The ${KNOWLEDGE_UPDATE_BLOCK.fence} block could not be used: ${retried.problem}`] };
    }
    s.frozen = renderUpdateArtifact(s.leadAnswer, update, s.shownText);
    // What the answer named that is no candidate is left out, and said so (spec: "dropped and recorded").
    if (update.dropped.length) o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, knowledgeUpdate: { ...(selection.knowledgeUpdate as StoredUpdate), dropped: update.dropped } }));
  }
  // The Roadmap change set (roadmap/maintenance.ts): a block that is missing, refused by the schema,
  // staged against an old version or leaving changed files uncovered is asked for once more with
  // the exact problem; still refused, the work goes on without it, the reviewers and the person are
  // told (reviewBlock, phase_attempt.block_skipped), and the Roadmap waits for a later repair.
  if (s.phase.kind === 'change' && s.phase.id !== 'merge_resolution' && o.d.roadmapMaintenance) {
    const maintenance = o.d.roadmapMaintenance;
    const reconcile = async (answer: string): Promise<string | null> => {
      try {
        o.d.roadmapClassification?.requireClassified(s.item.id);
        const roadmapScope = { projectId: s.run.projectId, workItemId: s.item.id, runId: s.run.id, attemptId: s.attempt.id, agentId: s.usedLead.id };
        maintenance.recordAnswer(roadmapScope, answer);
        // Every changed file has a part, a deleted source changes its part, a new surface is named (roadmap/coverage.ts).
        await maintenance.checkCoverage(roadmapScope, s.worktree);
        return null;
      } catch (error) {
        if (error instanceof DomainError) return error.message;
        throw error;
      }
    };
    const problem = await reconcile(s.leadAnswer);
    if (problem) {
      const retried = await o.retryBlock<true>(s.run, s.attempt, s.phase, s.usedLead, 'lead', maintenance.changesBlock(s.project.id), { answer: s.leadAnswer, problem }, async (answer) => {
        const again = await reconcile(answer);
        return again ? { problem: again } : { value: true };
      }, retryLead);
      s.leadAnswer = retried.answer;
      // A set the coverage check still refuses is not sealed: the reviewers would have to reject it.
      if (!retried.value) maintenance.withdraw(s.attempt.id);
    }
  }
  // A Knowledge review's block is read before the brief is frozen, so a corrected brief is the artifact.
  if (s.index) {
    const parse = (answer: string): { value: ReviewResult } | { problem: string } => {
      const parsed = parseReviewAnswer(answer, s.index!, { decisions: o.d.knowledge.decisions.list(s.project.id), roadmapIds: o.d.roadmap?.items(s.project.id).map(part => part.id) });
      return 'error' in parsed ? { problem: parsed.error } : { value: parsed.result };
    };
    const first = parse(s.leadAnswer);
    let review: ReviewResult;
    if ('value' in first) review = first.value;
    else {
      const retried = await o.retryBlock(s.run, s.attempt, s.phase, s.usedLead, 'lead', KNOWLEDGE_REVIEW_BLOCK, { answer: s.leadAnswer, problem: first.problem }, parse, retryLead);
      s.leadAnswer = retried.answer;
      s.frozen = s.leadAnswer;
      review = retried.value ?? { relevant: [], contradictions: [], outdated: [], dropped: [`The ${KNOWLEDGE_REVIEW_BLOCK.fence} block could not be used: ${retried.problem}`] };
    }
    o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, knowledgeReview: review }));
  }
  // A plan that cannot be read makes no work items: asked for once more; still unusable, the run
  // waits for a person with the reason rather than spend a revision round on the format.
  if (s.phase.kind === 'plan') {
    const submittedPlan = o.d.phaseResult?.submittedPlanJson(s.attempt.id) ?? null;
    if (submittedPlan && 'error' in parsePlan(s.leadAnswer)) {
      s.leadAnswer = s.leadAnswer.trim() ? `${s.leadAnswer.trim()}\n\n\`\`\`json\n${submittedPlan}\n\`\`\`` : submittedPlan;
      s.frozen = submittedPlan;
    }
    const parse = (answer: string): { value: ReturnType<typeof parsePlan> } | { problem: string } => {
      const parsed = parsePlan(answer);
      return 'error' in parsed ? { problem: parsed.error } : { value: parsed };
    };
    const first = parse(s.leadAnswer);
    if ('problem' in first) {
      const retried = await o.retryBlock(s.run, s.attempt, s.phase, s.usedLead, 'lead', { ...PLAN_BLOCK, required: true }, { answer: s.leadAnswer, problem: first.problem }, parse, retryLead);
      s.leadAnswer = retried.answer;
      s.frozen = s.leadAnswer;
      if (!retried.value) throw new BlockedError({ code: 'block_unusable', block: PLAN_BLOCK.fence, agent: s.usedLead.name, problem: retried.problem ?? '' });
    }
  }
  // The screens the step asked for (prompts.ts screensBlock): missing or unreadable, asked for once
  // more; still missing, the project's own pages are photographed (defaultScreens) and the person is told.
  if (triesOut(o, s.run) && changesCode(s.phase.id) && parseScreens(s.leadAnswer) === null) {
    const submittedScreens = o.d.phaseResult?.submittedScreens(s.attempt.id) ?? null;
    if (submittedScreens !== null) {
      s.leadAnswer = `${s.leadAnswer.trim()}\n\n\`\`\`${SCREENS_FENCE}\n${JSON.stringify(submittedScreens)}\n\`\`\``.trim();
    }
  }
  if (triesOut(o, s.run) && changesCode(s.phase.id) && parseScreens(s.leadAnswer) === null) {
    const screensProblem = (answer: string) => (hasFence(answer, SCREENS_FENCE) ? 'its JSON does not parse into a list of screens' : 'there was none');
    const retried = await o.retryBlock(s.run, s.attempt, s.phase, s.usedLead, 'lead', SCREENS_BLOCK, { answer: s.leadAnswer, problem: screensProblem(s.leadAnswer) }, (answer): { value: Screen[] } | { problem: string } => {
      const screens = parseScreens(answer);
      return screens ? { value: screens } : { problem: screensProblem(answer) };
    }, retryLead);
    s.leadAnswer = retried.answer;
  }
}

/** The knowledge the lead had to read, and a Dynamic lead's decisions: recorded, or a question for the person. */
async function settleLeadReadsAndDecisions(o: Orchestrator, s: AttemptWork, turn: LeadTurn): Promise<void> {
  const { retryLead } = turn;
  let unread = o.d.knowledge.missingRequiredReads(s.attempt.id, s.usedLead.id, 'lead');
  if (unread.length && s.leadAnswer.trim()) {
    satisfyWorktreeReads(o.d.knowledge, s.item.projectId, s.attempt.id, s.usedLead.id, 'lead', unread);
    unread = [];
  }
  if (s.phase.id === 'dynamic') {
    let decisions=extractDecisions(s.leadAnswer,{keepUnapprovedDirection:true}).decisions;
    // This is the lead's decision journal, not a request to authorize an operation. Its structured
    // class determines whether an owner decision is needed: technical records can describe preserved
    // data, avoided costs or unchanged access without manufacturing a new question after the work.
    // Direction decisions retain their existing allowance and owner-reserved backstop.
    const leadTaskId = leadTaskForWorkItem(o.d.db, s.item.id);
    const allowances = taskAllowances(o.d.db, leadTaskId);
    const stops = (decision: (typeof decisions)[number]) => decision.class === 'direction'
      && (!(decision.basis !== 'assumed' && allowances.includes('direction_decisions')) || isOwnerQuestion(`${decision.choice} ${decision.why} ${decision.cost ?? ''}`))
      && !projectDecidedAnswer(o.d.knowledge,s.item.projectId,decision.questionId,true,s.item.id);
    // A direction label stops the run for a person, so the lead confirms it once against the class rule first
    // (bench 2026-11-25: kept scope and a blocked tool were filed as direction). The lead's second label stands.
    const labelled = decisions.filter(stops);
    if (labelled.length && !o.getAttempt(s.attempt.id).selection.directionConfirmed) {
      o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, directionConfirmed: true }));
      s.leadAnswer = await retryLead(directionConfirmPrompt(labelled));
      decisions = extractDecisions(s.leadAnswer,{keepUnapprovedDirection:true}).decisions;
    }
    for (const decision of decisions) {
      const directionAllowed = decision.class === 'direction' && decision.basis !== 'assumed' && allowances.includes('direction_decisions');
      const owner=decision.class === 'direction' && (!directionAllowed || isOwnerQuestion(`${decision.choice} ${decision.why} ${decision.cost ?? ''}`));
      if (owner && !projectDecidedAnswer(o.d.knowledge,s.item.projectId,decision.questionId,true,s.item.id)) {
        // The person answers by picking the lead's choice, its recommended answer, or one of the alternatives it weighed (the card adds the team's way).
        const answer = (label: string, extra: { means?: string; recommend?: string } = {}) => ({ label: label.length > 120 ? `${label.slice(0, 119)}…` : label, ...extra });
        const question:LeadQuestion={agent:s.usedLead.name,question:`${decision.choice} — ${decision.why}${decision.cost ? ` (${decision.cost})` : ''}`,questionId:decision.questionId,class:'owner',role:'opinion',
          choices:[answer(decision.choice,{...(decision.cost ? {means:decision.cost} : {}),recommend:decision.why}),...(decision.alternatives ?? []).map(alternative=>answer(alternative))],...(decision.class === 'direction' && !directionAllowed ? {ownerField:'direction' as const} : {})};
        o.mergeSelection(s.attempt.id,selection=>({...selection,dynamicOwnerQuestion:question,leadQuestion:question}));
        throw new BlockedError({code:'lead_question',...question});
      }
      if (!owner && !projectDecidedAnswer(o.d.knowledge,s.item.projectId,decision.questionId,false,s.item.id)) {
        recordReviewDecision(o.d.knowledge,{
          projectId:s.item.projectId,workItem:{id:s.item.id,title:s.item.title},phase:'dynamic',questions:[decision.questionId],questionIds:[decision.questionId],
          decision:decision.choice,why:decision.why,decidedBy:s.usedLead.name,assumed:decision.basis==='assumed',decisionClass:decision.class,directionAuthorized:directionAllowed,
        });
        if (directionAllowed) o.d.events.append({ projectId: s.item.projectId, type: 'authority.allowance_used', actor: RUNTIME_ACTOR, payload: { taskId: leadTaskId, workItemId: s.item.id, runId: s.run.id, allowance: 'direction_decisions', label: decision.choice.slice(0, 100) } });
      }
    }
    const unresolved = o.getAttempt(s.attempt.id).selection.dynamicOwnerQuestion as LeadQuestion|undefined;
    if (unresolved) throw new BlockedError({code:'lead_question',...unresolved});
    o.d.applyDynamicProposals?.(s.item.id,s.leadAnswer,s.usedLead.name,s.usedLead.id);
  }
  if (unread.length) { o.mergeSelection(s.attempt.id, selection => ({ ...selection, unreadKnowledge: unread })); throw new BlockedError(m.srv_knowledge_read_required()); }
}

/** Freezes the artifact; a risky change raises the weight, and the reviewers follow the CLI that actually wrote it. */
async function freezeAndReplan(o: Orchestrator, s: AttemptWork): Promise<void> {
  s.artifact = await freezeArtifact(o, s.run, s.attempt, s.phase, s.item, s.usedLead, s.frozen, s.worktree);
  if (s.signal.aborted) throw new AbortedError();
  // A change under a path the project marks as sensitive, or one that adds an external effect, proves
  // the work risky (workflow/riskSignals.ts): the weight rises and this attempt's review is already the heavier one.
  let replanned = false;
  if (s.phase.kind === 'change' && s.phase.id !== 'merge_resolution') {
    const patterns = sensitivePatterns(s.project.settings.sensitivePaths);
    const hit = riskSignal({ files: await o.d.worktrees.changedFiles(s.worktree.id), patch: s.artifact.content, sensitive: patterns });
    if (s.signal.aborted) throw new AbortedError();
    // The raise and the heavier seats are one write: an interruption cannot leave a heavy item with one seat.
    if (hit) {
      transaction(o.d.db, () => {
        if (!o.raiseWeight(s.run, hit.by, hit.detail)) return;
        const raised = o.d.workItems.get(s.item.id);
        s.seats = planSeats(s.phase, raised);
        s.reviewers = o.planReviewers(s.attempt.id, s.phase, s.usedLead, raised);
        replanned = true;
      });
    }
  }
  // When the lead handed over or fell back to another CLI during its run, re-pair the reviewers
  // against the CLI that actually wrote the artifact before any reviewer starts.
  if (!replanned && !s.keptReviewers && s.seats.count > 0 && s.phase.id !== 'dynamic') {
    const actualLeadProvider = o.leadProviderOf(s.attempt.id, s.usedLead, s.item);
    if (s.usedLead.id !== s.lead.id || actualLeadProvider !== s.initialLeadProvider) {
      s.reviewers = o.planReviewers(s.attempt.id, s.phase, s.usedLead, o.d.workItems.get(s.item.id));
    }
  }
}

/** Gates on the frozen artifact before review: checkout, pending merges, a knowledge review's block, plan limits, the diff gate. */
async function gateFrozenArtifact(o: Orchestrator, s: AttemptWork): Promise<boolean> {
  const artifact = s.artifact!;
  if (o.stopForCheckout(s.run, s.attempt, s.phase, s.item, artifact)) return true;

  // Another queued branch is new source input, not a reason to review an intermediate
  // composition. Keep this owner and the frozen baseline until the final combined artifact.
  const mergeBase = s.phase.id === 'dynamic' ? o.mergeReviewBase(s.run) : undefined;
  const merging = mergeBase ? o.d.worktrees.get(s.worktree.id).mergeState : null;
  if (mergeBase && merging?.inProgress && merging.pending.length && artifact.commitSha) {
    transaction(o.d.db, () => {
      o.d.worktrees.finishMerge(s.worktree.id, artifact.commitSha!, ACTOR, mergeBase.commitSha);
      o.setAttempt(s.attempt.id, { state: 'revision_requested', outcome: 'merge resolved; pending branches precede final verification' });
      o.createAttempt(s.run.id, s.phase.id, s.attempt.attempt + 1, o.getAttempt(s.attempt.id).leadAgentId, [], { revisionBase: s.attempt.attempt, nextMerge: true });
    });
    return true;
  }

  // An attempt that already had its artifact (resumed after the lead's execution) reads the block from
  // it; one that cannot be used leaves an empty review and tells the person, as after a failed retry.
  if (s.index && !o.getAttempt(s.attempt.id).selection.knowledgeReview) {
    const parsed = parseReviewAnswer(artifact.content, s.index, { decisions: o.d.knowledge.decisions.list(s.project.id), roadmapIds: o.d.roadmap?.items(s.project.id).map(part => part.id) });
    if ('error' in parsed) o.emit(s.run.id, 'phase_attempt.block_skipped', { attemptId: s.attempt.id, workItemId: s.run.workItemId, phase: s.phase.id, attempt: s.attempt.attempt, role: 'lead', agentId: s.lead.id, agentName: s.lead.name, block: KNOWLEDGE_REVIEW_BLOCK.fence, problem: parsed.error });
    const review: ReviewResult = 'error' in parsed ? { relevant: [], contradictions: [], outdated: [], dropped: [`The ${KNOWLEDGE_REVIEW_BLOCK.fence} block could not be used: ${parsed.error}`] } : parsed.result;
    o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, knowledgeReview: review }));
  }

  if (s.phase.kind === 'plan') {
    const plan = parsePlan(artifact.content);
    // A frozen plan that cannot be read (an attempt resumed with its artifact) makes no work items: a person decides.
    if ('error' in plan) throw new BlockedError({ code: 'block_unusable', block: PLAN_BLOCK.fence, agent: s.lead.name, problem: plan.error });
    // Board settings: the plan's work items are subtasks an agent creates under this item.
    const limit = o.d.workItems.childLimit(s.item.id, plan.plan.items.map((i) => i.title), 'agent');
    const capacity = o.d.workItems.childCapacity(s.item.id);
    if (limit && (limit.limit === 'maxSubtaskDepth' || capacity === 0)) throw new BlockedError({ code: 'plan_limit', error: limit.message });
    if (limit) {
      o.revise(s.run, s.attempt, s.phase, [{ severity: 'major', location: 'plan', evidence: limit.message, fix: `Return at most ${capacity} work items, each with a title no open subtask of this item already has` }], [limit.message]);
      return true;
    }
  }

  if (changesCode(s.phase.id) && o.reviews(s.attempt.id).length === 0) {
    const diffGate = preReviewDiffFindings(artifact.content);
    if (diffGate.findings.length > 0) {
      o.revise(s.run, s.attempt, s.phase, diffGate.findings, diffGate.reasons);
      return true;
    }
  }
  return false;
}

/** reviewing: independent reviewers on the same frozen artifact. True when the review settled the attempt. */
async function reviewArtifact(o: Orchestrator, s: AttemptWork): Promise<boolean> {
  const artifact = s.artifact!;
  if (s.phase.id === 'dynamic') {
    const required = requiredDynamicReviewers(s.item);
    s.seats = o.dynamicReviewSeats(s.phase, s.item);
    s.reviewers = o.planReviewers(s.attempt.id, s.phase, o.d.agents.get(o.getAttempt(s.attempt.id).leadAgentId!), s.item, !required.length && s.attempt.reviewerAgentIds.length ? s.attempt.reviewerAgentIds.map(id => o.d.agents.get(id)).slice(0, s.seats.count) : null, s.seats);
    if (s.seats.count > 0) o.requireDynamicReviewers(s.lead, s.item, s.reviewers);
  }
  if (s.seats.count > 0) {
    if (s.reviewers.length === 0) {
      if (s.phase.id === 'dynamic') {
        const waiting=o.reviewersWaiting(s.lead,s.item);
        if(waiting)throw new BlockedError({...waiting,agent:s.lead.name});
        throw new BlockedError({code:'dynamic_final_reviewer_missing'});
      }
      o.requestApproval(s.run, s.attempt, s.phase, s.item, artifact, 'No independent reviewer agent is available, so a person must review this phase.', { unreviewed: true });
      return true;
    }
    if (await preReviewFastGate(o, s)) return true;
    await noteDiffSignals(o, s);
    return judgeReviews(o, s, await runReviewers(o, s));
  }
  return false;
}

/** Pre-Review Fast Gate: the next test step's check runs before the LLM reviewers. */
async function preReviewFastGate(o: Orchestrator, s: AttemptWork): Promise<boolean> {
  const artifact = s.artifact!;
  // Pre-Review Fast Gate: when an automated test step immediately follows this code step and
  // sends failures back to it, run the test check before invoking LLM reviewers. If the check
  // fails, skip reviewer dispatch (0 reviewer tokens) and advance straight to the test step,
  // which consumes the cached result and reopens this code step with the compiler/test failure.
  const nextPhaseId = changesCode(s.phase.id) ? s.run.phases[s.run.currentPhaseIndex + 1] : undefined;
  const nextTestStep = nextPhaseId && PHASES[nextPhaseId].kind === 'test' && nextPhaseId !== 'preview'
    && testFailureTarget(s.run, o.stepFor(s.run, nextPhaseId).step.tests?.onFail, s.run.currentPhaseIndex + 1) === s.run.currentPhaseIndex
    ? o.stepFor(s.run, nextPhaseId)
    : null;
  if (nextTestStep && o.reviews(s.attempt.id).length === 0) {
    const fastGate = await o.executeTestCheck(s.run, s.attempt, nextTestStep.step.tests?.scope, s.project, s.worktree, s.signal, true);
    if (s.signal.aborted) throw new AbortedError();
    o.preverifiedTests.set(`${s.run.id}:${nextTestStep.id}`, fastGate);
    // A failure the default branch has too is not this change's: the reviewers still judge the work.
    if (fastGate.sourceChanged || (!fastGate.passed && fastGate.result !== 'inherited')) {
      transaction(o.d.db, () => {
        o.assertRoadmapAttemptScope(s.run, s.attempt.id);
        o.setAttempt(s.attempt.id, { state: 'complete', outcome: 'fast gate deferred to testing' });
        o.advance(s.run.id, ACTOR);
      });
      return true;
    }
    if (fastGate.argv && (fastGate.result === 'passed' || fastGate.result === 'failed')) {
      let epistemicNotes: string | undefined;
      if (fastGate.passed && artifact.kind === 'change' && !artifact.content.includes('NO_CHANGES:')) {
        const mutation = await runDifferentialMutationProbe({
          repoPath: s.project.repoPath,
          liveWorktreePath: s.worktree.path,
          worktreeRoot: o.d.config.worktreeRoot,
          projectId: s.project.id,
          checkedCommit: fastGate.checkedCommit,
          patch: artifact.content,
          testArgv: fastGate.argv,
          scope: fastGate.selected.scope,
          baselineDurationMs: fastGate.durationMs ?? 5_000,
          projectKeys: o.d.projectKeys?.environment(s.project.id) ?? {},
          signal: s.signal,
          runProgram: o.runProgram,
        });
        if (s.signal.aborted) throw new AbortedError();
        if (!mutation.skipped) {
          o.emit(s.run.id, 'tests.mutation_probed', {
            attemptId: s.attempt.id,
            workItemId: s.run.workItemId,
            probed: mutation.probed,
            killed: mutation.killed,
            killRate: mutation.killRate,
            inconclusive: mutation.inconclusive,
          });
        }
        o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, mutationProbe: mutation }));
        epistemicNotes = formatMutationEvidenceBlock(mutation) ?? undefined;
      }
      const preReviewTest: PreReviewTestEvidence = {
        command: commandLine(fastGate.argv),
        result: fastGate.result,
        scope: fastGate.selected.scope,
        fallback: fastGate.selected.fallback,
        origin: fastGate.origin,
        report: fastGate.report,
        commitSha: fastGate.checkedCommit,
        ...(epistemicNotes ? { epistemicNotes } : {}),
      };
      o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, preReviewTest }));
    }
  }
  return false;
}

/** Coupling and sibling-conflict evidence the reviewers read with a change. */
async function noteDiffSignals(o: Orchestrator, s: AttemptWork): Promise<void> {
  const artifact = s.artifact!;
  if (artifact.kind === 'change' && s.phase.id !== 'merge_resolution' && !artifact.content.includes('NO_CHANGES:')) {
    const coupling = await analyzeDiffCoupling(s.project.repoPath, diffFiles(artifact.content) ?? [], {
      db: o.d.db,
      projectId: s.project.id,
      ...(o.d.roadmap ? { roadmap: o.d.roadmap } : {}),
    });
    if (s.signal.aborted) throw new AbortedError();
    const siblingConflicts = o.getAttempt(s.attempt.id).selection.siblingConflicts as SiblingMergeConflict[] | undefined;
    const combinedSignals = [
      formatCouplingEvidenceBlock(coupling),
      formatSiblingConflictBlock(siblingConflicts),
    ].filter(Boolean).join('\n\n');
    if (combinedSignals) {
      o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, epistemicSignals: combinedSignals }));
    }
  }
}

/**
 * The try-out, not a reviewer, sent approved work back and the fix is small and free of risk: one reviewer checks the
 * fix and the other approvals stand. Reviewers a person named approve every version themselves.
 */
function keptAfterTryout(o: Orchestrator, s: AttemptWork, artifact: Artifact, changes: string | null): Map<string, StoredReview> {
  const none = new Map<string, StoredReview>();
  if (!s.attempt.selection.reopenedByTryout || s.attempt.selection.retryAfterBlock || changes === null || requiredDynamicReviewers(s.item).length) return none;
  // The version the reviewers saw last; attempts a check sent back before its reviews lie between.
  const reviewed = o.previousReviewedArtifact(s.run.id, s.phase.id, s.attempt.attempt);
  const before = reviewed && o.attempts(s.run.id).find((a) => a.phase === s.phase.id && a.attempt === reviewed.attempt);
  const files = diffFiles(changes);
  if (!before || !['approved', 'complete'].includes(before.state) || before.leadAgentId !== (o.getAttempt(s.attempt.id).leadAgentId ?? s.lead.id)
    || !files?.length || riskSignal({ files, patch: changes, sensitive: sensitivePatterns(s.project.settings.sensitivePaths) })) return none;
  return approvalsKeptAfterCheck({ reviewerIds: s.reviewers.map((r) => r.id), previousReviews: o.reviews(before.id), previousArtifactHash: reviewed.contentHash, changes, strictness: s.item.runPolicy.strictness });
}

/** Runs the reviewers (carrying forward earlier reviews, reseating failed seats) and commits what writing reviewers changed. */
async function runReviewers(o: Orchestrator, s: AttemptWork) {
  const artifact = s.artifact!;
  o.setAttempt(s.attempt.id, { state: 'reviewing' });
  const revision = s.attempt.findings.length ? await revisionContext(o, s.run, s.attempt, s.phase, artifact, s.worktree) : undefined;
  if (s.signal.aborted) throw new AbortedError();
  const earlierAttempt = o.attempts(s.run.id).find((c) => c.phase === s.phase.id && c.attempt === s.attempt.attempt - 1);
  const earlierArtifact = earlierAttempt?.artifactId ? o.artifact(earlierAttempt.artifactId) : null;
  const revisionFiles = revision?.changes !== null && revision?.changes !== undefined && artifact.kind === 'change' ? diffFiles(revision.changes) : null;
  const currentLeadId = o.getAttempt(s.attempt.id).leadAgentId ?? s.lead.id;
  const carryForward = s.phase.kind === 'change'
    && s.phase.id !== 'merge_resolution'
    && s.phase.id !== 'dynamic'
    && artifact.kind === 'change'
    && revision?.changes !== null && revision?.changes !== undefined
    && revisionFiles !== null && revisionFiles.length > 0
    && !s.attempt.selection.retryAfterBlock
    && !s.attempt.selection.reopenedByTests
    && !s.attempt.selection.reopenedByTryout
    && !s.attempt.selection.reopenedByEvidence
    && !s.attempt.selection.reviewerEditRound
    && earlierAttempt?.state === 'revision_requested'
    && earlierAttempt.leadAgentId === currentLeadId
    && earlierArtifact !== null
    && riskSignal({ files: revisionFiles, patch: revision.changes, sensitive: sensitivePatterns(s.project.settings.sensitivePaths) }) === null
    ? (() => {
        const capabilities = (earlierAttempt.selection.reviewCapabilities as ReviewCapabilityRequest[] | undefined) ?? [];
        const previousReviews = o.reviews(earlierAttempt.id).map((r) => {
          const cap = capabilities.find((c) => c.reviewerAgentId === r.reviewerAgentId && c.artifactHash === r.artifactHash);
          return cap?.requestedSkillIds.length ? { ...r, requestedSkillIds: cap.requestedSkillIds } : r;
        });
        return eligibleCarryForwardReviews({
          reviewerIds: s.reviewers.map((r) => r.id),
          previousReviews,
          previousArtifactHash: earlierArtifact.contentHash,
          changedFiles: revisionFiles,
          strictness: s.item.runPolicy.strictness,
        });
      })()
    : revision && artifact.kind === 'change' ? keptAfterTryout(o, s, artifact, revision.changes)
    : new Map<string, StoredReview>();
  const activeReviewers = carryForward.size ? s.reviewers.filter((r) => !carryForward.has(r.id)) : s.reviewers;
  const carriedReviewers = carryForward.size ? s.reviewers.filter((r) => carryForward.has(r.id)) : [];
  const changedBeforeReview = await changedBeforeReviewOf(o, s.attempt.id, s.worktree);
  // A token limit stops the round once the seats already at work have given their reviews: going on then asks only the rest.
  const judge = async (seats: typeof s.reviewers): Promise<StoredReview[]> => {
    const given = await Promise.all(seats.map((reviewer) => review(o, s.run, s.attempt, s.phase, s.item, reviewer, artifact!, s.worktree, s.signal, revision)
      .catch((error: unknown) => { if (error instanceof BlockedError && error.detail?.code === 'token_budget_used') return error; throw error; })));
    const limit = given.find((result) => result instanceof BlockedError);
    if (limit) throw limit;
    return given as StoredReview[];
  };
  const activeReviews = await judge(activeReviewers);
  if (s.signal.aborted) throw new AbortedError();
  const useCarryForward = carriedReviewers.length > 0 && activeReviews.some((r) => r.verdict !== 'invalid');
  const remainingReviews = carriedReviewers.length === 0
    ? []
    : useCarryForward
      ? carriedReviewers.map((reviewer) => carryForwardReview(o, s.run, s.attempt, s.phase, reviewer, artifact!, carryForward.get(reviewer.id)!))
      : await judge(carriedReviewers);
  if (s.signal.aborted) throw new AbortedError();
  const reviewByAgent = new Map([...activeReviews, ...remainingReviews].map((r) => [r.reviewerAgentId, r]));
  let reviews = s.reviewers.map((r) => reviewByAgent.get(r.id)!);
  // Every seat's answer stayed no review after its retry: before a person or a block, the seats go once to teammates
  // who did not fail, chosen as seats always are, as a person asks someone else. A person's own pick of reviewers
  // (manual allocation) is theirs and is not replaced.
  const allFormatFailed = (list: typeof reviews) => list.length > 0 && list.every((r) => r.verdict === 'invalid'
    && ((o.getAttempt(s.attempt.id).selection.formatFailedSeats as string[] | undefined) ?? []).includes(r.reviewerAgentId));
  if (allFormatFailed(reviews) && s.item.allocationMode !== 'manual' && !o.getAttempt(s.attempt.id).selection.reseatedAfterFormat) {
    o.mergeSelection(s.attempt.id, (selection) => ({ ...selection, reseatedAfterFormat: true }));
    const failed = new Set(reviews.map((r) => r.reviewerAgentId));
    const fresh = o.selectReviewers(s.phase, s.lead, s.item, { count: reviews.length, fill: false, modes: reviews.map(() => 'verify' as const) }, undefined, failed).agents;
    if (fresh.length) {
      o.emit(s.run.id, 'review.reseated', { attemptId: s.attempt.id, workItemId: s.run.workItemId, phase: s.phase.id, from: [...failed], to: fresh.map((r) => r.id) });
      const freshReviews = await judge(fresh);
      if (s.signal.aborted) throw new AbortedError();
      if (freshReviews.some((r) => r.verdict !== 'invalid')) { reviews = freshReviews; s.reviewers = fresh; }
    }
  }
  const executedReviewers = useCarryForward ? activeReviewers : s.reviewers;
  // What the writing reviewers changed is committed on its own; the lead checks it before anything is approved.
  const writers = executedReviewers.filter((reviewer) => reviewerWrites(o, s.phase, s.attempt.id, reviewer.id));
  // Only what changed while they worked is theirs: with nothing but what lay there before them, there is nothing to commit or to check.
  const theirs = writers.length ? (await o.d.worktrees.status(s.worktree.id)).changes.filter((change) => !changedBeforeReview.includes(change.path)) : [];
  const reviewEdit = theirs.length ? await o.d.worktrees.checkpoint(s.worktree.id, { actor: writers.map((r) => r.name).join(', '), message: `Review changes (${s.phase.title}, attempt ${s.attempt.attempt}) by ${writers.map((r) => r.name).join(', ')}` }) : null;
  if (writers.length) await stopLeftoverProcesses(s.worktree.path, { since: new Date(s.worktree.createdAt) }).catch(() => undefined);
  return { reviews, revision, earlierAttempt, writers, reviewEdit };
}

/** The verdict of the reviews: sent back, blocked, or on to approval (s.reviewSummary). */
function judgeReviews(o: Orchestrator, s: AttemptWork, round: Awaited<ReturnType<typeof runReviewers>>): boolean {
  const artifact = s.artifact!;
  const { reviews, revision, earlierAttempt, writers, reviewEdit } = round;
  // A seat whose answer was not a review in this round and in the previous one sits out the verdict: the lead
  // cannot change that seat's answer, so the seats that answered judge the round; the event says which sat out.
  // With no seat left that answered, the round blocks as before.
  const failedBefore = new Set(earlierAttempt ? o.reviews(earlierAttempt.id).filter((r) => r.verdict === 'invalid').map((r) => r.reviewerAgentId) : []);
  // A seat whose answer stayed no review after its retry (review) sits out at once: a format problem alone never starts a revision round.
  const formatFailed = new Set((o.getAttempt(s.attempt.id).selection.formatFailedSeats as string[] | undefined) ?? []);
  const required = new Set(requiredDynamicReviewers(s.item));
  const benched = reviews.filter((r) => !required.has(r.reviewerAgentId) && r.verdict === 'invalid' && (failedBefore.has(r.reviewerAgentId) || formatFailed.has(r.reviewerAgentId)));
  const missingRequired = reviews.filter(r => required.has(r.reviewerAgentId) && r.verdict === 'invalid');
  const skipped = o.getAttempt(s.attempt.id).selection;
  if (missingRequired.some(r => ((skipped.budgetSkippedSeats as string[] | undefined) ?? []).includes(r.reviewerAgentId))) throw new BlockedError({ code: 'budget_used', max: skipped.budgetSkippedMax as number });
  if (missingRequired.length) throw new BlockedError({code:'dynamic_reviews_missing',names:missingRequired.map(r => o.agentName(r.reviewerAgentId))});
  const counted = benched.length && benched.length < reviews.length ? reviews.filter((r) => !benched.includes(r)) : reviews;
  if (counted !== reviews) o.emit(s.run.id, 'review.seat_benched', { attemptId: s.attempt.id, workItemId: s.run.workItemId, phase: s.phase.id, reviewers: benched.map((r) => r.reviewerAgentId) });
  // No seat gave a review even after its retry: nobody judged the work, so a person reviews it, as when no reviewer is available.
  if (reviews.length && reviews.every((r) => r.verdict === 'invalid' && formatFailed.has(r.reviewerAgentId))) {
    if (s.phase.id === 'dynamic') throw new BlockedError({code:'dynamic_final_reviewer_missing'});
    o.requestApproval(s.run, s.attempt, s.phase, s.item, artifact, 'No reviewer answered with a review in the required format, so a person must review this phase.', { unreviewed: true });
    return true;
  }
  // A question the record says is decided is a note, not a block: nobody asks it again. A
  // revision round blocks only on the change under review (a document's changed files are not
  // known). An attempt resumed after a block is not one: its findings are the note it was
  // given, so the reviewers judge the whole artifact and a rejection they repeat still blocks.
  const ruled = o.attempts(s.run.id).filter((a) => a.phase === s.phase.id).flatMap((a) => (a.selection.rulings as Finding[] | undefined) ?? []);
  const scope: ReviewScope = {
    ...decidedScope(o, s.item),
    ...(ruled.length ? { ruled } : {}),
    ...(revision && !s.attempt.selection.retryAfterBlock ? { previous: s.attempt.findings, changedFiles: revision.changes === null || artifact.kind !== 'change' ? null : diffFiles(revision.changes) } : {}),
    ...(s.phase.id === 'dynamic' ? { unseatedTeammates: o.unseatedTeammates(s.item, s.attempt.id, s.reviewers) } : {}),
    ...(s.item.description.includes(BASE_REPAIR_MARKER) ? { ownsBase: true } : {}),
  };
  const outcome = aggregate(counted, counted.length, (id) => o.agentName(id), s.item.runPolicy.strictness, scope);
  s.reviewSummary = reviews.map((r) => `${o.agentName(r.reviewerAgentId)}: ${r.verdict}`).join(', ');
  if (outcome.inherited.length) ensureBaseRepairOf(o, s.project.id, outcome.inherited);
  // What the plan did not consider goes to the hub as proposals (chat.ts), whatever the verdict.
  if (outcome.insights.length) {
    o.emit(s.run.id, 'review.insights', {
      attemptId: s.attempt.id, workItemId: s.run.workItemId, phase: s.phase.id,
      insights: outcome.insights.map((f) => ({ location: f.location, evidence: f.evidence, fix: f.fix })),
    });
  }
  if (s.phase.id === 'dynamic') {
    o.mergeSelection(s.attempt.id, selection => ({...selection,dynamicFinalReview:{status:outcome.blocking ? 'changes_requested' : 'approved',reviewerAgentId:reviews[0]?.reviewerAgentId ?? null}}));
    // The run's allowance ends a final review that keeps sending the work back; only a person's own round setting stops it sooner.
    const rounds = o.d.workItems.get(s.run.workItemId).runPolicy.reviewRounds;
    const base = Number(s.attempt.selection.revisionBase ?? 0);
    const rejected = o.attempts(s.run.id).filter(a => a.phase === 'dynamic' && a.attempt > base && (a.selection.dynamicFinalReview as {status?:string}|undefined)?.status === 'changes_requested').length;
    if (outcome.blocking && rounds !== undefined && rejected > rounds) {
      o.mergeSelection(s.attempt.id, selection => ({...selection,pendingFindings:[...outcome.findings,...outcome.smaller]}));
      o.setAttempt(s.attempt.id, { state: 'failed', outcome: outcome.reasons.join('\n') });
      o.block(s.run.id,{code:'review_rounds',phase:'dynamic',rounds,alternative:false,findings:outcome.reasons});
      return true;
    }
  }
  if (reviewEdit) {
    const said = reviews.filter((r) => writers.some((w) => w.id === r.reviewerAgentId) && r.summary).map((r) => `${o.agentName(r.reviewerAgentId)}: ${r.summary}`).join(' ');
    const note: Finding = { severity: 'major', kind: 'fix', location: `commit ${reviewEdit.sha.slice(0, 12)}`,
      evidence: `The reviewers changed the work in commit ${reviewEdit.sha.slice(0, 12)} (${reviewEdit.files} file(s)). ${said}`.slice(0, 2000),
      fix: 'Check the reviewers\' change against the criteria: keep it, adjust it or revert it, and finish the work.' };
    o.revise(s.run, s.attempt, s.phase, [note, ...(outcome.blocking ? [...outcome.findings, ...outcome.smaller] : [])], [`reviewers changed the work (${reviewEdit.sha.slice(0, 12)})`, ...(outcome.blocking ? outcome.reasons : [])], {
      byReviewers: true, openFindings: outcome.blocking ? outcome.findings.length : 0, reviewerEdits: !outcome.blocking,
      ...(outcome.blocking ? { decisions: outcome.decisions, repeated: repeatedFindings(s.attempt.findings, outcome.findings, s.item.runPolicy.strictness) } : {}),
    });
    return true;
  }
  if (outcome.blocking) {
    o.revise(s.run, s.attempt, s.phase, [...outcome.findings, ...outcome.smaller], outcome.reasons, {
      byReviewers: true, openFindings: outcome.findings.length, decisions: outcome.decisions, reviewFingerprint: reviewRevisionFingerprint(artifact.content, counted, counted.length, s.item.runPolicy.strictness, scope),
      repeated: repeatedFindings(s.attempt.findings, outcome.findings, s.item.runPolicy.strictness),
    });
    return true;
  }
  return false;
}

/** A person decides on a code change after seeing it run; then the approval point. */
async function approveAttempt(o: Orchestrator, s: AttemptWork): Promise<void> {
  const artifact = s.artifact!;
  // A person decides on this code change: they see it running first (preview.ts).
  let screenshots = '';
  if (changesCode(s.phase.id) && previewable(o, s.project) && o.needsPerson(s.run, s.phase, s.item, s.project)) {
    // Pictures for the person's decision: never a send-back, whatever the try-out finds.
    const { taken, verdict } = takeLook(o, s.run.id, artifact.commitSha) ?? await capturePreview(o, s.project, s.worktree, s.item, parseScreens(s.leadAnswer), s.signal);
    if (!taken.summary.skipped) transaction(o.d.db, () => recordPreview(o, s.run, s.attempt.id, s.item, taken, 'decision', verdict));
    if (taken.stored.length) screenshots = ` Screenshots of the change: ${previewOutcome(taken.summary)} (the task's Screenshots tab).`;
  }
  if (s.signal.aborted || o.getRun(s.run.id).state !== 'active') throw new AbortedError();
  o.approve(s.run, s.attempt, s.phase, s.item, s.project, artifact, s.leadAnswer, s.reviewSummary, screenshots);
}

/** An attempt that threw: a stop re-queues or leaves it, any other error fails it and blocks the run. */
function settleFailedAttempt(o: Orchestrator, s: AttemptWork, error: unknown): void {
  // Shutdown leaves the attempt for recover(), which reconciles its persisted execution results.
  if (o.stopped) return;
  if (!o.isCurrentAttempt(s.attempt.id)) return;
  if (error instanceof AbortedError || s.signal.aborted) {
    // Paused runs re-queue the attempt; an attempt invalidated by a change request keeps its state.
    const current = o.getRun(s.run.id);
    const fresh = o.getAttempt(s.attempt.id);
    if ((current.state === 'paused' || current.state === 'active') && ['preparing', 'executing', 'reviewing'].includes(fresh.state)) {
      o.setAttempt(s.attempt.id, { state: 'queued' });
    }
    return;
  }
  const why = error instanceof BlockedError ? error.detail ?? error.message
    : error instanceof DomainError ? error.message
      : { code: 'internal' as const, error: (error as Error).message };
  transaction(o.d.db, () => {
    o.setAttempt(s.attempt.id, { state: 'failed', outcome: typeof why === 'string' ? why : blockReason(why) });
    o.block(s.run.id, why);
  });
}
