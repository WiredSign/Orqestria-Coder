/**
 * Getting stuck work going again (ChatService): the unblock ladder, recovery staffing and consults, the person's choices on a stuck task, parking, undo and the notes it leaves. The class keeps a one-line delegate for each method others call.
 */
import { type Locale, m } from '@orqestria/i18n';
import { ownerCard } from './ownerQuestion.ts';
import { groupAlive, type ProviderId, redact } from '@orqestria/providers';
import { createHash, randomUUID } from 'node:crypto';
import { type Agent, agentRoleKinds } from '../agents.ts';
import { type BlockDetail, blockReason, canStandIn, defaultRecoveryChoices, stuckNeed } from '../blockReasons.ts';
import { boardOptions } from '../boardSettings.ts';
import { ACTIVITY_COLUMNS, type ChatService, NO_DECISION_PROBLEM, NO_DECISION_TAIL, OWNER_REASON_TEXT, type ReplyJob, STILL, stuckReason, type TaskStepKind } from '../chat.ts';
import type { ConsultAsk } from '../chatRound.ts';
import { type ChatTask, type HeldRound, type HostReason, hostReasonText, leadQuestionPrompt, type LeadRefusal, MAX_LEAD_REFUSALS, noteContent, type ParkedPart, personLanguageLine, PROVIDER_LABEL, resumesByItself, RUNTIME_ACTOR, SPEC_RETRIES, type TaskMachineReason, taskMachineReasonText, type TaskNote, type UnblockChoice, type UnblockDecision, unblockDecisionPrompt, unblockDiagnosisPrompt, unblockViewPrompt } from '../chatTasks.ts';
import { afterCommit, now, savepoint, transaction } from '../db.ts';
import { type Engine, engineChain } from '../engines.ts';
import { DomainError } from '../errors.ts';
import type { StoredEvent } from '../events.ts';
import type { HarnessSource } from '../learning/harnessUsage.ts';
import { currentLocale, withLocale } from '../locale.ts';
import { compareRepairLeadCandidates, preferredRepairProviders } from '../modelSelection.ts';
import { type ExpertConsultBinding, type Orchestrator, type Run, STALL_ROUNDS } from '../orchestrator.ts';
import { projectLeadContext } from '../projectLeadContext.ts';
import { allowanceUsedUp, restartLeadExecutions, taskBudget } from '../projectLeadResources.ts';
import { roadmapTaskFingerprint } from '../roadmap/agentMcp.ts';
import { type RecoveryBinding, recoveryInstruction, recoveryRestrictions, recoveryScopeBasis, recoveryState, type RecoveryState } from '../runRecovery.ts';
import { allowanceFor, type AllowanceId, ownerReserved, taskAllowances } from '../workflow/allowances.ts';
import { browserTestNextStep, projectBrowserTestRoute } from '../workflow/browserTestRoute.ts';
import { reviseCriteria } from '../workflow/criteriaRevision.ts';
import { dynamicBusiness } from '../workflow/dynamicTasks.ts';
import type { ExpertConsultRecord } from '../workflow/expertMcp.ts';
import { MAX_LEAD_QUESTIONS } from '../workflow/leadQuestion.ts';
import { checkRulings, openFindingsPrompt } from '../workflow/leadRulings.ts';
import { leadLevel, mayStaffFromCatalog, ownerReason, type OwnerReason, ownerWords, personNeeded } from '../workflow/levels.ts';
import { data } from '../workflow/prompts.ts';
import { blockOutcome, causeKey, classOf, clockStart, type LadderClass, ladderHint, type LadderState, ladderStepped, ladderVerdict, NO_EFFECT_LIMIT, reportedFindings, stalledRecovery, unchangedSteps } from '../workflow/recoveryLadder.ts';
import { isLevel2, level2Gate, level2Text } from '../workflow/recoveryLevel2.ts';
import { PHASES, roleScore } from '../workflow/templates.ts';
import type { WorkItem } from '../workItems.ts';
import { CORTEX_ORDER } from './proposalParsers.ts';
import { resumeFoundationTasks } from './proposals.ts';

export async function startUnblock(o: ChatService, taskId: string, workItemId: string, reason: string, detail: BlockDetail | null, actor: string, diagnosed = false): Promise<void> {
  await o.d.orchestrator.waitForRecovery();
  if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
  let task = o.tasks.get(taskId);
  if (task.status !== 'running' && !asksAboutAnother(task, workItemId)) return;
  // The existing project lead assesses the block; execution authority is checked separately.
  const run = o.d.orchestrator.latestRun(workItemId);
  if (run?.state !== 'blocked') return;
  if (o.d.orchestrator.waitingForReviewerRoute(workItemId)) return;
  reason = run.blockedReason ?? reason;
  detail = run.blockedDetail;
  const owner = o.projectLead(task.projectId);
  if (owner?.configured && !owner.available && !o.dynamicCortexAllowed(task.projectId, owner) && !task.settings.projectLead?.manual) {
    return unblockNeedsPerson(o, taskId, { choices: [], serious: true, why: m.srv_chat_project_lead_disabled() }, actor, { workItemId });
  }
  const currentQuestion = o.d.orchestrator.attempts(run.id).filter(attempt => attempt.phase === run.phases[run.currentPhaseIndex]).at(-1)?.selection.leadQuestion as { question?: string; class?: string } | undefined;
  let ownerLabelDecidedByTeam = false;
  if (detail?.code === 'lead_question' && detail.class === 'owner' && currentQuestion?.question === detail.question && currentQuestion.class === 'owner') {
    // A bare "owner" label is not the rule: the business field the lead names (or the question's own words) decides at
    // the task's level what reaches the person (levels.ts). Otherwise the teammate the lead named gives the view and the
    // lead decides with it; with nobody named the lead's own diagnosis decides, and at Auto and Autonomous it may staff the
    // missing specialist from the catalog (owner, 2026-11-05).
    if (ownerReason(leadLevel(o.d.db, task.id), detail.question, { field: detail.ownerField }, taskAllowances(o.d.db, task.id)) !== null) {
      return unblockNeedsPerson(o, taskId, { ...ownerCard(detail, personLocale(o, task)), serious: true, ...(detail.ownerField ? { ownerField: detail.ownerField } : {}) }, actor, { workItemId, stopReason: 'owner_decision' });
    }
    const named = typeof detail.agent === 'string' ? o.agentNamed(detail.agent, task.projectId) : null;
    if (named && named.id !== run.leadAgentId && o.d.orchestrator.mayContinueAutomatically(workItemId, 'recover')) {
      // The recovery's own views stage: no expert binding needed.
      task = giveWay(o, task, actor);
      o.tasks.update(taskId, { status: 'unblocking', question: null, unblock: { ...task.unblock, current: { workItemId, stage: 'views', ask: [{ agent: named.name, question: detail.question }], next: 0, reason } } }, actor);
      return advanceUnblock(o, taskId, actor);
    }
    ownerLabelDecidedByTeam = true;
  }
  if (!o.d.orchestrator.mayContinueAutomatically(workItemId, 'recover')) return;
  const item = o.d.workItems.get(workItemId);
  // With the allowance used up no teammate can work on any block: the person decides the cost first (their Restart renews it).
  if (budgetReason(o, item, run) !== null) return unblockNeedsPerson(o, taskId, null, actor, { workItemId });
  // A Board token limit is the person's cost decision too: no agent diagnoses it or works around it.
  if (detail?.code === 'token_budget_used') {
    const machineReason = { kind: 'token_budget_used' as const, scope: detail.scope, used: detail.used, max: detail.max };
    return unblockNeedsPerson(o, taskId, { choices: [], serious: true, why: taskMachineReasonText(machineReason) }, actor, { workItemId, machineReason });
  }
  // Fixed assignments need a human. Reassignable work at Auto or Autonomous can acquire missing
  // expertise through the same bounded catalog path as initial planning.
  if (allocationBlock(o, detail) && (!mayReassignRecovery(o, task, item) || (!recoveryExecutors(o, item).length && !canStaffRecovery(o, task, item)))) {
    return unblockNeedsPerson(o, taskId, null, actor, { workItemId });
  }
  // From here on the team handles the block: a question about another part that waits for the person leaves the card for it.
  task = giveWay(o, task, actor);
  // Technical Dynamic consultations retain their isolated expert binding, even when the expert is also the project owner.
  // A question with nobody to take it goes on to the diagnosis below, as the block of any other kind does.
  if (detail?.code === 'lead_question' && !ownerLabelDecidedByTeam && (!owner?.configured || item.dynamicContract) && await startLeadQuestion(o, task, item, run, detail, reason, actor)) return;
  if (o.d.orchestrator.startFailedAgain(run.id)) {
    return unblockNeedsPerson(o, taskId, { choices: [], serious: false, why: m.srv_chat_start_failed_again({ reason }) }, actor, { workItemId, park: true, stopReason: 'recovery_exhausted', explained: true });
  }
  // Tests that stop on the same lines again at Autonomous and above: the same fixing would not change them, so the work
  // goes on with them as an open point. Below that the person decides, with the team's ways (the diagnosis below).
  if (o.d.orchestrator.testsFailedAgain(run.id) && leaveOpen(o, task, item, run, null, m.srv_chat_tests_failed_again({ reason }), actor)) return;
  // A finding of the machine the reviewers reported again: no way the team picks changes the machine, so at Autonomous
  // and above it stays open for the person at once (a wait the machine already meets would only go round it again).
  if ((detail?.code === 'review_repeated' || detail?.code === 'review_stagnation') && detail.outside && leaveOpen(o, task, item, run, null, m.srv_chat_review_outside_work({ reason }), actor)) return;
  // Classification determines what may resume, not whether the owner may diagnose it.
  // Internal errors and unavailable workers also need the project lead's assessment first.
  o.tasks.update(taskId, { status: 'unblocking', unblock: { ...task.unblock, current: { workItemId, stage: diagnosed ? 'decision' : 'diagnosis', ask: [], next: 0, reason } } }, actor);
  return advanceUnblock(o, taskId, actor);
}

/**
 * The task waits for the person on another part's question that can leave the card and come back to it as it is: one
 * about that part's own stopped run. A cost, a setup step or a held round is about the whole task and stays.
 */
function asksAboutAnother(task: ChatTask, workItemId: string): boolean {
  const question = task.question;
  return task.status === 'awaiting_unblock' && question?.kind === 'unblock' && Boolean(question.recovery) && Boolean(question.workItemId)
    && question.workItemId !== workItemId && !question.machineReason && !question.waitingForAgentId && !question.held && !question.businessCheck && !question.resumePlanning;
}

/**
 * A block the team can handle does not wait behind a question only the person can answer: that question leaves the card
 * for the round and returns to it unchanged, without a second call (alreadySetAside). Seen live 2026-12-18: one part
 * asked a business question, another stopped on its tests 22 minutes later and nobody looked at it.
 */
function giveWay(o: ChatService, task: ChatTask, actor: string): ChatTask {
  const question = task.question;
  if (task.status !== 'awaiting_unblock' || question?.kind !== 'unblock') return task;
  o.d.events.append({ projectId: task.projectId, type: 'chat.question_queued', payload: { taskId: task.id, workItemId: question.workItemId }, actor });
  return o.tasks.update(task.id, { status: 'running', question: null, unblock: { ...task.unblock, queued: [...(task.unblock.queued ?? []), question] } }, actor);
}

/**
 * A stuck part the task already holds for this case is no new block: one set aside with a report (parkStuck), or one
 * whose question left the card for another part's round (giveWay). That question goes back on the card once the task
 * runs again. A new case (the run stopped again after a retry) is forgotten here and handled as any block.
 */
export function alreadySetAside(o: ChatService, taskId: string, item: WorkItem, run: Run, actor: string): boolean {
  let task = o.tasks.get(taskId);
  const parked = task.unblock.parked?.find((part) => part.workItemId === item.id);
  if (parked && parked.caseKey === (o.d.orchestrator.recoveryReference(item.id)?.caseKey ?? run.id)) return true;
  if (parked) task = o.tasks.update(taskId, { unblock: { ...task.unblock, parked: task.unblock.parked!.filter((part) => part !== parked) } }, actor);
  const queued = task.unblock.queued?.find((question) => question.workItemId === item.id);
  if (!queued) return false;
  const current = o.d.orchestrator.recoveryReferenceCurrent(queued.recovery!);
  if (current && task.status !== 'running') return true;
  o.tasks.update(taskId, { ...(current ? { status: 'awaiting_unblock' as const, question: queued } : {}), unblock: { ...task.unblock, queued: task.unblock.queued!.filter((question) => question !== queued) } }, actor);
  return current;
}

/**
 * The lead asked a teammate (lead_question): no diagnosis, the named teammate answers and the run
 * goes on with the answer. The person gets the question instead when it is an owner's; past MAX_LEAD_QUESTIONS
 * questions in the run, false is returned and the speaker's diagnosis decides. A question nobody can take (no active teammate
 * of the project has that name, or the lead named itself) is no reason to ask the person: at Auto and
 * Autonomous a teammate of that name the system left out of the project is staffed (staffNamed), and
 * otherwise false is returned and the speaker's diagnosis takes it, which answers it, asks a teammate
 * whose role covers it, or adds the specialist from the library where the level allows (levels.ts).
 */
async function startLeadQuestion(o: ChatService, task: ChatTask, item: WorkItem, run: Run, detail: Extract<BlockDetail, { code: 'lead_question' }>, reason: string, actor: string): Promise<boolean> {
  // The attempts that asked, this one included (orchestrator.ts keeps the question on the attempt).
  const asking = o.d.orchestrator.attempts(run.id).filter((attempt) => Boolean(attempt.selection.leadQuestion));
  const toPerson = async (): Promise<true> => {
    await unblockNeedsPerson(o, task.id, { ...ownerCard(detail, personLocale(o, task)), serious: true, ...(detail.ownerField ? { ownerField: detail.ownerField } : {}) }, actor, { workItemId: item.id, stopReason: 'owner_decision' });
    return true;
  };
  // Only this question's own class sends it to the person: an earlier owner question does not make a later technical one
  // the person's, and past the limit the speaker decides it from the answers so far (thin host, step 2).
  if (item.dynamicContract && (('class' in detail && detail.class === 'owner') || asking.at(-1)?.selection.dynamicOwnerQuestion)) return toPerson();
  if (!item.dynamicContract && asking.length > MAX_LEAD_QUESTIONS) return false;
  const leadId = asking.at(-1)?.leadAgentId ?? null;
  const agent = o.agentNamed(detail.agent, task.projectId) ?? (mayStaffFromCatalog(task.autonomy) ? staffNamed(o, detail.agent, task.projectId, actor) : null);
  if (!agent || agent.id === leadId) return false;
  const lead = leadId ? agentName(o, leadId) : 'Cortex';
  o.tasks.update(task.id, { status: 'unblocking', unblock: { ...task.unblock, current: { workItemId: item.id, stage: 'lead_question', ask: [{ agent: agent.name, question: detail.question }], next: 0, reason, lead } } }, actor);
  await advanceUnblock(o, task.id, actor);
  return true;
}

/** The run waits on its lead's question to a name no other active teammate of the project has. */
export function questionWithoutTeammate(o: ChatService, task: ChatTask, run: Run | null): boolean {
  const detail = run?.state === 'blocked' ? run.blockedDetail : null;
  if (detail?.code !== 'lead_question' || typeof detail.agent !== 'string') return false;
  const named = o.agentNamed(detail.agent, task.projectId);
  return !named || named.id === run!.leadAgentId;
}

/** An active agent of the team by name that the system left off in this project, turned on there; null otherwise. */
export function staffNamed(o: ChatService, name: string, projectId: string, actor: string): Agent | null {
  const agent = o.agentNamed(name);
  if (!agent) return null;
  return o.d.agents.staffInProject(projectId, [agent.id], actor).activated.includes(agent.id) ? agent : null;
}

/** The agent's name; its id when it no longer exists. */
export function agentName(o: ChatService, id: string): string {
  try {
    return o.d.agents.get(id).name;
  } catch {
    return id;
  }
}

/**
 * The round's next step: the speaker's diagnosis, the next teammate's view, or the decision. It
 * waits while the conversation is busy (a reply to the person): that reply's end runs it again.
 */
export async function advanceUnblock(o: ChatService, taskId: string, actor: string): Promise<void> {
  if (o.unblockStarting.has(taskId)) return;
  o.unblockStarting.add(taskId);
  try {
    for (;;) {
      const task = o.bindProjectLead(o.tasks.get(taskId));
      if (!o.mayDecide(task)) return;
      const current = task.unblock.current;
      if (task.status !== 'unblocking' || !current || o.busy(task.conversationId)) return;
      if (o.holdVerificationReplay(taskId, current.workItemId, actor)) return;
      if (o.applySavedRecovery(taskId)) continue;
      const speaker = task.speakerAgentId ? o.d.agents.get(task.speakerAgentId) : null;
      const item = o.d.workItems.get(current.workItemId);
      const tried = triedUnblockChoices(o, task.id, item.id);
      const blocked = o.d.orchestrator.latestRun(item.id)?.blockedDetail;
      const browserRouteHint = blocked && (blocked.code === 'goal_blocked' || blocked.code === 'tests_rounds' || blocked.code === 'check_unavailable')
        ? `\n${browserTestNextStep(projectBrowserTestRoute(boardOptions(o.d.db, item.projectId).desktopApps))}` : '';
      if (current.stage === 'business') return await o.runStep(task, speaker, 'unblock_business', 'DYNAMIC BUSINESS CHECK: assess only the original agreed outcomes.', null, actor);
      if (current.stage === 'lead_question') {
        const ask = current.ask[0]!;
        const agent = o.agentNamed(ask.agent, task.projectId);
        // The teammate left the team since the lead asked: the speaker's diagnosis takes the question (startLeadQuestion).
        if (!agent) {
          o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, stage: 'diagnosis', ask: [], next: 0 } } }, actor);
          continue;
        }
        return await o.runStep(task, agent, 'unblock_view', leadQuestionPrompt(current.lead ?? 'Cortex', item.title, ask.question), current.lead ?? null, actor);
      }
      if (current.stage === 'diagnosis') {
        const team = o.d.agents.listForProject(task.projectId).filter((a) => a.id !== speaker?.id).slice(0, 30).map((a) => `${a.name} (${a.role})`);
        const relevant = { title: item.title, description: item.description.slice(0, 2500), acceptance: item.acceptance.slice(0, 20).map((value) => value.slice(0, 400)) };
        const circling = o.d.orchestrator.circlingFindings(item.id);
        const findingsLine = circling.findings.length ? `\n${openFindingsPrompt(circling.findings, circling.laterStep, circling.step)}` : '';
        return await o.runStep(task, speaker, 'unblock_diagnosis', unblockDiagnosisPrompt(task, relevant, current.reason.slice(0, 2000), team, tried, ladderHintFor(o, item.id), leadLevel(o.d.db, task.id)) + findingsLine + browserRouteHint + '\n' + personLanguageLine(personLocale(o, task)), null, actor);
      }
      if (current.stage === 'views') {
        const ask = current.ask[current.next];
        if (ask) {
          const agent = o.agentNamed(ask.agent, task.projectId);
          if (agent) return await o.runStep(task, agent, 'unblock_view', unblockViewPrompt(speaker?.name ?? 'Cortex', item.title, ask.question), speaker?.name ?? 'Cortex', actor);
          // A teammate that left the team meanwhile is skipped.
          o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, next: current.next + 1 } } }, actor);
          continue;
        }
        o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, stage: 'decision' } } }, actor);
        continue;
      }
      const circling = o.d.orchestrator.circlingFindings(item.id);
      const findingsLine = circling.findings.length ? `\n${openFindingsPrompt(circling.findings, circling.laterStep, circling.step)}` : '';
      return await o.runStep(task, speaker, 'unblock_decision', unblockDecisionPrompt(task, item.title, tried, ladderHintFor(o, item.id), leadLevel(o.d.db, task.id), current.blockProblem, current.refused, current.refusedDetail) + findingsLine + browserRouteHint + '\n' + personLanguageLine(personLocale(o, task)), null, actor, current.blockProblem ? 1 : 0);
    }
  } finally {
    o.unblockStarting.delete(taskId);
  }
}

/**
 * A step of the round is in: the diagnosis asks teammates or decides, a view hands on, the
 * decision decides; the view a lead asked for (lead_question) is the answer, which resumes the run.
 */
export function unblockStepDone(o: ChatService, taskId: string, kind: TaskStepKind, ask: ConsultAsk[], decision: UnblockDecision | null, actor: string, answer = '', binding?: ExpertConsultBinding, decisionEventId?: number, problem?: string): void {
  const task = o.tasks.get(taskId);
  const current = task.unblock.current;
  // A round the person ended meanwhile (resumed the work item on the board) has nothing more to do.
  if (task.status !== 'unblocking' || !current) return;
  if (current.stage === 'lead_question') return leadAnswered(o, taskId, answer, actor, binding);
  if (kind === 'unblock_view') {
    o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, next: current.next + 1 } } }, actor);
    afterCommit(o.d.db, () => o.track(advanceUnblock(o, taskId, actor)));
    return;
  }
  if (kind === 'unblock_diagnosis' && ask.length) {
    o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, stage: 'views', ask: ask.map((a) => ({ agent: a.agent, question: a.question })), next: 0 } } }, actor);
    afterCommit(o.d.db, () => o.track(advanceUnblock(o, taskId, actor)));
    return;
  }
  // A block the speaker wrote that cannot be used is the runtime's to send back, not the person's to read: the decision
  // step asks once more with the exact problem (blockRetry.ts); after that the decision that applies nothing stands.
  if (problem && !current.blockProblem && (kind === 'unblock_diagnosis' || kind === 'unblock_decision')) {
    o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, stage: 'decision', blockProblem: problem } } }, actor);
    afterCommit(o.d.db, () => o.track(advanceUnblock(o, taskId, actor)));
    return;
  }
  // A decision step that ended with no decision block at all (a CLI that lost its answer) is not the person's question yet: it
  // is asked once more as a plain run, the goal loop that may have lost the answer left out (runStep's attempt). What it wrote
  // is kept, masked and bounded, so the cause can be read the next time.
  if (kind === 'unblock_decision' && !decision && !problem) {
    const retried = !current.blockProblem && !current.refused;
    o.d.events.append({ projectId: task.projectId, type: 'recovery.no_decision', actor: RUNTIME_ACTOR,
      payload: { taskId, workItemId: current.workItemId, kind, retried, replyChars: answer.length, reply: redact(answer).slice(-NO_DECISION_TAIL) } });
    if (retried) {
      o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, stage: 'decision', blockProblem: NO_DECISION_PROBLEM } } }, actor);
      afterCommit(o.d.db, () => o.track(advanceUnblock(o, taskId, actor)));
      return;
    }
  }
  // A diagnosis that neither asked anyone nor decided is asked for its decision.
  if (kind === 'unblock_diagnosis' && !decision) {
    o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, stage: 'decision' } } }, actor);
    afterCommit(o.d.db, () => o.track(advanceUnblock(o, taskId, actor)));
    return;
  }
  takeDecision(o, taskId, decision, actor, decisionEventId);
}

/**
 * The speaker's decision goes through its gate (decideUnblock). One a used-up allowance stopped is not lost: it waits
 * behind the person's card for more runs (holdRound).
 */
function takeDecision(o: ChatService, taskId: string, decision: UnblockDecision | null, actor: string, decisionEventId?: number): void {
  const current = o.tasks.get(taskId).unblock.current;
  decideUnblock(o, taskId, decision, actor, decisionEventId);
  // A wait is bound to the allowance it was decided on (restartBudget): it is decided anew.
  if (current && decisionEventId && decision?.choices.length && decision.outcome !== 'wait') holdRound(o, taskId, { current, decisionEventId }, actor);
}

/** The round that just ended on its work item's card for a used-up allowance is kept on that card (HeldRound); any other end keeps nothing. */
export function holdRound(o: ChatService, taskId: string, held: HeldRound, actor: string): void {
  const task = o.tasks.get(taskId);
  if (task.status !== 'awaiting_unblock' || task.question?.kind !== 'unblock' || task.question.machineReason?.kind !== 'budget_used'
    || task.question.workItemId !== held.current.workItemId) return;
  o.tasks.update(taskId, { question: { ...task.question, held } }, actor);
}

/**
 * The person's restart of a card that keeps a round: its decision goes through the gate again as the speaker recorded
 * it, or the step it had no run for starts, now with runs for it. False when the decision no longer stands (its record
 * is gone, the project lead changed since): the block then gets a new round.
 */
function resumeHeld(o: ChatService, task: ChatTask, held: HeldRound, actor: string): boolean {
  const restore = () => o.tasks.update(task.id, { status: 'unblocking', question: null, unblock: { ...o.tasks.get(task.id).unblock, current: held.current } }, actor);
  if (held.decisionEventId === undefined) {
    restore();
    o.track(advanceUnblock(o, task.id, actor));
    return true;
  }
  const recorded = o.d.events.matching(task.projectId, 'recovery.decision_recorded', 'taskId', task.id).find((event) => event.id === held.decisionEventId);
  const payload = recorded?.payload as { step: NonNullable<ReplyJob['step']>; parsedResult: { decision: UnblockDecision | null } } | undefined;
  const decision = payload?.parsedResult.decision;
  if (!payload || !decision || !o.mayDecide(o.bindProjectLead(task))
    || !o.authorityCurrent(task.projectId, payload.step.projectLeadRevision, payload.step.manualProjectLead, payload.step.cortexFallback)) return false;
  transaction(o.d.db, () => {
    restore();
    takeDecision(o, task.id, decision, actor, held.decisionEventId);
  });
  return true;
}

/**
 * A teammate's view did not come in: say so, then ask the next one or decide without it. The
 * answer a lead waits for (lead_question) has nobody to decide without it: the person gets the question.
 */
export function unblockViewSkipped(o: ChatService, taskId: string, agent: string, actor: string): void {
  const task = o.tasks.get(taskId);
  const current = task.unblock.current;
  if (task.status !== 'unblocking' || !current) return;
  if (current.stage === 'lead_question') {
    finishDynamicFallback(o, task, null, m.srv_chat_lead_question_unanswered({ agent, question: current.ask[0]?.question ?? '' }));
    return unblockNeedsPerson(o, taskId, { choices: [], serious: true, why: m.srv_chat_lead_question_unanswered({ agent, question: current.ask[0]?.question ?? '' }) }, actor);
  }
  note(o, task, { kind: 'unblock_view_skipped', agent, speaker: speakerName(o, task) }, actor);
  o.unblockStepDone(taskId, 'unblock_view', [], null, actor);
}

function finishDynamicFallback(o: ChatService, task: ChatTask, answer: string | null, error?: string, binding?: ExpertConsultBinding): void {
  const itemId = task.unblock.current?.workItemId;
  const run = itemId ? o.d.orchestrator.latestRun(itemId) : null;
  if (!itemId || !run || !o.d.expert) return;
  const consult = o.d.orchestrator.attempts(run.id).filter(attempt => !binding || attempt.id === binding.attemptId).flatMap((attempt) => (attempt.selection.dynamicConsults as ExpertConsultRecord[] | undefined) ?? []).findLast((entry) => entry.source === 'fallback' && entry.outcome === 'deferred' && (!binding || entry.id === binding.consultId));
  if (!consult) return;
  o.d.expert.finishFallback({ projectId: task.projectId, workItemId: itemId, consultId: consult.id }, { answer, ...(error ? { error } : {}), durationMs: Math.max(0, Date.now() - Date.parse(consult.startedAt)) });
}

/**
 * The teammate's answer to the lead's question: the run goes on with it as a note to the lead's
 * next attempt, and it is a decided point of the work item (resume records it). The run that
 * cannot go on now (run slots, budget) leaves the answer with the person, with the reason.
 */
function leadAnswered(o: ChatService, taskId: string, answer: string, actor: string, binding?: ExpertConsultBinding): void {
  const task = o.tasks.get(taskId);
  const current = task.unblock.current!;
  const { agent, question } = current.ask[0]!;
  const text = answer.trim();
  finishDynamicFallback(o, task, text || null, text ? undefined : m.srv_chat_lead_question_unanswered({ agent, question }), binding);
  if (!text) return unblockNeedsPerson(o, taskId, { choices: [], serious: true, why: m.srv_chat_lead_question_unanswered({ agent, question }) }, actor);
  const item = o.d.workItems.get(current.workItemId);
  // Resumed on the board meanwhile: the run.resumed event ends the round.
  if (o.d.orchestrator.latestRun(item.id)?.state !== 'blocked') return;
  try {
    transaction(o.d.db, () => {
      o.d.orchestrator.resume(item.id, actor, `Answer from ${agent} to your question "${question}": ${text}`, { decision: { decision: text, why: '', decidedBy: agent } });
      const latest = o.tasks.get(taskId);
      o.tasks.update(taskId, { status: 'running', question: null, unblock: { ...latest.unblock, current: null } }, actor);
      note(o, task, { kind: 'lead_answered', title: item.title, lead: current.lead ?? 'Cortex', agent, question }, actor);
    });
  } catch (error) {
    return unblockNeedsPerson(o, taskId, { choices: [], serious: true, why: (error as Error).message }, actor);
  }
  nextStuck(o, taskId, actor);
}

/**
 * The one gate on the speaker's own flags (goal execution design §2.2): above Auto, a human outcome or a serious flag
 * keeps the step with the person only when personNeeded says so (the field it named, a business word, the person's
 * wish). Otherwise its ways that can be undone (reversible, or a consult) go first and the agents take the first as an
 * assumption. Null: nothing to change, or no such way, so the flag stands and the ladder may set the part aside.
 */
function throughGate(o: ChatService, task: ChatTask, decision: UnblockDecision | null): UnblockDecision | null {
  if (!decision || (decision.outcome !== 'human' && !decision.serious)) return null;
  const level = leadLevel(o.d.db, task.id);
  const text = [decision.why, ...decision.choices.map((choice) => `${choice.label}. ${choice.instruction}`)].join('\n');
  if (personNeeded(level, text, { field: decision.ownerField, bound: o.leadBound(task) }, taskAllowances(o.d.db, task.id))) return null;
  const undoable = (choice: UnblockChoice) => choice.reversible === true || choice.kind === 'consult_existing';
  const ways = decision.choices.filter(undoable);
  if (!ways.length || (decision.outcome !== 'human' && decision.choices[0]!.reversible === true)) return null;
  return { ...decision, outcome: 'recover', choices: [...ways.map((choice) => ({ ...choice, reversible: true })), ...decision.choices.filter((choice) => !undoable(choice))] };
}

/**
 * The speaker's decision. In Autonomous mode its recommended way is taken, in Auto mode too when
 * it is not assumed, unless the speaker found it serious, repeated a way forward that already
 * failed on this work item, or reached the autonomous unblock limit; otherwise the person picks.
 */
/**
 * The language the person reads this task in: the one of the request that gave it, else the page they last opened. A
 * task the engine started (a repair, a recovery) has no request, and its stored reasons still go to that person.
 */
function personLocale(o: ChatService, task: ChatTask): Locale {
  return task.settings.locale ?? o.d.notices.locale?.() ?? currentLocale();
}

/** What the engine writes on the card while it settles a decision (a refusal's reason) is in the person's language. */
function decideUnblock(o: ChatService, taskId: string, decision: UnblockDecision | null, actor: string, decisionEventId?: number): void {
  withLocale(personLocale(o, o.tasks.get(taskId)), () => settleUnblock(o, taskId, decision, actor, decisionEventId));
}

function settleUnblock(o: ChatService, taskId: string, decision: UnblockDecision | null, actor: string, decisionEventId?: number): void {
  const task = o.tasks.get(taskId);
  const current = task.unblock.current;
  if (task.status !== 'unblocking' || !current) return;
  if (o.holdVerificationReplay(taskId, current.workItemId, actor)) return;
  const item = o.d.workItems.get(current.workItemId);
  if (decision?.outcome === 'wait') {
    const recorded = decisionEventId ? o.d.events.matching(task.projectId, 'recovery.decision_recorded', 'taskId', task.id).find(event => event.id === decisionEventId) : undefined;
    const binding = (recorded?.payload.step as ReplyJob['step'])?.recovery;
    if (!binding || !decision.wait || task.autonomy === 'approval') return unblockNeedsPerson(o, taskId, { ...decision, serious: true }, actor);
    try {
      if (!o.d.orchestrator.scheduleRecoveryWait(binding, decision.wait, decisionEventId!)) {
        return sendBackOrAsk(o, taskId, 'wait_met', actor, { ...decision, serious: true, why: m.srv_chat_recovery_wait_invalid() }, {}, current.reason);
      }
      o.tasks.update(taskId, { status: 'running', question: null, unblock: { ...task.unblock, current: null } }, actor);
      const wait = o.d.orchestrator.getRun(binding.runId).recoveryWait!;
      const subject = wait.condition.kind === 'dependency' ? o.d.workItems.get(wait.condition.workItemId).title : wait.condition.kind === 'provider' ? PROVIDER_LABEL[wait.condition.provider] : '';
      note(o, task, { kind: 'recovery_wait', title: item.title, condition: wait.condition.kind, subject, until: wait.deadline, nextCheckAt: wait.nextCheckAt }, actor);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      unblockNeedsPerson(o, taskId, { choices: [], serious: true, why: error.message }, actor);
    }
    return;
  }
  if (!o.d.orchestrator.recoveryScopeCurrent(item.id)) return unblockNeedsPerson(o, taskId, { choices: [], serious: true, why: m.srv_chat_recovery_changed() }, actor, { machineReason: { kind: 'recovery_changed' } });
  // A lead that was sent back and then brought no usable decision: the person gets the card of the refusal, its ways forward kept.
  // A lead that was sent back and then brought no usable decision is asked again while the round allows it.
  if (!decision && current.refusedCard) return sendBackOrAsk(o, taskId, current.refused!, actor, current.refusedCard.decision, { park: current.refusedCard.park }, current.refusedDetail);
  const gated = throughGate(o, task, decision);
  if (gated) decision = gated;
  const priorCount = Math.max(task.unblock.decided.filter(id => id === current.workItemId).length,
    o.d.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', item.id).filter(event => event.payload.decisionOwner !== 'person').length);
  const tried = triedUnblockChoices(o, taskId, item.id);
  const run = o.d.orchestrator.latestRun(item.id);
  // The speaker's basis keeps what the host can resolve: this run's attempts and artifacts, and existing criteria.
  // A reference it cannot resolve (a commit hash, a typo) is the speaker's noise, not a changed mandate.
  const references = run ? new Set(o.d.orchestrator.attempts(run.id).flatMap(attempt => [attempt.id, ...(attempt.artifactId ? [attempt.artifactId] : [])])) : new Set<string>();
  const cited = decision?.choices[0]?.evidenceRefs;
  // A lead often annotates a reference ("attempt:<id> — preview, failed"): a known id inside it is the basis it cites.
  const resolvable = cited ? [...new Set(cited.flatMap(ref => [...references].filter(id => ref.includes(id))))] : undefined;
  if (decision?.choices[0]) {
    const [head, ...rest] = decision.choices;
    decision = { ...decision, choices: [{ ...head!,
      ...(head!.criteria ? { criteria: head!.criteria.filter(index => index < item.acceptance.length) } : {}),
      ...(resolvable ? { evidenceRefs: resolvable } : {}) }, ...rest] };
  }
  const firstChoice = decision?.choices[0];
  const kind = firstChoice?.kind ?? (firstChoice?.lead ? 'reassign_allowed' : 'repair_current');
  // The ladder: this cause's steps so far, and whether this round already changed class by consulting a teammate.
  const cause = run?.state === 'blocked' ? recoveryCause(o, run) : null;
  const reference = cause ? o.d.orchestrator.recoveryReference(item.id) : undefined;
  const consulted = Boolean(cause && reference && o.d.events.matching(task.projectId, 'recovery.action_requested', 'runId', run!.id)
    .some((event) => event.payload.kind === 'unblock_view' && event.payload.caseKey === reference.caseKey));
  const activeLeadId = activeRecoveryLeadId(o, item, run);
  const cls: LadderClass = kind === 'replan' ? 'replan' : consulted ? 'teammate' : classOf(kind, firstChoice?.lead && o.agentNamed(firstChoice.lead, task.projectId)?.id !== activeLeadId ? firstChoice.lead : undefined);
  const ladderSteps = cause ? Object.values(cause.ladder.causes).reduce((sum, steps) => sum + steps.length, 0) : 0;
  const verdict = cause ? ladderVerdict(cause.ladder, cause.key, cls, recoveryActiveMs(o, run!, task, clockStart(cause.ladder, cause.key)), Math.max(0, priorCount - ladderSteps)) : 'person';
  // Ways forward after which the block came back exactly as it was cannot reach the obstacle (recoveryLadder.ts).
  const outcome = cause ? blockOutcomeOf(o, run!) : undefined;
  const noEffect = Boolean(cause && outcome && unchangedSteps(cause.ladder, cause.key, outcome) >= NO_EFFECT_LIMIT);
  // A cited basis of which nothing resolves cannot be checked; method assumptions use the same authority gates below.
  if (decision && cited?.length && !resolvable?.length) return sendBackOrAsk(o, taskId, 'basis_unknown', actor, { ...decision, serious: true, why: m.srv_chat_recovery_basis_unknown() });
  // The lead's rulings on circling findings (leadRulings.ts): one the host cannot apply is the lead's to redo; owner words in a reason are the person's.
  if (decision && firstChoice?.rulings?.length) {
    const circling = o.d.orchestrator.circlingFindings(item.id);
    if (!checkRulings(circling.findings, firstChoice.rulings, { laterStep: circling.laterStep }).ok) return sendBackOrAsk(o, taskId, 'rulings_invalid', actor, { ...decision, serious: true, why: m.srv_chat_recovery_rulings_invalid() });
    if (ownerReserved(firstChoice.rulings.map((ruling) => ruling.reason).join('\n'), taskAllowances(o.d.db, task.id), firstChoice.environment)) return unblockNeedsPerson(o, taskId, { ...decision, serious: true }, actor);
  }
  // Level 2 (recoveryLevel2.ts): the host checks what it can (criteria untouched and covered, no risky or owner-reserved
  // text, a dropped obligation is a sentence naming a teammate); the original review still judges the result. Only an
  // Autonomous task applies it by itself, with a checkpoint the person can undo; Auto and Approval ask first.
  const allowances = taskAllowances(o.d.db, task.id);
  const level = leadLevel(o.d.db, task.id);
  // A step that declares no owner effect while its words read as one: the speaker confirms once what the step does, with
  // the words the host read. Its second "none" stands; only a literal destructive command still stops it (levels.ts).
  if (decision && firstChoice?.ownerEffect === 'none' && level !== 'approval' && current && !current.effectAsked) {
    const words = isLevel2(kind) ? level2Text(firstChoice) : `${firstChoice.label}. ${recoveryInstruction(firstChoice)}`;
    const flags = { serious: decision.serious, reversible: firstChoice.reversible, bound: o.leadBound(task), environment: firstChoice.environment, runOwnedData: firstChoice.runOwnedData };
    const read = ownerReason(level, words, flags, allowances);
    if (read !== null && read !== 'approval' && ownerReason(level, words, { ...flags, declared: 'none' }, allowances) === null) {
      // The person's card, should the rounds run out, says what the host read; the speaker sees the words themselves.
      return sendBackOrAsk(o, taskId, 'effect_unconfirmed', actor, { ...decision, serious: true, why: m.srv_chat_recovery_risky_choice({ kind: OWNER_REASON_TEXT[read]() }) }, {}, ownerWords(words));
    }
  }
  if (decision && firstChoice && kind === 'replan') {
    const plan = firstChoice.plan;
    const root = item.dynamicContract ? o.dynamicTasks.root(item.id) : null;
    if (!root || !plan || plan.expectedRevision !== Number(root.dynamicState.planRevision ?? 0) || firstChoice.reversible !== true
      || plan.steps.some(step => step.criterion >= item.acceptance.length)
      || item.acceptance.some((_, index) => !plan.steps.some(step => step.criterion === index))) {
      return sendBackOrAsk(o, taskId, 'plan_invalid', actor, { ...decision, serious: true, why: m.srv_chat_recovery_scope_unverified() });
    }
  }
  // A review stands in only for a check that could not run here (orchestrator.ts resume, standIn); a failing check is the code's.
  if (decision && firstChoice && kind === 'review_stands_in' && !canStandIn(run?.blockedDetail, firstChoice)) {
    // A person who gets this card reads what stopped the work: the refused step is neither its reason nor a button.
    return sendBackOrAsk(o, taskId, 'stand_in', actor, { ...decision, serious: true, why: '' });
  }
  if (decision && firstChoice && (isLevel2(kind) || kind === 'replan')) {
    const gate = level2Gate(item, kind === 'replan' ? { ...firstChoice, kind: 'change_method', instruction: recoveryInstruction(firstChoice) } : firstChoice, o.d.agents.listForProject(task.projectId), allowances);
    if (!gate.ok) {
      const hostReason = { kind: 'level2_refused' as const, refusal: gate.reason, ...(gate.risk ? { risk: gate.risk } : {}) };
      const refused = { ...decision, serious: true, why: hostReasonText(hostReason) ?? '' };
      // Its own words being risky or the owner's stay the person's; a malformed basis is the lead's to fix.
      if (gate.reason === 'criteria' || gate.reason === 'obligation') return sendBackOrAsk(o, taskId, gate.reason === 'criteria' ? 'level2_criteria' : 'level2_obligation', actor, refused);
      return unblockNeedsPerson(o, taskId, refused, actor, { stopReason: 'owner_decision', hostReason });
    }
    if (level === 'auto' || level === 'approval') return unblockNeedsPerson(o, taskId, { ...decision, serious: true, why: m.srv_chat_recovery_scope_unverified() }, actor, { stopReason: 'owner_decision', hostReason: { kind: 'scope_unverified' } });
  }
  // Another attempt inside the item after those is sent back: the obstacle goes to whoever owns it (a wait), or the person's own step.
  if (decision && noEffect && decision.outcome !== 'human' && level !== 'approval') {
    return sendBackOrAsk(o, taskId, 'no_effect', actor, { ...decision, serious: true, why: m.srv_chat_recovery_no_effect() }, { park: true });
  }
  if (kind === 'consult_existing' && firstChoice) {
    // Only a stop the speaker's flag alone made may be set aside; a reason the host found stays a question.
    const consultRisk = decision ? o.ownerStep(task, firstChoice, decision) : null;
    if (consultRisk !== null || decision?.outcome === 'human' || task.autonomy === 'approval' || (task.autonomy === 'auto' && decision?.assumed)) {
      return unblockNeedsPerson(o, taskId, decision, actor, { park: consultRisk === null || consultRisk === 'irreversible_risk' });
    }
    if (verdict === 'change_class') return sendBackOrAsk(o, taskId, 'class_repeated', actor, { ...decision!, serious: true, why: m.srv_chat_recovery_class_repeated() }, { park: true });
    if (verdict === 'person') return unblockNeedsPerson(o, taskId, decision, actor, { park: true, stopReason: 'recovery_exhausted' });
    try { requestRecoveryConsult(o, task, item.id, firstChoice, actor); }
    catch (error) {
      if (!(error instanceof DomainError)) throw error;
      unblockNeedsPerson(o, taskId, { ...decision!, serious: true, why: error.message }, actor);
    }
    return;
  }
  if (decision && kind === 'reassign_allowed' && !firstChoice?.lead) return sendBackOrAsk(o, taskId, 'lead_missing', actor, { ...decision, serious: true });
  const selectedLead = firstChoice?.lead ? o.agentNamed(firstChoice.lead, task.projectId) : null;
  const changesLead = Boolean(firstChoice?.lead && selectedLead?.id !== activeLeadId);
  if (decision && firstChoice?.lead && (!selectedLead || item.manualReviewerIds.includes(selectedLead.id))) {
    return sendBackOrAsk(o, taskId, 'lead_unknown', actor, { ...decision, serious: true, why: m.srv_chat_recovery_lead_unavailable({ agent: firstChoice.lead! }) });
  }
  if (decision && changesLead && !mayReassignRecovery(o, task, item, selectedLead)) {
    return unblockNeedsPerson(o, taskId, { ...decision, serious: true, why: m.srv_chat_recovery_assignment_confirmation() }, actor);
  }
  // A way forward that would delete data, change access, move money or publish is the person's, whatever the speaker's
  // flag says, unless the owner allowed that kind of step in advance (workflow/allowances.ts).
  const text = firstChoice ? `${firstChoice.label}. ${recoveryInstruction(firstChoice)}` : '';
  const risk = firstChoice && decision ? o.ownerStep(task, firstChoice, decision) : null;
  if (decision && risk && risk !== 'approval') {
    // A prose backstop detects possible effects, not their intent. Ask the same lead
    // once to distinguish operations from prohibitions; the unchanged gate checks
    // its new operation. Explicit owner fields and live effects never take this path, nor a step that declared its
    // ownerEffect: the confirmation above already asked about it, and a literal destructive command stays the person's.
    if (!current.refused && !decision.ownerField && !decision.serious && firstChoice?.reversible === true && firstChoice.ownerEffect === undefined
      && (firstChoice.environment === 'local' || firstChoice.environment === 'test')
      && (level === 'autonomous' || level === 'full') && ['live_data', 'publish', 'irreversible_publish', 'access'].includes(risk)) {
      return sendBackOrAsk(o, taskId, 'operation_intent', actor, decision);
    }
    // The speaker's own serious flag or assumption: its own reason says why; a host pattern names what it would do.
    if (risk === 'irreversible_risk') return unblockNeedsPerson(o, taskId, decision, actor, { park: true, stopReason: 'owner_decision' });
    return unblockNeedsPerson(o, taskId, { ...decision, serious: true, why: m.srv_chat_recovery_risky_choice({ kind: OWNER_REASON_TEXT[risk]() }) }, actor, { stopReason: 'owner_decision', ownerReason: risk });
  }
  // Which allowance let this step through, for the event and the note: a cleared risk, or the swap over the person's allocation.
  // A level-2 step also passed the owner patterns (level2Gate), on its own words: an allowance that only cleared those counts too.
  const usedAllowance: AllowanceId | null = firstChoice
    ? allowanceFor(isLevel2(kind) ? level2Text(firstChoice) : text, allowances, { ownerGate: isLevel2(kind), environment: firstChoice.environment, runOwnedData: firstChoice.runOwnedData })
      ?? (changesLead && !mayReassignRecovery(o, task, item, selectedLead, []) ? 'lead_swap_in_team' : null) : null;
  const normalized = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
  const fingerprint = firstChoice ? createHash('sha256').update(`${normalized(recoveryInstruction(firstChoice))}\n${(changesLead ? selectedLead?.id : item.preferredLeadAgentId) ?? ''}`).digest('hex') : null;
  const repeatedInstruction = fingerprint && o.d.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'chat.recovery_strategy' AND json_extract(payload, '$.workItemId') = ? AND json_extract(payload, '$.fingerprint') = ? LIMIT 1")
    .get(task.projectId, item.id, fingerprint);
  const isRepeat = Boolean(firstChoice && ((!changesLead && tried.some((label) => normalized(label) === normalized(firstChoice.label))) || repeatedInstruction));
  // The lead settled an interruption from the whole logs it read (step 5): only above Auto, and only when the logs are whole.
  const reconciles = Boolean(decision?.reconciled && (level === 'autonomous' || level === 'full') && run && o.d.orchestrator.reconcilableByLog(run.id));
  const uncertain = run && (o.d.orchestrator.hasOpenUncertainty(run.id) || run.blockedDetail?.code === 'verification_replay_blocked') && !reconciles;
  // A run without progress gets no plain retry; a Dynamic one may change its approach a bounded number of rounds (recoveryLadder.ts).
  const stalled = stalledRecovery({ stall: run?.progress?.stall ?? 0, cls, dynamic: Boolean(item.dynamicContract) });
  // Repeating the same failed allocation is not a repair. Recheck availability after the decision.
  if (decision && allocationBlock(o, run?.blockedDetail ?? null) && (!selectedLead || !recoveryExecutors(o, item, run).some((candidate) => candidate.id === selectedLead.id))) {
    return sendBackOrAsk(o, taskId, 'allocation_repeated', actor, { ...decision, serious: true });
  }
  const decides = decision?.outcome !== 'human' && level !== 'approval';
  // The same class again on the same cause: the speaker was told to change class (the prompt's ladder hint); the person decides.
  if (decision && firstChoice && decides && verdict === 'change_class') {
    return sendBackOrAsk(o, taskId, 'class_repeated', actor, { ...decision, serious: true, why: m.srv_chat_recovery_class_repeated() }, { park: true });
  }
  if (decision && firstChoice && decides && risk === null && verdict === 'go' && cause && !isRepeat && !uncertain && !stalled) {
    try {
      savepoint(o.d.db, () => {
        o.tasks.update(taskId, { unblock: { ...task.unblock, current, decided: [...task.unblock.decided, current.workItemId] } }, actor);
        if (reconciles) o.d.orchestrator.acceptReconciled(run!.id, speakerName(o, task));
        stepLadder(o, run!, cause.key, cls, decisionEventId ?? null, outcome);
        if (firstChoice.setAside && level === 'full') o.setAsideStep(task, item, firstChoice.setAside, actor);
        continueStuck(o, taskId, firstChoice, speakerName(o, task), actor, decision.why, decision.assumed || Boolean(gated), usedAllowance, decision.choices.slice(1).map((choice) => choice.label));
      });
      return;
    } catch (error) {
      const why = error instanceof DomainError ? error.message : m.srv_chat_recovery_unavailable();
      // A used-up allowance is the person's cost decision: their card keeps the decision for their restart (holdRound).
      if (budgetReason(o, item, o.d.orchestrator.latestRun(item.id))) return unblockNeedsPerson(o, taskId, { choices: [], serious: false, why }, actor, { park: true, stopReason: 'technical_stop' });
      // Any other state race or rejected dispatch is the lead's to fit to what the host observed: back to the lead.
      return sendBackOrAsk(o, taskId, 'dispatch_refused', actor, { choices: [], serious: false, assumed: false, why }, { park: true }, why);
    }
  }
  unblockNeedsPerson(o, taskId, decision, actor, { park: true, ...(decides && !risk && !uncertain && (verdict === 'person' || isRepeat || stalled) ? { stopReason: 'recovery_exhausted' as const } : {}) });
}

/** Work identity survives a renamed item, a new chat and a new run. */
/** The cause of the run's block by its lineage, and the ladder so far (recoveryLadder.ts). */
export function recoveryCause(o: ChatService, run: Run): { key: string; ladder: LadderState } {
  const strictness = o.d.workItems.get(run.workItemId).runPolicy.strictness;
  const lineage = o.d.orchestrator.attempts(run.id).map((attempt) => ({ id: attempt.id, phase: attempt.phase, attempt: attempt.attempt, reported: reportedFindings(o.d.orchestrator.reviews(attempt.id), strictness) }));
  return { key: causeKey(run, lineage), ladder: recoveryState(o.d.db, run.id).ladder ?? { causes: {} } };
}

/** Recovery and repair execution time of the run and its task since `since` (recoveryLadder.ts: the clock without progress). */
function recoveryActiveMs(o: ChatService, run: Run, task: ChatTask, since: string | undefined): number {
  if (!since) return 0;
  const executions = o.d.db.prepare('SELECT started_at AS startedAt, finished_at AS finishedAt FROM executions WHERE run_id = ? AND started_at >= ?').all(run.id, since) as Array<{ startedAt: string; finishedAt: string | null }>;
  const runMs = executions.reduce((sum, e) => sum + Math.max(0, Date.parse(e.finishedAt ?? now()) - Date.parse(e.startedAt)), 0);
  const stepMs = o.d.events.matching(task.projectId, 'chat.task_step_finished', 'taskId', task.id)
    .filter((event) => event.createdAt >= since).reduce((sum, event) => sum + (typeof event.payload.durationMs === 'number' ? event.payload.durationMs : 0), 0);
  return runMs + stepMs;
}

function ladderHintFor(o: ChatService, workItemId: string) {
  const run = o.d.orchestrator.latestRun(workItemId);
  if (!run || run.state !== 'blocked') return undefined;
  const { key, ladder } = recoveryCause(o, run);
  return ladderHint(ladder, key, blockOutcomeOf(o, run));
}

/** The run's block as an outcome: the latest check output and the findings on its latest attempt (recoveryLadder.ts blockOutcome). */
function blockOutcomeOf(o: ChatService, run: Run): string {
  const strictness = o.d.workItems.get(run.workItemId).runPolicy.strictness;
  const latest = o.d.orchestrator.attempts(run.id).sort((a, b) => a.attempt - b.attempt).at(-1);
  const findings = latest ? reportedFindings(o.d.orchestrator.reviews(latest.id), strictness) : [];
  return blockOutcome(run, { output: o.d.orchestrator.latestTestReport(run.id), findings });
}

/** One autonomous step on the cause, written with the run's recovery state and the outcome it answered. */
function stepLadder(o: ChatService, run: Run, key: string, cls: LadderClass, decisionEventId: number | null, outcome?: string): void {
  const state = recoveryState(o.d.db, run.id);
  const ladder = ladderStepped(state.ladder ?? { causes: {} }, key, { class: cls, at: now(), decisionEventId, ...(outcome ? { outcome } : {}) });
  o.d.db.prepare('UPDATE runs SET recovery_state = ? WHERE id = ?').run(JSON.stringify({ ...state, ladder }), run.id);
}

function triedUnblockChoices(o: ChatService, taskId: string, workItemId: string): string[] {
  const task = o.tasks.get(taskId);
  return o.d.events.matching(task.projectId, 'chat.recovery_strategy', 'workItemId', workItemId)
    .flatMap(event => typeof event.payload.label === 'string' ? [event.payload.label] : []);
}

/** Both human and owner choices use the same read-only view path, never executor allocation. */
function requestRecoveryConsult(o: ChatService, task: ChatTask, workItemId: string, choice: UnblockChoice, actor: string): void {
  const run = o.d.orchestrator.latestRun(workItemId);
  const expert = consultable(o, task, workItemId, choice);
  if (!run || !expert) throw new DomainError('conflict', m.srv_chat_recovery_unavailable());
  requireTaskStepStopped(o, task);
  transaction(o.d.db, () => {
    o.tasks.update(task.id, { status: 'unblocking', question: null, unblock: { ...task.unblock,
      current: { workItemId, stage: 'views', ask: [{ agent: expert.name, question: choice.instruction }], next: 0, reason: run.blockedReason ?? '' } } }, actor);
    afterCommit(o.d.db, () => o.track(advanceUnblock(o, task.id, actor)));
  });
}

/** The expert a consult_existing way forward can ask now; null when there is none to ask. */
function consultable(o: ChatService, task: ChatTask, workItemId: string, choice: UnblockChoice): Agent | null {
  const run = o.d.orchestrator.latestRun(workItemId);
  const expert = choice.lead ? o.agentNamed(choice.lead, task.projectId) : null;
  if (run?.state !== 'blocked' || !expert || expert.id === task.speakerAgentId) return null;
  const binding = o.d.orchestrator.recoveryReference(workItemId);
  const views = o.d.events.matching(task.projectId, 'recovery.action_requested', 'runId', run.id)
    .filter(event => event.payload.kind === 'unblock_view' && event.payload.caseKey === binding?.caseKey).length;
  return views < 2 ? expert : null;
}

/**
 * Whether a person who picked this way forward would only get a refusal: the same host checks the pick runs
 * (requestRecoveryConsult, continueStuck, the resume), so a card never offers it as a button.
 */
function refusedOnPick(o: ChatService, task: ChatTask, item: WorkItem, run: Run | null, choice: UnblockChoice): boolean {
  if (choice.kind === 'review_stands_in') return !canStandIn(run?.blockedDetail, choice);
  if (choice.kind === 'consult_existing') return !consultable(o, task, item.id, choice);
  const lead = choice.lead ? o.agentNamed(choice.lead, task.projectId) : null;
  if (choice.lead && (!lead || item.manualReviewerIds.includes(lead.id))) return true;
  if (choice.kind !== 'replan') return false;
  if (!run || !choice.plan) return true;
  try {
    o.dynamicTasks.admitPlan(item.id, choice.plan, { evidenceRefs: choice.evidenceRefs ?? [], verification: choice.verification ?? '' });
    return false;
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return true;
  }
}

function allocationBlock(o: ChatService, detail: BlockDetail | null): boolean {
  return detail !== null && ['no_lead', 'lead_unavailable', 'no_engine'].includes(detail.code);
}

/** Match the execution engine choice, including an explicitly pinned replacement. */
export function recoveryEngines(o: ChatService, agent: Agent, item: WorkItem): Engine[] {
  const pinned = item.runPolicy.models?.[agent.id];
  return pinned && o.d.engines.here(pinned.provider) ? [pinned] : agentEngines(o, agent);
}

/** The agent as this machine can run it (EngineGate.onMachine). */
export function onMachine(o: ChatService, agent: Agent | null): Agent | null {
  return agent && o.d.engines.onMachine(agent);
}

/** The agent's engines on this machine: a model a person fixed alone, else its chain. */
export function agentEngines(o: ChatService, agent: Agent): Engine[] {
  agent = o.d.engines.onMachine(agent);
  return agent.modelSelection === 'manual' ? [{ provider: agent.provider, model: agent.preferredModel, effort: agent.preferredEffort }] : engineChain(agent);
}

/** The lead that actually ran the blocked attempt, or the item's preferred lead. */
export function activeRecoveryLeadId(o: ChatService, item: WorkItem, run: Run | null = o.d.orchestrator.latestRun(item.id)): string | null {
  const attemptLead = run ? o.d.orchestrator.attempts(run.id).at(-1)?.leadAgentId : null;
  return attemptLead ?? run?.leadAgentId ?? item.preferredLeadAgentId ?? null;
}

/** Local availability facts only: no probe, transcript read, or model call. */
export function recoveryExecutors(o: ChatService, item: WorkItem, run: Run | null = o.d.orchestrator.latestRun(item.id)): Agent[] {
  const activeLeadId = activeRecoveryLeadId(o, item, run);
  const candidates = o.d.agents.listForProject(item.projectId).filter((agent) => agent.id !== item.preferredLeadAgentId
    && agent.id !== activeLeadId
    && !item.manualReviewerIds.includes(agent.id) && o.d.engines.usable(recoveryEngines(o, agent, item)).length > 0);
  const latestAttempt = run ? o.d.orchestrator.attempts(run.id).at(-1) : undefined;
  if (!latestAttempt || !activeLeadId) return candidates;
  const ranLeadProvider = (o.d.db.prepare(
    "SELECT provider FROM executions WHERE attempt_id = ? AND role = 'lead' AND state = 'succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1",
  ).get(latestAttempt.id) as { provider: ProviderId } | undefined)?.provider;
  let activeLead: Agent | null = null;
  try { activeLead = o.d.agents.get(activeLeadId); } catch { activeLead = null; }
  const avoidProvider = ranLeadProvider ?? (activeLead ? (o.d.engines.usable(recoveryEngines(o, activeLead, item))[0]?.provider ?? activeLead.provider) : undefined);
  if (!avoidProvider) return candidates;
  const preferredProviders = preferredRepairProviders(
    o.d.orchestrator.reviews(latestAttempt.id),
    latestAttempt.selection.reviewers as Array<{ agentId: string; provider: string; mode?: string }> | undefined,
    avoidProvider,
    run?.blockedDetail?.code === 'review_repeated',
  );
  const preferredRoles = PHASES[latestAttempt.phase]?.preferredRoles ?? [];
  const called = o.d.skills?.calledFor({ projectId: item.projectId, skillIds: item.runPolicy.skillIds }) ?? new Set<string>();
  return candidates
    .map((agent) => {
      const engines = recoveryEngines(o, agent, item);
      const usable = o.d.engines.usable(engines);
      const primary = engines[0]?.provider ?? agent.provider;
      const provider = usable[0]?.provider ?? primary;
      const kinds = agentRoleKinds(agent);
      const score = roleScore(preferredRoles, kinds);
      const load = (o.d.db.prepare("SELECT COUNT(*) AS n FROM executions WHERE agent_id = ? AND state = 'running'").get(agent.id) as { n: number }).n;
      const rank = score - (o.d.monitor?.softLimited(provider) ? 2 : 0);
      const held = o.d.skills?.heldBy({ projectId: item.projectId, agentId: agent.id, phase: latestAttempt.phase }, called) ?? 0;
      const general = Number(kinds.includes('generalist') && score > 0);
      return {
        agent,
        provider,
        primaryUsable: provider === primary,
        roleScore: score,
        rank,
        held,
        load,
        general,
      };
    })
    .sort((a, b) => compareRepairLeadCandidates(a, b, { avoidProvider, preferredProviders }))
    .map((entry) => entry.agent);
}

export function canStaffRecovery(o: ChatService, task: ChatTask, item: WorkItem, provider?: ProviderId): boolean {
  const owner = o.projectLead(task.projectId);
  const agent = task.speakerAgentId ? o.d.agents.get(task.speakerAgentId) : null;
  const authorizedOwner = agent ? !!owner?.available && owner.policy.agentId === agent.id
    : o.dynamicCortexAllowed(task.projectId, owner);
  const engines = agent ? agentEngines(o, agent) : CORTEX_ORDER.map(provider => ({ provider, model: null, effort: null }));
  return mayStaffFromCatalog(task.autonomy) && authorizedOwner
    && (task.unblock.current?.staffingAttempts ?? 0) < SPEC_RETRIES
    && mayReassignRecovery(o, task, item) && o.d.orchestrator.recoveryScopeCurrent(item.id)
    && o.d.engines.usable(engines).some(engine => (!provider || engine.provider === provider)
      && o.d.catalogAgent?.availableFor(engine.provider));
}

/** The specification owns its initial allocation; explicit model pins and later outside changes need confirmation. */
/**
 * Whether the recovery may hand the work to another lead by itself: never over a model pin, never
 * over a person's own allocation made after the task began (recovery autonomy design §9a), and only
 * to `candidate` from the same project team.
 */
export function mayReassignRecovery(o: ChatService, task: ChatTask, item: WorkItem, candidate?: Agent | null, allowances: ReadonlyArray<AllowanceId> = taskAllowances(o.d.db, task.id)): boolean {
  if (!['chat', 'agent'].includes(item.source) || (item.preferredLeadAgentId && item.runPolicy.models?.[item.preferredLeadAgentId])) return false;
  if (candidate && !o.d.agents.listForProject(item.projectId).some((agent) => agent.id === candidate.id)) return false;
  const boundary = o.d.db.prepare(`
      SELECT min(id) AS id FROM events WHERE project_id = ? AND type = 'chat.task_updated'
        AND json_extract(payload, '$.taskId') = ? AND id > (
          SELECT min(id) FROM events WHERE type = 'work_item.created' AND json_extract(payload, '$.workItem.id') = ?
        )
    `).get(task.projectId, task.id, item.id) as { id: number | null };
  if (!boundary.id) return false;
  const personAllocated = Boolean(o.d.db.prepare(`
      SELECT 1 FROM events WHERE project_id = ? AND type = 'work_item.updated' AND id > ?
        AND json_extract(payload, '$.workItemId') = ? AND actor NOT IN ('orqestria:project-owner', 'orqestria:runtime')
        AND EXISTS (SELECT 1 FROM json_each(events.payload, '$.changes') WHERE value = 'allocation') LIMIT 1
    `).get(task.projectId, boundary.id, item.id));
  // The owner may allow the swap over their own allocation in advance (workflow/allowances.ts); the team and the pin still hold.
  return !personAllocated || allowances.includes('lead_swap_in_team');
}

/** The task waits for the person at its stuck work item: the speaker's ways forward, or try again and stop. */
/** A run that used up its allowance, a Dynamic one's included: what the person's card for a restart says. */
export function budgetReason(o: ChatService, _item: WorkItem, run: Run | null): Extract<TaskMachineReason, { kind: 'budget_used' }> | null {
  const max = run ? allowanceUsedUp(o.d.db, run) : null;
  return max === null ? null : { kind: 'budget_used', max };
}

/**
 * A way forward the host refused for a technical reason goes back to the speaker, the project lead the person
 * chose, up to MAX_LEAD_REFUSALS times per round with the reason: it is theirs to fix or to replace (leadRefusalPrompt). Past that,
 * and anything the person keeps for themself, takes the usual way to the person with `toPerson`.
 */
function sendBackOrAsk(o: ChatService, taskId: string, refusal: LeadRefusal, actor: string, toPerson: UnblockDecision, options: { park?: boolean } = {}, observed?: string): void {
  const task = o.tasks.get(taskId);
  const current = task.unblock.current;
  const safeDecision = refusal === 'plan_invalid' ? { ...toPerson, choices: [] } : toPerson;
  const refusals = current?.refusals ?? (current?.refused ? 1 : 0);
  if (task.status !== 'unblocking' || !current || refusals >= MAX_LEAD_REFUSALS) return unblockNeedsPerson(o, taskId, safeDecision, actor, { ...options, stopReason: refusal === 'class_repeated' || refusal === 'no_effect' ? 'recovery_exhausted' : 'technical_stop' });
  // What the person would read if the rounds run out: the card of the latest refusal.
  o.tasks.update(taskId, { unblock: { ...task.unblock, current: { ...current, stage: 'decision', refused: refusal, refusals: refusals + 1, ...(refusal === 'effect_unconfirmed' ? { effectAsked: true } : {}),
    ...(observed ? { refusedDetail: observed.slice(0, 2000) } : { refusedDetail: undefined }), refusedCard: { decision: safeDecision, park: options.park === true } } } }, actor);
  o.d.events.append({ projectId: task.projectId, type: 'recovery.sent_back', actor: RUNTIME_ACTOR, payload: { taskId, workItemId: current.workItemId, refusal } });
  afterCommit(o.d.db, () => o.track(advanceUnblock(o, taskId, actor)));
}

export function unblockNeedsPerson(o: ChatService, taskId: string, decision: Pick<UnblockDecision, 'choices' | 'serious' | 'why' | 'ifUndecided' | 'ownerField'> | null, actor: string, options: { workItemId?: string; notify?: boolean; machineReason?: TaskMachineReason; park?: boolean; stopReason?: ParkedPart['stopReason']; ownerReason?: Exclude<OwnerReason, 'approval'>; hostReason?: HostReason; explained?: boolean } = {}): void {
  if (!o.d.db.isOpen) return;
  const task = o.tasks.get(taskId);
  const workItemId = options.workItemId ?? task.unblock.current?.workItemId;
  if (!workItemId || !['running', 'unblocking'].includes(task.status)) return;
  const item = o.d.workItems.get(workItemId);
  const speaker = speakerName(o, task);
  // Whatever the question, a run with its allowance used up can go on only with more runs: the person's cost decision comes first.
  const run = o.d.orchestrator.latestRun(workItemId);
  const budget = options.machineReason ? null : budgetReason(o, item, run);
  if (budget && run && renewAllowance(o, task, item, run, budget.max, actor)) return;
  const proposed = budget ? { choices: [], serious: true, why: taskMachineReasonText(budget) } : decision;
  // A way forward the resume would refuse is no button; what the speaker said happens undecided was its first choice's.
  const refused = (choice: UnblockChoice) => refusedOnPick(o, task, item, run, choice);
  const asked = proposed && { ...proposed, choices: proposed.choices.filter((choice) => !refused(choice)) };
  const keepsFirst = !proposed?.choices[0] || !refused(proposed.choices[0]);
  const machineReason = options.machineReason ?? budget;
  // Without the speaker's reason (its step failed, no engine could run it) the card says what stopped the work.
  const { why, block } = stuckReason(asked?.why, run);
  // The end of the recovery ladder: a technical dead end is not the person's question while other work can move.
  // A quality gate out of rounds is no question at Autonomous and above: the work goes on with what stayed open.
  if (!machineReason && !options.ownerReason && options.stopReason !== 'owner_decision' && run && leaveOpen(o, task, item, run, decision, why ?? run.blockedReason ?? '', actor)) return;
  if (options.park && !machineReason && run && parkStuck(o, task, item, run, decision, why ?? run.blockedReason ?? '', actor, options.stopReason)) return;
  o.tasks.update(taskId, {
    status: 'awaiting_unblock',
    question: { kind: 'unblock', text: `"${item.title}" is stuck. How should it go on?`, workItemId, title: item.title, speaker, choices: asked?.choices ?? [], serious: asked?.serious ?? false, why, ...(block ? { block } : {}),
      ...(options.stopReason === 'recovery_exhausted' ? { recoveryExhaustedKey: o.retakeKey(task, workItemId) } : {}),
      ...(!budget && options.ownerReason ? { hostReason: { kind: 'owner_decision' as const, reason: options.ownerReason } } : !budget && options.hostReason ? { hostReason: options.hostReason } : {}),
      ...(decision?.ownerField ? { ownerField: decision.ownerField, stopReason: 'owner_decision' as const }
        : !machineReason && options.stopReason ? { stopReason: options.stopReason } : task.autonomy === 'approval' && asked?.choices.length ? { stopReason: 'owner_decision' as const } : {}),
      ...(run?.state === 'blocked' ? { recovery: o.d.orchestrator.recoveryReference(workItemId) } : {}), ...(machineReason ? { machineReason } : {}),
      // What the lead says happens undecided holds only while it may still act: a stop the host ruled exhausted waits for the person.
      ...(!budget && keepsFirst && decision?.ifUndecided && options.stopReason !== 'recovery_exhausted' ? { ifUndecided: decision.ifUndecided } : {}) },
    unblock: { ...task.unblock, current: null },
  }, actor);
  // A technical question the lead takes back on the next heartbeat is not the person's: no call for it. A stop the gate
  // ruled the owner's is always called, though a later level change may let the lead take it back.
  const posted = o.tasks.get(taskId);
  const ownerStop = posted.question?.kind === 'unblock' && posted.question.stopReason === 'owner_decision';
  if (options.notify !== false && (ownerStop || !o.retakeOf(posted))) {
    tellWaiting(o, task, 'stuck', item.title);
    if (!asked?.choices.length && !options.explained && !ownerStop && !o.retakeOf(posted)) o.track(explainStuck(o, posted, actor));
  }
}

/**
 * A card the speaker did not word (the system stopped the work before it could decide: a fixed assignment, an error)
 * is explained to the person by the lead, once, in a message of its own in the task's conversation: what happened, what
 * it means for their goal and which of the card's buttons moves it on. The card and its buttons stay as they are; the
 * reply is inert (guest: it gives no task). Not for a step on the machine with its own instructions (no CLI to speak
 * with, a key, a licence), a cost card or the speaker's own question.
 */
async function explainStuck(o: ChatService, task: ChatTask, actor: string): Promise<void> {
  const question = task.question;
  if (question?.kind !== 'unblock' || !question.workItemId || question.machineReason || question.businessCheck || question.resumePlanning) return;
  const block = question.block ?? null;
  if (stuckNeed(block) === 'setup') return;
  const card = JSON.stringify([question.workItemId, question.why, block?.code ?? null]);
  if (o.explainedCards.get(task.id) === card) return;
  const lead = o.projectLead(task.projectId);
  if (lead?.configured && !lead.available) return;
  const agent = task.speakerAgentId ? o.d.agents.get(task.speakerAgentId) : null;
  if (agent && (!agent.active || o.d.agents.inactiveInProject(task.projectId).has(agent.id))) return;
  const provider = agent?.provider ?? (await o.cortex()).provider;
  const fresh = o.tasks.get(task.id);
  if (!provider || o.stopped || !o.d.db.isOpen || o.busy(task.conversationId) || fresh.status !== 'awaiting_unblock' || JSON.stringify(fresh.question) !== JSON.stringify(question)) return;
  o.explainedCards.set(task.id, card);
  if (o.explainedCards.size > 500) o.explainedCards.delete(o.explainedCards.keys().next().value!);
  const project = o.d.projects.get(task.projectId);
  const buttons = [...defaultRecoveryChoices(block).map((choice) => choice.hint ? `${choice.label} (${choice.hint})` : choice.label), m.srv_telegram_button_retry(), m.srv_telegram_button_stop()];
  const instruction = [
    'EXPLAIN THE STUCK CARD',
    `The work item "${question.title}" of this task stopped and its card now waits for the person. You did not word this card: the system stopped the work before you could decide.`,
    data('WHAT THE CARD SAYS', question.why ?? (block ? blockReason(block) : '')),
    data('THE CARD\'S BUTTONS', buttons.join('\n')),
    'Explain it to the person now, as the one who leads this project and knows its history: two to four short sentences, in the person\'s language and in plain words for someone who is not a developer. Say what happened, what it means for what they want, and which of these buttons moves it on and what that does. Only these buttons exist: do not offer, promise or start anything else, and do not ask a technical question. No code, commands, file names or untranslated error text.',
  ].join('\n\n');
  const promptSkills: HarnessSource[] = [];
  const prompt = o.prompt(project, agent, task.conversationId, { kind: 'step', instruction }, null, task.autonomy, promptSkills);
  const leadContext = await projectLeadContext({ db: o.d.db, knowledge: o.d.knowledge, lead: o.d.projectLead, agents: o.d.agents, providers: o.d.providers, monitor: o.d.monitor, skills: o.d.skills }, { taskId: task.id, agentId: agent?.id ?? null, guest: false, decision: 'recovery' });
  if (o.stopped || !o.d.db.isOpen || o.busy(task.conversationId) || o.tasks.get(task.id).status !== 'awaiting_unblock') return;
  const messageId = randomUUID();
  const timestamp = now();
  const job: ReplyJob = { project, conversationId: task.conversationId, messageId, agent, provider, model: agent?.preferredModel ?? null, effort: null, promptSkills, prompt: [prompt, leadContext].filter(Boolean).join('\n\n'), actor, autonomy: task.autonomy, guest: true };
  transaction(o.d.db, () => {
    o.d.db.prepare(`
        INSERT INTO chat_messages (id, conversation_id, role, author, agent_id, content, status, provider, model, effort, task_id, created_at)
        VALUES (?, ?, 'assistant', ?, ?, '', 'running', ?, ?, NULL, ?, ?)`)
      .run(messageId, task.conversationId, agent?.name ?? 'Cortex', agent?.id ?? null, provider, job.model, task.id, timestamp);
    o.d.db.prepare('UPDATE chat_conversations SET updated_at = ? WHERE id = ?').run(timestamp, task.conversationId);
    o.d.events.append({ projectId: project.id, type: 'chat.message_posted', payload: { conversationId: task.conversationId, messageId, agentId: agent?.id ?? null, invitedBy: null, taskId: task.id }, actor });
  });
  o.start(job);
}

/**
 * The stuck work item goes on: its run continues with the chosen way as a person's note (none: as
 * it was). Recovery always uses the existing run allowance, including a person's retry; only the
 * person's Restart on a card for a used-up budget gives it a fresh allowance (unblock, restartBudget).
 * chosenBy: the speaker that chose on its own, null for the person. why and assumed: the speaker's
 * reason, and that it decided for lack of information. Throws when the run cannot go on now.
 */
export function continueStuck(o: ChatService, taskId: string, choice: UnblockChoice | null, chosenBy: string | null, actor: string, why = '', assumed = false, usedAllowance: AllowanceId | null = null, notChosen: string[] = []): void {
  const task = o.tasks.get(taskId);
  if (task.question?.kind === 'unblock' && task.question.workItemId === null && task.question.held) {
    const held = task.question.held;
    if (o.stopped || task.status !== 'awaiting_unblock' || chosenBy !== null || choice !== null
      || task.question.machineReason?.kind !== 'budget_used' || held.decisionEventId !== undefined || held.current.stage !== 'business'
      || held.current.workItemId !== task.settings.dynamicRootItemId || !o.mayDecide(task)
      || dynamicBusiness(o.d.workItems.get(held.current.workItemId))?.status !== 'running') throw new DomainError('conflict', m.srv_chat_recovery_changed());
    requireTaskStepStopped(o, task);
    resumeHeld(o, task, held, actor);
    return;
  }
  if (task.question?.kind === 'unblock' && task.question.resumePlanning) {
    if (o.stopped || task.status !== 'awaiting_unblock' || chosenBy !== null || choice !== null) throw new DomainError('conflict', m.srv_chat_recovery_planning_unknown());
    const previousMessageId = requireTaskStepStopped(o, task);
    const resumePlanning = task.question.resumePlanning;
    transaction(o.d.db, () => {
      o.d.events.append({ projectId: task.projectId, type: 'chat.planning_recovery_confirmed', payload: { taskId, messageId: previousMessageId, resumePlanning }, actor });
      o.tasks.update(taskId, { status: task.settings.backlogCoordination && !task.settings.backlogCoordination.selected ? 'running' : resumePlanning, question: null }, actor);
    });
    if (task.settings.backlogCoordination && !task.settings.backlogCoordination.selected) o.track(o.backlogSelection.consider(task.projectId));
    else o.track(o.advanceTask(taskId, actor));
    return;
  }
  const workItemId = task.unblock.current?.workItemId ?? (task.question?.kind === 'unblock' ? task.question.workItemId : null);
  if (!workItemId) return;
  const item = o.d.workItems.get(workItemId);
  const run = o.d.orchestrator.latestRun(workItemId);
  if (run?.state === 'completed' && chosenBy === null && task.status === 'awaiting_unblock') {
    // An epic held after its business check was approved gets the approval's stand-in first (finishDynamicRoot).
    if (task.settings.dynamicRootItemId) o.finishDynamicRoot(task.settings.dynamicRootItemId, actor);
    const problem = o.completionProblem(task);
    if (problem) throw new DomainError('conflict', problem);
    const end = o.savedCompletionEnd(task) ?? (!task.settings.mergeAtEnd ? { state: 'no_merge' } as const : null);
    if (end) {
      o.track(o.finishMergedTask(taskId, end, null, actor));
      return;
    }
    // The hold came before any merge (evidence, requirements, a run): once its reason is gone,
    // completion continues where it stopped, on the same path every finished task takes.
    o.tasks.update(taskId, { status: 'running', question: null }, actor);
    o.track(o.workDone(taskId));
    return;
  }
  // A person may also continue a run an undone level-2 step left paused (undoRecoveryStep).
  const continuable = run?.state === 'blocked' || (chosenBy === null && run?.state === 'paused');
  if (!continuable) throw new DomainError('conflict', m.srv_chat_recovery_unavailable());
  if (chosenBy && !o.d.orchestrator.mayContinueAutomatically(workItemId)) throw new DomainError('conflict', m.srv_chat_recovery_unavailable());
  requireTaskStepStopped(o, task);
  let checkpointEventId: number | null = null;
  // The wording a revise_criterion step changes, for the resume and the note.
  const revisedFrom = choice?.kind === 'revise_criterion' && choice.criterion !== undefined ? item.acceptance[choice.criterion] : undefined;
  transaction(o.d.db, () => {
    if (continuable) {
      const selectedLead = choice?.lead ? o.agentNamed(choice.lead, task.projectId) : null;
      if (choice?.lead && (!selectedLead || item.manualReviewerIds.includes(selectedLead.id))) throw new DomainError('conflict', m.srv_chat_recovery_lead_unavailable({ agent: choice.lead }));
      const changesLead = selectedLead && selectedLead.id !== activeRecoveryLeadId(o, item, run);
      if (changesLead && chosenBy && !mayReassignRecovery(o, task, item, selectedLead)) throw new DomainError('conflict', m.srv_chat_recovery_assignment_confirmation());
      // A level-2 step the project lead takes by itself: the checkpoint first, then the change it makes to the item.
      // A level-2 step the project lead takes by itself, or one the person picks on the card: the checkpoint first, then its change.
      if (choice && (isLevel2(choice.kind) || choice.kind === 'replan')) checkpointEventId = applyLevel2(o, task, item, run, choice, why, actor);
      if (changesLead) o.d.workItems.update(item.id, { expectedVersion: item.version, allocation: {
        mode: item.allocationMode === 'manual' ? 'manual' : 'preferred', leadAgentId: selectedLead.id, reviewerAgentIds: item.manualReviewerIds,
      } }, chosenBy ? 'orqestria:project-owner' : actor);
      if (choice?.kind === 'replan') {
        if (!choice.plan) throw new DomainError('validation_error', m.srv_dynamic_hub_scope_required());
        o.dynamicTasks.replan(item.id, choice.plan, { runId: run.id, evidenceRefs: choice.evidenceRefs ?? [], verification: choice.verification ?? '', ...(choice.constraints?.length ? { constraints: choice.constraints } : {}) }, actor);
      }
      // Model prose is technical advice, never a person's instruction or a new scope grant.
      const note = choice && choice.kind !== 'replan' && chosenBy === null ? `The person selected this way forward: ${choice.label}\n${recoveryInstruction(choice, true)}` : undefined;
      // A choice a reviewer asked for is kept in the Knowledge Base by the resume, so later reviewers do not ask again.
      const asked = run.blockedDetail?.code === 'review_decision' ? run.blockedDetail : null;
      const decision = asked && choice && choice.kind !== 'replan' && chosenBy === null ? { decision: `${choice.label}: ${recoveryInstruction(choice, true)}`, why, decidedBy: actor, ...(assumed ? { assumed } : {}) } : null;
      const recoveryAdvice = choice ? [chosenBy || choice.kind === 'replan' ? choice.kind === 'replan'
        ? 'Follow the current versioned recovery plan bound to this attempt, if present. Preserve the original requirements and verify actual results.' : `${choice.label}\n${recoveryInstruction(choice)}` : null,
        ...recoveryRestrictions(choice),
        o.verificationRecoveryContext(item, run)].filter(Boolean).join('\n\n') : '';
      // Git is the runtime's: a way that needs the default branch in the work copy gets it merged before the next attempt.
      const copy = choice?.mergeDefaultBranch ? o.d.worktrees.forWorkItem(workItemId) : null;
      if (copy?.status === 'active') o.d.worktrees.queueMerge(copy.id, o.d.projects.get(task.projectId).defaultBranch, actor);
      o.d.orchestrator.resume(workItemId, actor, note, { personConfirmed: chosenBy === null,
        ...(recoveryAdvice ? { recoveryAdvice } : {}), ...(changesLead ? { leadAgentId: selectedLead.id } : {}), ...(decision ? { decision } : {}),
        ...(choice?.rulings?.length ? { rulings: choice.rulings } : {}),
        // A revised criterion is proven again: the work goes back to its code step, not on from the check that stopped.
        ...(choice?.kind === 'replan' || (choice?.kind === 'revise_criterion' && revisedFrom !== undefined) ? { reopenCode: true } : {}),
        ...(choice?.kind === 'review_stands_in' && choice.criteria?.length && choice.verification?.trim() ? { standIn: { criteria: choice.criteria, verification: choice.verification, ...(choice.cause ? { cause: choice.cause } : {}) } } : {}) });
      // The lead's rulings on the findings the round circled on (leadRulings.ts): in the record, with their reasons.
      if (choice?.rulings?.length) o.d.events.append({ projectId: task.projectId, type: 'recovery.findings_ruled', actor: RUNTIME_ACTOR, payload: { taskId, workItemId, runId: run.id, rulings: choice.rulings } });
      // The owner's allowance that let the project lead go on by itself: an event the chat turns into a note (followRun).
      if (usedAllowance && choice && chosenBy) o.d.events.append({ projectId: task.projectId, type: 'authority.allowance_used', actor: RUNTIME_ACTOR, payload: { taskId, workItemId, runId: run.id, allowance: usedAllowance, label: choice.label.slice(0, 100) } });
    }
    const latest = o.tasks.get(taskId);
    o.tasks.update(taskId, { status: 'running', question: null, unblock: { ...latest.unblock, current: null } }, actor);
    note(o, task, { kind: 'unblock_chosen', title: item.title, choice: choice?.label ?? null, speaker: chosenBy, ...(why ? { why } : {}), ...(assumed ? { assumed: true } : {}), ...(chosenBy && notChosen.length ? { notChosen } : {}) }, actor);
    // A revised criterion is named in the note with its old and new wording, whoever chose it: the person reads what changed.
    const revisedTo = revisedFrom !== undefined ? o.d.workItems.get(item.id).acceptance[choice!.criterion!] : undefined;
    const stepLabel = revisedFrom !== undefined && revisedTo !== undefined && revisedTo !== revisedFrom ? m.srv_chat_recovery_criterion_revised({ label: choice!.label, from: revisedFrom, to: revisedTo }) : choice?.label ?? '';
    if (choice && (chosenBy || revisedFrom !== undefined || choice.kind === 'replan')) note(o, task, { kind: 'recovery_step', title: item.title, level: isLevel2(choice.kind) || choice.kind === 'replan' ? 2 : 1, label: stepLabel, checkpointEventId, undoable: checkpointEventId !== null }, actor);
    if (choice) o.d.events.append({ projectId: task.projectId, type: 'chat.recovery_strategy', actor, payload: {
      taskId, workItemId, runId: run.id,
      decisionOwner: chosenBy === null ? 'person' : task.speakerAgentId ? 'project_lead' : 'cortex',
      projectLeadRevision: task.settings.projectLead?.revision ?? null, assumed: assumed === true,
      label: choice.label, instruction: recoveryInstruction(choice), ...(choice.constraints?.length ? { constraints: choice.constraints } : {}), ...(choice.lead ? { lead: choice.lead } : {}),
      ...(choice.kind === 'replan' ? { planRevision: o.d.workItems.get(item.id).dynamicState.planRevision } : {}),
      fingerprint: createHash('sha256').update(`${recoveryInstruction(choice).trim().replace(/\s+/g, ' ').toLowerCase()}\n${o.d.workItems.get(item.id).preferredLeadAgentId ?? ''}`).digest('hex'),
    } });
  });
  nextStuck(o, taskId, actor);
}

/**
 * The checkpoint of a level-2 step (recovery autonomy design §6): what the item and the question
 * were, so the person can put them back; then the step's own change (a dropped obligation edits
 * the description; a method change or a decomposition only instructs the resumed lead). The
 * recovery's scope basis follows the runtime's own edit, so later decisions are not held as a
 * change of mandate; the undo restores the saved basis with the fields.
 */
function applyLevel2(o: ChatService, task: ChatTask, item: WorkItem, run: Run, choice: UnblockChoice, why: string, actor: string): number {
  const checkpointId = applyLevel2Change(o, task, item, run, choice, why, actor);
  o.d.orchestrator.rebaseTaskFingerprint(run.id, roadmapTaskFingerprint(item), roadmapTaskFingerprint(o.d.workItems.get(item.id)));
  return checkpointId;
}

function applyLevel2Change(o: ChatService, task: ChatTask, item: WorkItem, run: Run, choice: UnblockChoice, why: string, actor: string): number {
  const state = recoveryState(o.d.db, run.id);
  const checkpoint = o.d.events.append({ projectId: task.projectId, type: 'recovery.checkpoint', actor, payload: {
    taskId: task.id, workItemId: item.id, runId: run.id, attemptId: o.d.orchestrator.attempts(run.id).at(-1)?.id ?? null,
    version: item.version, title: item.title, description: item.description, acceptance: item.acceptance, template: item.template,
    acceptanceChecks: item.acceptanceChecks, evidence: item.evidence, spec: task.spec, rootState: revisionRootState(o, task, item),
    scopeBasis: state.scopeBasis ?? null, decision: { choices: [choice], why }, choice: { kind: choice.kind ?? 'repair_current', label: choice.label },
    ...(choice.kind === 'replan' && choice.plan ? { planCheckpoint: { revision: choice.plan.expectedRevision + 1, runId: run.id, previous: item.dynamicState.recoveryPlan ?? null } } : {}),
  } });
  if (choice.kind === 'drop_obligation' && choice.obligation) {
    const description = item.description.replace(choice.obligation.trim(), '').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const updated = o.d.workItems.update(item.id, { expectedVersion: item.version, description }, RUNTIME_ACTOR);
    o.d.db.prepare('UPDATE runs SET recovery_state = ? WHERE id = ?').run(JSON.stringify({ ...recoveryState(o.d.db, run.id), scopeBasis: recoveryScopeBasis(o.d.db, updated, true) }), run.id);
  }
  if (choice.kind === 'revise_criterion' && choice.criterion !== undefined && choice.criterion < item.acceptance.length && choice.revisedCriterion?.trim()) {
    const updated = reviseCriterion(o, task, item, choice.criterion, choice.revisedCriterion.trim());
    o.d.db.prepare('UPDATE runs SET recovery_state = ? WHERE id = ?').run(JSON.stringify({ ...recoveryState(o.d.db, run.id), scopeBasis: recoveryScopeBasis(o.d.db, updated, true) }), run.id);
  }
  return checkpoint.id;
}

/** The Dynamic root whose agreed criteria name the item's: what a criterion revision changes there, for the checkpoint. */
function revisionRootState(o: ChatService, task: ChatTask, item: WorkItem): { id: string; plannedAcceptance?: unknown; originalAcceptance?: unknown } | null {
  const rootId = item.dynamicContract?.rootItemId ?? task.settings.dynamicRootItemId;
  if (!rootId) return null;
  const root = o.d.workItems.get(rootId);
  return { id: root.id, plannedAcceptance: root.dynamicState.plannedAcceptance, originalAcceptance: root.dynamicState.originalAcceptance };
}

/**
 * Rewords one criterion everywhere it is agreed: the item (its checks, its proof superseded), the Hub spec the task
 * completes against, and the Dynamic root's planned and original criteria, so completion, reserve admissions and
 * the Board read the same wording. The checkpoint (applyLevel2) holds what each was.
 */
function reviseCriterion(o: ChatService, task: ChatTask, item: WorkItem, index: number, text: string): WorkItem {
  return reviseCriteria({ workItems: o.d.workItems, tasks: o.tasks }, task.id, item, [{ criterion: index, to: text }], RUNTIME_ACTOR);
}

function eventById(o: ChatService, id: number): StoredEvent | undefined {
  const row = o.d.db.prepare('SELECT id, project_id AS projectId, type, payload, actor, created_at AS createdAt FROM events WHERE id = ?').get(id) as { id: number; projectId: string | null; type: string; payload: string; actor: string; createdAt: string } | undefined;
  return row ? { ...row, payload: JSON.parse(row.payload) as Record<string, unknown> } as StoredEvent : undefined;
}

/**
 * The person undoes a level-2 step from its hub note: the item gets its checkpointed fields and
 * scope basis back, children the step made but never ran are cancelled, the run pauses, and the
 * question the step answered is theirs again. Refused once the continued work has an artifact
 * (the window of §6 closed), once it was undone, or when the task is over; a person's own edit
 * of the item after the step wins over the undo (version_conflict).
 */
export async function undoRecoveryStep(o: ChatService, taskId: string, checkpointEventId: number, actor: string): Promise<ChatTask> {
  const task = o.tasks.get(taskId);
  const checkpoint = eventById(o, checkpointEventId);
  const payload = checkpoint?.payload as { taskId: string; workItemId: string; runId: string; version: number; title: string; description: string; acceptance: string[]; scopeBasis: RecoveryState['scopeBasis'] | null; decision: { choices: UnblockChoice[]; why: string } } | undefined;
  if (!checkpoint || checkpoint.type !== 'recovery.checkpoint' || !payload || payload.taskId !== taskId) throw new DomainError('not_found', m.srv_chat_recovery_undo_unavailable());
  if (['done', 'failed', 'cancelled'].includes(task.status)) throw new DomainError('conflict', m.srv_chat_recovery_undo_unavailable());
  if (o.d.events.matching(task.projectId, 'recovery.undone', 'taskId', taskId).some((event) => event.payload.checkpointEventId === checkpointEventId)) throw new DomainError('conflict', m.srv_chat_recovery_undo_unavailable());
  const item = o.d.workItems.get(payload.workItemId);
  const run = o.d.orchestrator.getRun(payload.runId);
  const planCheckpoint = (payload as unknown as { planCheckpoint?: { revision: number; runId: string; previous: Record<string, unknown> | null } }).planCheckpoint;
  const after = (event: StoredEvent) => event.id > checkpoint.id;
  if (o.d.orchestrator.attempts(run.id).some((attempt) => attempt.artifactId && attempt.createdAt > checkpoint.createdAt)) throw new DomainError('conflict', m.srv_chat_recovery_undo_unavailable());
  if (planCheckpoint && o.d.orchestrator.attempts(run.id).some(attempt => attempt.artifactId && attempt.selection.recoveryPlanRevision === planCheckpoint.revision)) throw new DomainError('conflict', m.srv_chat_recovery_undo_unavailable());
  const children = o.d.workItems.children(item.id).filter((child) => child.createdAt > checkpoint.createdAt);
  if (children.some((child) => o.d.orchestrator.latestRun(child.id))) throw new DomainError('conflict', m.srv_chat_recovery_undo_unavailable());
  // The runtime's and the orchestrator's own edits (a weight raise, a swap the step itself made) are not the person's.
  const automated = new Set([RUNTIME_ACTOR, 'orqestria:project-owner', 'orchestrator', 'system']);
  if (o.d.events.matching(task.projectId, 'work_item.updated', 'workItemId', item.id).some((event) => after(event) && !automated.has(event.actor))) {
    throw new DomainError('version_conflict', m.srv_work_changed_since_read(), { expected: payload.version, actual: item.version });
  }
  transaction(o.d.db, () => {
    if (planCheckpoint) {
      const restored = o.dynamicTasks.restorePlan(item.id, planCheckpoint, RUNTIME_ACTOR);
      for (const attempt of o.d.orchestrator.attempts(run.id)) {
        if (attempt.selection.recoveryPlanRevision !== planCheckpoint.revision) continue;
        const { recoveryPlanRevision: _old, ...selection } = attempt.selection;
        o.d.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify({ ...selection,
          ...(restored.plan && restored.plan.runId === run.id ? { recoveryPlanRevision: restored.revision } : {}) }), attempt.id);
      }
      o.d.events.append({ projectId: task.projectId, type: 'recovery.undone', actor, payload: { taskId, workItemId: item.id, runId: run.id, checkpointEventId } });
      return;
    }
    // The runtime restores its own change; the person's undo is the recovery.undone event below.
    // Wording, checks and proof go back as the checkpoint saved them (a Dynamic item's frozen shape allows it), and so do
    // the Hub spec and the Dynamic root's agreed criteria a revised criterion changed.
    const saved = payload as unknown as { acceptanceChecks?: WorkItem['acceptanceChecks']; evidence?: WorkItem['evidence']; spec?: ChatTask['spec']; rootState?: { id: string; plannedAcceptance?: unknown; originalAcceptance?: unknown } | null };
    const current = o.d.workItems.get(item.id);
    o.d.workItems.restoreAcceptance(item.id, { acceptance: payload.acceptance, acceptanceChecks: saved.acceptanceChecks !== undefined ? saved.acceptanceChecks : current.acceptanceChecks, evidence: saved.evidence ?? current.evidence }, RUNTIME_ACTOR);
    if (saved.spec) o.tasks.update(taskId, { spec: saved.spec }, RUNTIME_ACTOR);
    o.d.orchestrator.rebaseTaskFingerprint(run.id, roadmapTaskFingerprint(item), roadmapTaskFingerprint({ ...o.d.workItems.get(item.id), description: payload.description }));
    if (saved.rootState) {
      const { id: rootId, ...fields } = saved.rootState;
      const restore = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
      if (Object.keys(restore).length) o.d.workItems.updateDynamicState(rootId, restore, RUNTIME_ACTOR);
    }
    o.d.workItems.update(item.id, { expectedVersion: o.d.workItems.get(item.id).version, description: payload.description }, RUNTIME_ACTOR);
    o.d.db.prepare('UPDATE runs SET recovery_state = ? WHERE id = ?').run(JSON.stringify({ ...recoveryState(o.d.db, run.id), scopeBasis: payload.scopeBasis ?? undefined }), run.id);
    for (const child of children) o.d.workItems.transition(child.id, 'cancelled', { actor, reason: 'recovery step undone' }); // i18n-ignore: stored reason
    o.d.events.append({ projectId: task.projectId, type: 'recovery.undone', actor, payload: { taskId, workItemId: item.id, runId: run.id, checkpointEventId } });
  });
  if (o.d.orchestrator.getRun(run.id).state === 'active') o.d.orchestrator.pause(item.id, actor);
  const current = o.tasks.get(taskId);
  // The project lead's way forward is the person's to take or leave: the card offers it, and taking it continues the run.
  if (['running', 'unblocking'].includes(current.status)) unblockNeedsPerson(o, taskId, { choices: planCheckpoint ? [] : payload.decision?.choices ?? [], serious: true, why: payload.decision?.why ?? '' }, actor, { workItemId: item.id, stopReason: 'owner_decision' });
  note(o, o.tasks.get(taskId), { kind: 'recovery_undone', title: item.title }, actor);
  return o.tasks.get(taskId);
}

/** Human confirmation resolves unknown effects, but cannot authorize a duplicate live process. */
export function requireTaskStepStopped(o: ChatService, task: ChatTask): string | null {
  const previous = o.d.db.prepare("SELECT id FROM chat_messages WHERE task_id = ? AND role = 'assistant' AND kind = 'message' AND id != COALESCE(?, '') ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(task.id, task.originMessageId) as { id: string } | undefined;
  const processes = o.d.db.prepare("SELECT payload FROM events WHERE type = 'chat.task_step_spawned' AND json_extract(payload, '$.messageId') = ?")
    .all(previous?.id ?? '') as Array<{ payload: string }>;
  if (processes.some(({ payload }) => groupAlive((JSON.parse(payload) as { pgid: number }).pgid))) throw new DomainError('conflict', m.srv_chat_recovery_planning_process());
  return previous?.id ?? null;
}

/** Another work item of the task that blocked while one had its round gets its own now. */
/**
 * The one gate (goal execution design §2.2–2.3): at Autonomous and above, a work item whose recovery ran out of
 * technical ways is set aside with a report instead of a question, as long as other work of the task can still move.
 * Money, live data, publishing, law, privacy and access stay the person's (ownerReason on the reason and the ways
 * forward), and so does a sign-in. The speaker's own serious flag does not keep it: only a business field does.
 */
function parkStuck(o: ChatService, task: ChatTask, item: WorkItem, run: Run, decision: ParkedPart['decision'], why: string, actor: string, stopReason?: ParkedPart['stopReason']): boolean {
  const level = leadLevel(o.d.db, task.id);
  if ((level !== 'autonomous' && level !== 'full') || run.state !== 'blocked') return false;
  const detail = run.blockedDetail;
  if (detail?.code === 'no_engine' || detail?.code === 'licence' || (detail?.code === 'lead_question' && detail.class === 'owner')) return false;
  // An outcome outside this machine nobody could prove is the person's to look at now, not a report for later.
  if (o.d.orchestrator.hasOpenUncertainty(run.id)) return false;
  const text = [why, ...(decision?.choices ?? []).map((choice) => `${choice.label}. ${recoveryInstruction(choice)}`)].join('\n');
  if (personNeeded(level, text, { field: decision?.ownerField, bound: o.leadBound(task) }, taskAllowances(o.d.db, task.id))) return false;
  const parked = (task.unblock.parked ?? []).filter((part) => part.workItemId !== item.id);
  if (!canMove(o, task, new Set([...parked.map((part) => part.workItemId), item.id]))) return false;
  const caseKey = o.d.orchestrator.recoveryReference(item.id)?.caseKey ?? run.id;
  savepoint(o.d.db, () => {
    o.tasks.update(task.id, { status: 'running', question: null, unblock: { ...task.unblock, current: null, parked: [...parked, { workItemId: item.id, caseKey, decision, ...(stopReason ? { stopReason } : {}) }] } }, actor);
    note(o, task, { kind: 'parked', title: item.title, why }, actor);
    o.d.events.append({ projectId: task.projectId, type: 'chat.work_parked', payload: { taskId: task.id, workItemId: item.id, runId: run.id, caseKey }, actor });
  });
  nextStuck(o, task.id, actor);
  return true;
}

/**
 * The third ending of a quality gate (orchestrator.ts continueWithOpenPoints). At Autonomous and above, review rounds,
 * test fix rounds or proof that ran out are not the person's question: the work goes on and what stayed open reaches
 * them with the result, on the hand-off. Money, live data, publishing, law, privacy and access stay theirs, as for a
 * part set aside (parkStuck); a level where the person decides keeps the question.
 */
function leaveOpen(o: ChatService, task: ChatTask, item: WorkItem, run: Run, decision: ParkedPart['decision'], why: string, actor: string): boolean {
  const level = leadLevel(o.d.db, task.id);
  if ((level !== 'autonomous' && level !== 'full') || !o.d.orchestrator.mayLeaveOpen(item.id)) return false;
  const text = [why, ...(decision?.choices ?? []).map((choice) => `${choice.label}. ${recoveryInstruction(choice)}`)].join('\n');
  if (personNeeded(level, text, { field: decision?.ownerField, bound: o.leadBound(task) }, taskAllowances(o.d.db, task.id))) return false;
  // The task runs again before the run does: a run that ends at once finds its task ready to finish.
  o.tasks.update(task.id, { status: 'running', question: null, unblock: { ...task.unblock, current: null } }, actor);
  let point: ReturnType<Orchestrator['continueWithOpenPoints']>;
  try {
    // A savepoint, as this may run inside another transaction: a refusal takes back what the step had written.
    point = savepoint(o.d.db, () => o.d.orchestrator.continueWithOpenPoints(item.id, actor));
  } catch (error) {
    // A run that changed meanwhile refuses to go on: that is no going on, and the task must not stay half-settled.
    if (!(error instanceof DomainError)) throw error;
    point = null;
  }
  // The run could not go on after all: the usual way to the person follows, and sets the task waiting.
  if (!point) return false;
  note(o, task, { kind: 'open_points', title: item.title, gate: point.gate, lines: point.lines }, actor);
  return true;
}

/**
 * Full autonomy only: a run that used up its runs while the work still moved gets a fresh allowance once, without the
 * person (the owner gave that level this cost). A stalled run, a second time, or any other level stays the person's.
 */
function renewAllowance(o: ChatService, task: ChatTask, item: WorkItem, run: Run, max: number, actor: string): boolean {
  const budget = task.settings.leadBudget;
  if (leadLevel(o.d.db, task.id) !== 'full' || !budget || budget.granted > 0 || (run.progress?.stall ?? 0) >= STALL_ROUNDS) return false;
  let renewed: Run;
  try {
    renewed = o.d.orchestrator.restartBudget(item.id, actor);
  } catch (error) {
    if (error instanceof DomainError) return false;
    throw error;
  }
  note(o, task, { kind: 'allowance_renewed', title: item.title, max }, actor);
  o.tasks.update(task.id, { status: 'running', question: null, unblock: { ...o.tasks.get(task.id).unblock, current: null } }, actor);
  if (renewed.blockedDetail?.code === 'budget_used') o.d.orchestrator.resume(item.id, actor);
  else o.track(startUnblock(o, task.id, item.id, renewed.blockedReason ?? '', renewed.blockedDetail, actor));
  return true;
}

/** Whether some work item of the task, other than the set-aside ones, is not done and does not wait on a set-aside one. */
function canMove(o: ChatService, task: ChatTask, aside: ReadonlySet<string>): boolean {
  const waitsOnAside = (id: string, seen = new Set<string>()): boolean => o.d.workItems.dependencies(id)
    .some((dependency) => aside.has(dependency.id) || (!seen.has(dependency.id) && waitsOnAside(dependency.id, seen.add(dependency.id))));
  return task.workItemIds.some((id) => {
    if (aside.has(id)) return false;
    const item = o.d.workItems.get(id);
    // Paused, failed or waiting for an approval, a part moves only when a person acts on it.
    return item.type !== 'epic' && !STILL.includes(item.state) && !waitsOnAside(id);
  });
}

/**
 * A set-aside part comes back to the person once nothing else of its task can move: one card, with the speaker's reason.
 * A part that is no longer blocked (the person resumed or finished it on the board) is forgotten.
 */
export function settleParked(o: ChatService, taskId: string, actor: string): void {
  let task = o.tasks.get(taskId);
  const stored = task.unblock.parked ?? [];
  const parked = stored.filter((part) => o.d.orchestrator.latestRun(part.workItemId)?.state === 'blocked');
  if (parked.length !== stored.length) task = o.tasks.update(taskId, { unblock: { ...task.unblock, parked } }, actor);
  if (task.status !== 'running' || !parked.length || canMove(o, task, new Set(parked.map((part) => part.workItemId)))) return;
  const [first, ...rest] = parked;
  o.tasks.update(taskId, { unblock: { ...task.unblock, parked: rest } }, actor);
  unblockNeedsPerson(o, taskId, first!.decision, actor, { workItemId: first!.workItemId, ...(first!.stopReason ? { stopReason: first!.stopReason } : {}) });
}

export function nextStuck(o: ChatService, taskId: string, actor: string): void {
  for (const id of o.tasks.get(taskId).workItemIds) {
    const task = o.tasks.get(taskId);
    // While a question waits for the person, the other parts' blocks still get their turn (giveWay).
    if (task.status !== 'running' && task.status !== 'awaiting_unblock') return;
    if (task.unblock.parked?.some((part) => part.workItemId === id)) continue;
    const item = o.d.workItems.get(id);
    const run = item.type === 'epic' ? null : o.d.orchestrator.latestRun(id);
    if (run?.state === 'blocked') o.blocked(task, item, run.blockedReason ?? '', run.blockedDetail, actor);
  }
}

/**
 * The person's answer at a stuck work item: one of the speaker's ways forward (its index), try
 * again as it was, or stop the task (the work item stays blocked on the board).
 */
/** The conversation's task that waits for the person's decision on a stuck work item, when one does. */
export function stuckAnswerable(o: ChatService, conversationId: string, taskId?: string | null): ChatTask | null {
  return o.tasks.list(conversationId).find((task) => (!taskId || task.id === taskId) && task.status === 'awaiting_unblock' && task.question?.kind === 'unblock' && Boolean(task.question.recovery) && Boolean(task.question.workItemId)) ?? null;
}

/** The card's choice the speaker's restatement names, by its label; null when it names none. */
export function offeredChoice(o: ChatService, task: ChatTask, restated: UnblockChoice): UnblockChoice | null {
  if (task.question?.kind !== 'unblock') return null;
  const normalized = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
  return task.question.choices.find((choice) => normalized(choice.label) === normalized(restated.label)) ?? null;
}

/** A restatement the card did not offer becomes its first choice: the person takes it with a click, or not. */
export function offerRestatement(o: ChatService, taskId: string, restated: UnblockChoice, actor: string): void {
  const task = o.tasks.get(taskId);
  if (task.status !== 'awaiting_unblock' || task.question?.kind !== 'unblock') return;
  const choice = { ...restated, label: restated.label.slice(0, 100) };
  if (task.question.choices.some((existing) => existing.label === choice.label)) return;
  o.tasks.update(taskId, { question: { ...task.question, choices: [choice, ...task.question.choices].slice(0, 10) } }, actor);
}

/**
 * The person's decision, as the speaker restated it from their message (unblockAnswerPrompt) and
 * the card already offered: applied the way a click on that choice is, so the stuck run goes on
 * instead of a second task starting beside it. A stale question (the run moved meanwhile) or a
 * refused choice leaves the card as it is; the speaker's reply already told the person what it understood.
 */
export function answerStuckFromChat(o: ChatService, taskId: string, choice: UnblockChoice, why: string, actor: string): boolean {
  const task = o.tasks.get(taskId);
  const question = task.question;
  if (task.status !== 'awaiting_unblock' || question?.kind !== 'unblock' || !question.recovery || !question.workItemId) return false;
  if (!o.d.orchestrator.recoveryReferenceCurrent(question.recovery)) return false;
  try {
    continueStuck(o, taskId, { ...choice, label: choice.label.slice(0, 100) }, null, actor, why);
    return true;
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return false;
  }
}

export function unblock(o: ChatService, taskId: string, choice: number | 'retry' | 'stop' | 'more_runs' | { instruction: string; label?: string }, actor: string, options: { expectedRecovery?: RecoveryBinding; requireReference?: boolean } = {}): ChatTask {
  const task = o.tasks.get(taskId);
  const question = task.question;
  if (task.status !== 'awaiting_unblock' || question?.kind !== 'unblock') throw new DomainError('conflict', m.srv_chat_task_not_stuck());
  if (options.expectedRecovery && !question.recovery) throw new DomainError('conflict', m.srv_chat_recovery_changed());
  if (question.recovery && ((options.requireReference && !options.expectedRecovery)
    || (options.expectedRecovery && JSON.stringify(options.expectedRecovery) !== JSON.stringify(question.recovery))
    || !o.d.orchestrator.recoveryReferenceCurrent(question.recovery))) throw new DomainError('conflict', m.srv_chat_recovery_changed());
  if (choice === 'stop') {
    if (task.settings.backlogCoordination) o.backlogSelection.cancel(task.projectId);
    o.tasks.update(taskId, { status: 'cancelled', question: null }, actor);
    note(o, task, { kind: 'unblock_stopped', title: question.title }, actor);
    return o.tasks.get(taskId);
  }
  if (question.waitingForAgentId) {
    resumeFoundationTasks(o);
    return o.tasks.get(taskId);
  }
  if (question.machineReason?.kind === 'budget_used' && typeof choice === 'number') throw new DomainError('validation_error', m.srv_chat_task_unblock_choice());
  if (!question.workItemId) {
    const budgetWait = question.machineReason?.kind === 'budget_used';
    const held = question.held;
    const heldCoordination = budgetWait && held?.decisionEventId === undefined && held?.current.stage === 'business'
      && held.current.workItemId === task.settings.dynamicRootItemId;
    if ((!question.resumePlanning && !heldCoordination) || (choice === 'more_runs' ? !budgetWait : choice !== 'retry' || budgetWait)) throw new DomainError('validation_error', m.srv_chat_task_unblock_choice());
    requireTaskStepStopped(o, task);
    // A repaired staffing/process prerequisite may resume, but never repairs or refills accounting.
    const allowance = taskBudget(o.d.db, task.id);
    if (!o.mayDecide(o.bindProjectLead(task))) throw new DomainError('conflict', m.srv_chat_recovery_changed());
    // The person's restart leaves the planning its original allowance again.
    if (choice === 'more_runs' && allowance) transaction(o.d.db, () => {
      restartLeadExecutions(o.d.db, o.d.events, task.id, allowance.originalLimit, actor);
      const renewed = taskBudget(o.d.db, task.id)!;
      if (task.settings.dynamicRootItemId) o.d.workItems.raiseDynamicAllowance(task.settings.dynamicRootItemId, renewed.originalLimit + renewed.granted, actor);
    });
    continueStuck(o, taskId, null, null, actor);
    return o.tasks.get(taskId);
  }
  if (question.businessCheck) {
    if (choice !== 0 && choice !== 1) throw new DomainError('validation_error', m.srv_chat_task_unblock_choice());
    requireTaskStepStopped(o, task);
    const root = o.d.workItems.get(question.workItemId);
    if (choice === 0) {
      if (!o.dynamicTasks.childrenDone(root)) throw new DomainError('conflict', m.srv_dynamic_hub_business_incomplete());
      transaction(o.d.db, () => {
        o.d.workItems.addEvidence(root.id, root.acceptance.flatMap((outcome, criterion) => {
          const proof = { criterion, ref: m.srv_dynamic_hub_business_person_proof({ outcome }), runId: null, by: actor };
          // The actual person can perform the epic's independent business review. Preserve
          // both audit kinds, honestly attributed to that person, without waiving other checks.
          const reviewed = root.type === 'epic' && root.dynamicContract?.rootItemId === root.id && root.acceptanceChecks?.[criterion]?.some((check) => check.kind === 'review');
          return [{ ...proof, kind: 'person' as const }, ...(reviewed ? [{ ...proof, kind: 'review' as const }] : [])];
        }), actor);
        o.d.workItems.updateDynamicState(root.id, { business: { ...dynamicBusiness(root), status: 'approved' } }, actor);
        o.finishDynamicRoot(root.id, actor);
        o.tasks.update(task.id, { status: 'running', question: null }, actor);
        o.d.events.append({ projectId: root.projectId, type: 'dynamic.business_checked', payload: { workItemId: root.id, outcome: 'person_approved' }, actor });
      });
      o.track(o.workDone(task.id));
    } else {
      o.d.workItems.updateDynamicState(root.id, { business: { ...dynamicBusiness(root), status: 'blocked', summary: m.srv_dynamic_hub_business_incomplete() } }, actor);
    }
    return o.tasks.get(taskId);
  }
  // The person's restart exists only on a card for a used-up budget; a retry never raises the allowance.
  if (choice === 'more_runs') {
    if (question.machineReason?.kind !== 'budget_used') throw new DomainError('validation_error', m.srv_chat_task_unblock_choice());
    const run = o.d.orchestrator.restartBudget(question.workItemId, actor);
    // The budget itself stopped the run: it goes on. A round the allowance stopped goes on where it stood (resumeHeld).
    // Anything else that stopped it gets its recovery round, now with runs for it.
    if (run.blockedDetail?.code === 'budget_used') continueStuck(o, taskId, null, null, actor, question.why ?? '');
    else if (!question.held || !resumeHeld(o, task, question.held, actor)) {
      o.tasks.update(taskId, { status: 'running', question: null }, actor);
      o.track(startUnblock(o, taskId, question.workItemId, run.blockedReason ?? '', run.blockedDetail, actor));
    }
    return o.tasks.get(taskId);
  }
  const custom = typeof choice === 'object' && choice !== null && 'instruction' in choice ? choice.instruction.trim() : null;
  if (custom !== null && !custom) throw new DomainError('validation_error', m.srv_chat_task_unblock_choice());
  // A card's own way names itself in the person's language; a typed instruction is its own label.
  const customLabel = typeof choice === 'object' && choice !== null ? choice.label?.trim() : undefined;
  const picked = custom ? { label: (customLabel || custom).slice(0, 100), instruction: custom } : choice === 'retry' ? null : typeof choice === 'number' ? question.choices[choice] : undefined;
  if (picked === undefined) throw new DomainError('validation_error', m.srv_chat_task_unblock_choice());
  if (picked?.kind === 'consult_existing') {
    requestRecoveryConsult(o, task, question.workItemId, picked, actor);
    return o.tasks.get(taskId);
  }
  continueStuck(o, taskId, picked, null, actor, question.why ?? '');
  return o.tasks.get(taskId);
}

/**
 * The Agent Hub menu item's counts: conversations with a task that waits for the person (red),
 * and the others an agent works in (blue).
 */
export function activity(o: ChatService, projectId: string): { waiting: number; working: number } {
  const rows = o.d.db.prepare(`SELECT ${ACTIVITY_COLUMNS} FROM chat_conversations c WHERE c.project_id = ?`).all(projectId) as Array<{ waiting: number; working: number }>;
  return {
    waiting: rows.filter((r) => r.waiting).length,
    working: rows.filter((r) => !r.waiting && r.working).length,
  };
}

/** The rounds of the conversation's stuck work items that waited for it to be free. */
export function resumeUnblocks(o: ChatService, conversationId: string): void {
  if (!o.d.db.isOpen) return;
  const rows = o.d.db.prepare("SELECT id FROM chat_tasks WHERE conversation_id = ? AND status = 'unblocking'").all(conversationId) as Array<{ id: string }>;
  for (const { id } of rows) o.track(advanceUnblock(o, id, 'system'));
}

/** The person gets a notice: a task waits for them to unstick it, start it or merge it. */
export function tellWaiting(o: ChatService, task: ChatTask, what: 'stuck' | 'start' | 'merge', title: string): void {
  o.d.notices.notify({
    type: 'needs_you',
    what,
    agent: speakerName(o, task),
    title,
    subject: { kind: 'chat', projectId: task.projectId, conversationId: task.conversationId, messageId: task.originMessageId ?? task.id },
  });
}

/**
 * Board work no Agent Hub task holds has no speaker to recover it: its stop is the person's, told once in the notices
 * (a toast and the bell) instead of a card in the Hub. A wait that lifts by itself, or that has its own notice, is not told.
 */
export function tellBoardStuck(o: ChatService, event: StoredEvent, workItemId: string): void {
  const detail = (event.payload.detail as BlockDetail | undefined) ?? null;
  if (resumesByItself(detail, String(event.payload.reason ?? '')) || detail?.code === 'no_engine' || typeof event.payload.runId !== 'string') return;
  const item = o.d.workItems.get(workItemId);
  const lead = item.preferredLeadAgentId ? o.d.agents.get(item.preferredLeadAgentId).name : 'Orqestria';
  o.d.notices.notify({ type: 'needs_you', what: 'stuck', agent: lead, title: item.title,
    subject: { kind: 'run', projectId: item.projectId, runId: event.payload.runId, workItemId, title: item.title } });
}

export function speakerName(o: ChatService, task: ChatTask): string {
  return task.speakerAgentId ? o.d.agents.get(task.speakerAgentId).name : 'Cortex';
}

/**
 * A line about the task's progress in its conversation (Orqestria, not a speaker): its kind and
 * fields for the UI, its English as the content for everyone else. Returns its message id; null
 * when the conversation is gone.
 */
/** That a seat ran on another CLI is said once while it stays so: the same agent, CLI and skipped engines again is no news. */
export function engineNote(o: ChatService, task: ChatTask, skipped: Extract<TaskNote, { kind: 'engine_skipped' }>, actor: string): void {
  const key = (value: Extract<TaskNote, { kind: 'engine_skipped' }>) => JSON.stringify([value.ranOn, value.skipped.map((s) => `${s.provider}:${s.state}`).sort()]);
  const last = o.d.db.prepare(`SELECT note FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') = 'engine_skipped'
      AND json_extract(note, '$.agent') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(task.id, skipped.agent) as { note: string } | undefined;
  if (last && key(JSON.parse(last.note) as typeof skipped) === key(skipped)) return;
  note(o, task, skipped, actor);
}

export function note(o: ChatService, task: ChatTask, note: TaskNote, actor: string, attachmentIds: string[] = []): string | null {
  if (!o.d.db.isOpen) return null;
  const exists = o.d.db.prepare('SELECT 1 FROM chat_conversations WHERE id = ?').get(task.conversationId);
  if (!exists) return null;
  const timestamp = now();
  const id = randomUUID();
  transaction(o.d.db, () => {
    o.d.db.prepare(`
        INSERT INTO chat_messages (id, conversation_id, role, author, agent_id, content, status, kind, note, task_id, created_at, completed_at)
        VALUES (?, ?, 'assistant', 'Orqestria', NULL, ?, 'done', 'note', ?, ?, ?, ?)`)
      .run(id, task.conversationId, noteContent(note), JSON.stringify(note), task.id, timestamp, timestamp);
    o.d.attachments.link(attachmentIds, 'chat_message', id);
    o.d.db.prepare('UPDATE chat_conversations SET updated_at = ? WHERE id = ?').run(timestamp, task.conversationId);
    o.d.events.append({ projectId: task.projectId, type: 'chat.note', payload: { conversationId: task.conversationId, taskId: task.id }, actor });
  });
  return id;
}
