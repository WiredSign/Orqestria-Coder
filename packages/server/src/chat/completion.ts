/**
 * A task's way to done (ChatService): following its runs' events, the dynamic business check, the completion gate, merging its branches, the hand-off and go-live notes. The class keeps a one-line delegate for each method others call.
 */
import { type LocalizedString, m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import { createHash } from 'node:crypto';
import type { Agent } from '../agents.ts';
import { type BlockDetail, itemOpenPoints } from '../blockReasons.ts';
import { boardOptions } from '../boardSettings.ts';
import { type ChatService, CLEANUP_RETRY_MS } from '../chat.ts';
import { autonomyRule, LANGUAGE_RULE } from '../chatFrame.ts';
import { type ChatTask, doneSummary, type MergeProblem, noteContent, type NoteScreen, riskyInstruction, RUNTIME_ACTOR, type TaskMachineReason, taskMachineReasonText, type TaskNote, type TaskSpecPart, uncoveredAcceptance } from '../chatTasks.ts';
import { now, transaction } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { StoredEvent } from '../events.ts';
import { executionPolicyBlock } from '../executionPolicy.ts';
import { git } from '../git.ts';
import { GitAttribution } from '../gitAttribution.ts';
import type { GoLiveNote } from '../golive/service.ts';
import { type HandoffCriterion, type HandoffEnd, handoffLive, type HandoffLive, handoffNote, type NoteWithFiles, type TaskHandoff } from '../handoff.ts';
import { requirementsHash } from '../knowledge.ts';
import { withBaseLocale } from '../locale.ts';
import type { Attempt, Run } from '../orchestrator.ts';
import { type Project, projectBranches, projectPause } from '../projects.ts';
import { roadmapTaskFingerprint } from '../roadmap/agentMcp.ts';
import { computeProgress } from '../roadmap/progress.ts';
import { servedParts } from '../roadmap/runPrompt.ts';
import { recoveryState } from '../runRecovery.ts';
import { commandLine, testsOf } from '../testCommand.ts';
import { isAllowanceId } from '../workflow/allowances.ts';
import { AGENT_PROOF_RULE, type BusinessDecision, dynamicBusiness, dynamicMemberIds } from '../workflow/dynamicTasks.ts';
import { childRoleReviews, evidenceGaps, type PreviewCompletionEvidence, previewCompletionSatisfied } from '../workflow/evidence.ts';
import { data, projectGoalsBlock, selfReferenceRule } from '../workflow/prompts.ts';
import { assumedHubDecisions } from '../workflow/reviewDecisions.ts';
import { resolveStep } from '../workflow/steps.ts';
import { PHASES } from '../workflow/templates.ts';
import type { WorkItem } from '../workItems.ts';
import { landFinishedParts } from './openMerges.ts';
import { advanceUnblock, agentName, budgetReason, engineNote, nextStuck, note as noteOf, speakerName as speakerNameOf, startUnblock, tellBoardStuck, tellWaiting, unblockNeedsPerson } from './unblock.ts';

/** Run events of a task's work items, and the images made in its steps, as notes in its conversation. */
export function onEvent(o: ChatService, event: StoredEvent): void {
  // Only the owning server keeps the lead's memory: a one-off command's runtime must not write it.
  if (o.recovered) o.leadMemory.observe(event);
  if (o.recovered && event.type === 'agent.updated' && typeof event.payload.agentId === 'string') {
    // Reconstruct that agent's parked jobs with its current engine choices. Do not release
    // another agent's wait or change any manually paused provider.
    o.resumeWaitingReplies(undefined, { ready: true, agentId: event.payload.agentId });
  }
  if (event.projectId && (event.type === 'roadmap.moodboard_design_saved' || (event.type === 'roadmap.moodboard_design_decided' && event.payload.decision === 'accept'))) {
    o.resumeDesignChoices(event.projectId);
  }
  if (event.type === 'plan.applied' && typeof event.payload.workItemId === 'string') {
    const task = o.tasks.forWorkItem(event.payload.workItemId);
    if (task?.settings.backlogCoordination && task.spec) {
      // Existing reviewed planning creates these members; no new start authority or allowance.
      const children = o.d.workItems.children(event.payload.workItemId);
      const ids = [...new Set([...task.workItemIds, ...children.map(child=>child.id)])];
      const parts = ids.map(id=>o.d.workItems.get(id)).filter(item=>item.type !== 'epic').map((item): TaskSpecPart => ({
        title:item.title,description:item.description,acceptance:item.acceptance,acceptanceChecks:item.acceptanceChecks,
        lead:item.preferredLeadAgentId ? {agent:agentName(o, item.preferredLeadAgentId)} : null,
        reviewers:item.manualReviewerIds.map(id=>({agent:agentName(o, id)})),dependsOn:[],workflow:item.template,weight:item.runPolicy.weight,skillIds:item.runPolicy.skillIds,
      }));
      o.tasks.update(task.id, { workItemIds:ids, spec:{...task.spec,subtasks:parts} }, event.actor);
    }
  }
  if (event.type === 'recovery.wait_ended') {
    const workItemId = String(event.payload.workItemId);
    const task = o.tasks.forWorkItem(workItemId);
    if (task) {
      const dependency = event.payload.reason === 'dependency_stuck' && typeof event.payload.dependency === 'string' ? o.d.workItems.get(event.payload.dependency) : null;
      const machineReason: TaskMachineReason = budgetReason(o, o.d.workItems.get(workItemId), o.d.orchestrator.latestRun(workItemId))
        ?? (dependency ? { kind: 'recovery_dependency_stuck', title: dependency.title, ...(event.payload.unmerged === true ? { unmerged: true } : {}) } : { kind: event.payload.reason === 'changed' ? 'recovery_changed' : 'recovery_wait_expired' });
      unblockNeedsPerson(o, task.id, { choices: [], serious: true, why: taskMachineReasonText(machineReason) }, 'system', { workItemId, machineReason });
    }
    return;
  }
  if (event.type === 'project.lead_changed' && event.projectId) {
    o.backlogSelection.cancel(event.projectId);
    o.reconcileProjectLead(event.projectId);
  }
  if (event.type === 'work_item.updated' && typeof event.payload.workItemId === 'string') {
    const task = o.tasks.forWorkItem(event.payload.workItemId);
    if (task?.status === 'done') o.supervisionChangedTasks.add(task.id);
  }
  // An integration from the board may complete a merge the task's own merge could not (reconcileCompletion).
  if (['agent.project_activated', 'agent.updated', 'project.lead_changed', 'project.board_settings_changed', 'work_item.created', 'chat.task_updated', 'chat.message_completed', 'run.completed', 'run.blocked', 'run.restart_failed', 'run.restart_skipped', 'work_item.updated', 'work_item.state_changed'].includes(event.type) || event.type.startsWith('integration.') || event.type.startsWith('provider.')) o.scheduleSupervision();
  if (event.type === 'integration.completed' && event.projectId && typeof event.payload.workItemId === 'string') {
    const mergedWorkItemId = event.payload.workItemId;
    const mergedProjectId = event.projectId;
    const integrationId = typeof event.payload.integrationId === 'string' ? event.payload.integrationId : null;
    const mergeSha = typeof event.payload.mergeSha === 'string' ? event.payload.mergeSha : null;
    o.track(
      o.trajectorySkills
        .afterIntegration({ projectId: mergedProjectId, workItemId: mergedWorkItemId, integrationId, mergeSha })
        .catch((error) => console.error('trajectory skill distillation failed', error)), // i18n-ignore: log line
    );
  }
  const workItemId = event.payload.workItemId;
  if (event.type === 'review.insights' && typeof workItemId === 'string') {
    setImmediate(() => withBaseLocale(() => {
      try {
        reviewInsights(o, event, workItemId);
      } catch {
        // An insight that cannot be passed on does not stop the run.
      }
    }));
    return;
  }
  if (typeof workItemId !== 'string' || !['execution.engine_skipped', 'phase_attempt.block_skipped', 'run.started', 'run.blocked', 'run.resumed', 'run.restarted', 'run.restart_failed', 'run.restart_skipped', 'run.completed', 'preview.finished', 'tests.finished', 'images.generated', 'design.reference_found', 'design.directions_compared', 'authority.allowance_used'].includes(event.type)) return;
  // The notes are stored, so they are written in English whichever request led to the event.
  setImmediate(() => withBaseLocale(() => {
    try {
      followRun(o, event, workItemId);
    } catch {
      // A note that cannot be written does not stop the run.
    }
  }));
}

/** A host receipt can explicitly say that verification did not require a screen.
 * Missing legacy metadata or a capture failure must keep the warning visible. */
function screenFreePreview(o: ChatService, payload: Record<string, unknown>): boolean {
  return payload.screensRequired === false && payload.error == null && payload.failed === 0;
}

function followRun(o: ChatService, event: StoredEvent, workItemId: string): void {
  if (!o.d.db.isOpen) return;
  // An allowance's use names its task: a Dynamic lead task may hold the item only through its root (leadTaskForWorkItem).
  const named = event.type === 'authority.allowance_used' && typeof event.payload.taskId === 'string'
    && o.d.db.prepare('SELECT 1 FROM chat_tasks WHERE id = ?').get(event.payload.taskId) ? o.tasks.get(event.payload.taskId) : null;
  let task = named ?? o.tasks.forWorkItem(workItemId);
  // A person resumed on the board the work of a task stopped by Stop or the power switch: the task goes on with it.
  if (task && event.type === 'run.resumed' && task.status === 'cancelled' && !['system', 'orchestrator', 'scheduler'].includes(event.actor)) {
    task = o.tasks.update(task.id, { status: 'running', question: null }, event.actor);
    noteOf(o, task, { kind: 'task_continued' }, event.actor);
    o.supervisionChangedTasks.add(task.id);
  }
  if (!task && event.type === 'run.blocked') return tellBoardStuck(o, event, workItemId);
  if (!task || !['created', 'awaiting_start', 'running', 'unblocking', 'awaiting_unblock'].includes(task.status)) return;
  const item = o.d.workItems.get(workItemId);
  const name = (id: string | null) => (id ? o.d.agents.get(id).name : null);
  if (event.type === 'run.started') {
    if (task.status === 'created' || task.status === 'awaiting_start') o.tasks.update(task.id, { status: 'running', question: null }, 'orchestrator');
    const reviewers = item.manualReviewerIds.map(name).filter((n): n is string => Boolean(n));
    noteOf(o, task, { kind: 'started', title: item.title, lead: name(item.preferredLeadAgentId), reviewers }, 'orchestrator');
  } else if (event.type === 'authority.allowance_used') {
    // The owner's allowance that let the project lead go on by itself (workflow/allowances.ts), as the hub shows it.
    const allowance = event.payload.allowance;
    if (isAllowanceId(allowance)) noteOf(o, task, { kind: 'allowance_used', title: item.title, allowance, label: String(event.payload.label ?? '') }, 'orchestrator');
  } else if (event.type === 'run.blocked') {
    const block = (event.payload.detail as BlockDetail | undefined) ?? null;
    const reason = String(event.payload.reason ?? '');
    noteOf(o, task, { kind: 'blocked', title: item.title, reason, block }, 'orchestrator');
    o.blocked(task, item, reason, block, 'orchestrator');
  } else if (event.type === 'run.restart_failed' || event.type === 'run.restart_skipped') {
    const run = o.d.orchestrator.latestRun(workItemId);
    if (run) o.blocked(task, item, run.blockedReason ?? '', run.blockedDetail, 'orchestrator', { noRestart: true });
  } else if (event.type === 'execution.engine_skipped') {
    const skipped = Array.isArray(event.payload.skipped) ? event.payload.skipped as Array<{ provider: ProviderId; state: string }> : [];
    if (skipped.length) engineNote(o, task, { kind: 'engine_skipped', agent: String(event.payload.agentName ?? ''), skipped, ranOn: String(event.payload.ranOn ?? '') as ProviderId }, 'orchestrator');
  } else if (event.type === 'phase_attempt.block_skipped') {
    // A structured block an agent could not write twice (orchestrator.ts retryBlock): the work goes on without it.
    noteOf(o, task, { kind: 'block_skipped', title: item.title, agent: String(event.payload.agentName ?? ''), block: String(event.payload.block ?? '') }, 'orchestrator');
  } else if (event.type === 'run.resumed') {
    // A person resumed the stuck work item on the board: its round or question is over.
    const current = task.unblock.current?.workItemId ?? (task.question?.kind === 'unblock' ? task.question.workItemId : null);
    if (current === workItemId && (task.status === 'unblocking' || task.status === 'awaiting_unblock')) {
      o.tasks.update(task.id, { status: 'running', question: null, unblock: { ...task.unblock, current: null } }, 'orchestrator');
      o.track(Promise.resolve().then(() => nextStuck(o, task.id, 'orchestrator')));
    }
    // Only a run the conversation last saw blocked says it goes on: a run goes on after an approval and
    // after a restart too, which say enough themselves.
    const last = o.d.db.prepare("SELECT note FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.title') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(task.id, item.title) as { note: string } | undefined;
    if (last && (JSON.parse(last.note) as TaskNote).kind === 'blocked') noteOf(o, task, { kind: 'resumed', title: item.title }, 'orchestrator');
  } else if (event.type === 'run.restarted') {
    noteOf(o, task, { kind: 'restarted', title: item.title, restart: Number(event.payload.restart), of: Number(event.payload.of) }, 'orchestrator');
  } else if (event.type === 'preview.finished') {
    // The Preview phase's pictures, shown in the chat under the note.
    if (event.payload.skipped) return;
    const artifactId = String(event.payload.artifactId);
    const files = o.d.attachments.forOwner('preview', artifactId);
    const failed = Number(event.payload.failed) || 0;
    // The look before the reviews posts only what it sent back (earlyLook.ts); the Preview at the end shows the pictures.
    const early = event.payload.moment === 'early';
    if (!early && files.length) {
      const screens = previewScreens(o, artifactId);
      noteOf(o, task, { kind: 'screenshots', title: item.title, count: files.length, failed, decision: event.payload.moment === 'decision', ...(screens.length ? { screens } : {}) }, 'orchestrator', files.map((f) => f.id));
    } else if (!early && !screenFreePreview(o, event.payload)) {
      const error = event.payload.error == null ? null : String(event.payload.error);
      noteOf(o, task, { kind: 'no_screenshots', title: item.title, error }, 'orchestrator');
    }
    // What the try-out found, when it sent the work back or the whole app failed (tryout.ts).
    const text = (value: unknown) => (typeof value === 'string' ? value : '');
    if (event.payload.verdict === 'sent_back' && event.payload.cause === 'start') {
      noteOf(o, task, { kind: 'tryout', title: item.title, result: 'sent_back_start', step: text(event.payload.step) }, 'orchestrator');
    } else if (event.payload.verdict === 'sent_back') {
      const status = typeof event.payload.status === 'number' ? event.payload.status : null;
      noteOf(o, task, { kind: 'tryout', title: item.title, result: 'sent_back_screen', screen: text(event.payload.screen), status, ...(event.payload.layout === true ? { layout: true as const } : {}), ...(event.payload.content === true ? { content: true as const } : {}) }, 'orchestrator');
    } else if (event.payload.verdict === 'app_failing') {
      noteOf(o, task, { kind: 'tryout', title: item.title, result: 'app_failing' }, 'orchestrator');
    }
  } else if (event.type === 'tests.finished' && event.payload.retrying !== true) {
    // A check that timed out under load and runs once more is not its result yet (orchestrator.ts runTests).
    const { result, command } = testsOf(event.payload);
    noteOf(o, task, { kind: 'tests', title: item.title, result, command: command && commandLine(command) }, 'orchestrator');
  } else if (event.type === 'images.generated') {
    // The pictures an agent made in a step, shown in the chat under the note, as the screenshots are.
    const ids = (event.payload.attachmentIds as string[] | undefined) ?? [];
    if (ids.length) noteOf(o, task, { kind: 'images', title: item.title, count: ids.length, agent: String(event.payload.agentName) }, 'orchestrator', ids);
  } else if (event.type === 'design.reference_found') {
    const { title, sourceUrl, attachmentId, agentId } = event.payload as { title: string; sourceUrl: string | null; attachmentId: string | null; agentId: string };
    noteOf(o, task, { kind: 'design_reference', title: item.title, agent: agentName(o, agentId), reference: title, url: sourceUrl }, 'orchestrator', attachmentId ? [attachmentId] : []);
  } else if (event.type === 'design.directions_compared') {
    const { agentId, names, winner, again, attachmentIds } = event.payload as { agentId: string; names: string[]; winner: string | null; again: boolean; attachmentIds: string[] };
    noteOf(o, task, { kind: 'design_directions', title: item.title, agent: agentName(o, agentId), names, winner, again }, 'orchestrator', attachmentIds);
  } else if (event.type === 'run.completed') {
    const leaves = task.workItemIds.map((id) => o.d.workItems.get(id)).filter((i) => i.type !== 'epic');
    // What the part was for and what is still open, from the plan: no model is asked.
    const left = leaves.filter((i) => i.id !== item.id && i.state !== 'done').map((i) => i.title);
    noteOf(o, task, { kind: 'done', title: item.title, did: doneSummary(item.description), left }, 'orchestrator');
    if (leaves.every((i) => i.state === 'done')) o.track(o.workDone(task.id));
    else {
      o.settleParked(task.id, 'orchestrator');
      o.track(mergeFinished(o, task.id, item.id));
    }
  }
}

/**
 * What a review found the plan did not consider (an insight finding) becomes a Roadmap idea
 * proposal: under a note in the task's conversation, where the person and the project lead take
 * it as an idea or dismiss it, or in the Roadmap's proposals for work outside a Hub task.
 */
function reviewInsights(o: ChatService, event: StoredEvent, workItemId: string): void {
  if (!o.d.db.isOpen || !o.d.roadmap) return;
  const item = o.d.workItems.get(workItemId);
  const known = o.d.roadmap.knownIdeaTitles(item.projectId);
  const raw = (event.payload.insights as Array<{ location: string; evidence: string; fix: string }> | undefined) ?? [];
  const ideas = raw.map((insight) => {
    const text = (insight.fix || insight.evidence).trim();
    return {
      title: (/^[\s\S]*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text).trim(),
      anchorItemId: null,
      description: [insight.fix.trim(), insight.location.trim()].filter(Boolean).join('\n\n'),
      reason: insight.evidence.trim(),
    };
  }).filter((idea) => idea.title && !known.has(idea.title.toLowerCase()));
  if (!ideas.length) return;
  const task = o.tasks.forWorkItem(workItemId);
  const live = task && ['running', 'unblocking', 'awaiting_unblock'].includes(task.status);
  const messageId = live ? noteOf(o, task, { kind: 'review_insights', title: item.title, count: ideas.length }, event.actor) : null;
  o.d.roadmap.proposeIdeas(item.projectId, ideas, { chatMessageId: messageId, actor: event.actor });
}

/** Distinct screens photographed in a preview report, in position order. */
function previewScreens(o: ChatService, artifactId: string): NoteScreen[] {
  const rows = o.d.db.prepare('SELECT title, path FROM preview_shots WHERE artifact_id = ? ORDER BY position').all(artifactId) as Array<{ title: string; path: string }>;
  const seen = new Set<string>();
  const out: NoteScreen[] = [];
  for (const row of rows) {
    const key = `${row.title}\n${row.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ title: row.title, path: row.path });
    }
  }
  return out;
}

/** Once all frozen children are proven, start the existing read-only task-step machinery once. */
export async function checkDynamicBusiness(o: ChatService, workItemId: string, actor: string): Promise<boolean> {
  const root = o.dynamicTasks.root(workItemId);
  if (!root || root.type !== 'epic') return false;
  if (projectPause(o.d.projects.get(root.projectId))) return true;
  const found = o.tasks.forWorkItem(root.id);
  if (!found) return false;
  const task = o.bindProjectLead(found);
  const business = dynamicBusiness(root);
  if (business?.status === 'approved') { o.finishDynamicRoot(root.id, actor); return false; }
  if (!o.dynamicTasks.childrenDone(root)) return false;
  if (business?.status === 'followup' && business.followupId) {
    const followup = o.d.workItems.get(business.followupId);
    const criterion = Number(followup.dynamicState.servesCriterion);
    const run = o.d.orchestrator.latestRun(followup.id);
    const review = followup.evidence.findLast((entry) => entry.kind === 'review' && entry.criterion === 0 && entry.runId === run?.id);
    if (!review) { businessNeedsPerson(o, task, root.id, business.summary ?? m.srv_dynamic_hub_business_incomplete(), actor); return true; }
    transaction(o.d.db, () => {
      o.d.workItems.addEvidence(root.id, [{ ...review, criterion, runId: null }], actor);
      if (businessPersonMissing(o, o.d.workItems.get(root.id))) return businessNeedsPerson(o, task, root.id, business.summary ?? m.srv_dynamic_hub_business_incomplete(), actor);
      if (!evidenceGaps(o.d.workItems.get(root.id), null).length) {
        o.d.workItems.updateDynamicState(root.id, { business: { ...business, status: 'approved' } }, actor);
        o.finishDynamicRoot(root.id, actor);
      }
    });
    return dynamicBusiness(o.d.workItems.get(root.id))?.status !== 'approved';
  }
  if (business?.status !== 'pending' || task.status !== 'running' || o.busy(task.conversationId)) return true;
  if (!o.mayDecide(task)) { businessNeedsPerson(o, task, root.id, m.srv_chat_project_lead_disabled(), actor); return true; }
  transaction(o.d.db, () => {
    o.d.workItems.updateDynamicState(root.id, { business: { ...business, status: 'running' } }, actor);
    o.tasks.update(task.id, { status: 'unblocking', unblock: { ...task.unblock, current: { workItemId: root.id, stage: 'business', ask: [], next: 0, reason: m.srv_dynamic_hub_business_waiting() } } }, actor);
  });
  await advanceUnblock(o, task.id, actor);
  return true;
}

export function businessPrompt(o: ChatService, project: Project, agent: Agent | null, task: ChatTask, instruction: string): string {
  const root = o.d.workItems.get(task.settings.dynamicRootItemId!);
  const children = dynamicMemberIds(root).map((id) => o.d.workItems.get(id));
  const roadmapIds = new Set(o.d.roadmap?.links(project.id).filter((link) => task.workItemIds.includes(link.workItemId)).map((link) => link.itemId) ?? []);
  const roadmap = o.d.roadmap?.items(project.id).filter((item) => roadmapIds.has(item.id)) ?? [];
  return [
    `You are ${agent?.name ?? 'Cortex'}, the designated project coordinator. You run read-only.`, selfReferenceRule(agent?.name ?? 'Cortex'), LANGUAGE_RULE, executionPolicyBlock(), autonomyRule(task.autonomy), instruction,
    'Check the existing agreed business outcomes once. Do not invent goals, acceptance criteria, scope or new permissions. Review the actual children and evidence; a claim without evidence is not completion. In approval or auto mode decide whether the person must check; in autonomous mode judge from the evidence. New scope, expense, security/access or data-loss decisions always belong to the person.',
    `Orqestria merges the work into the default branch only after this check approves it, so judge the children's work on their branches and evidence; that it is not on ${project.defaultBranch} yet is neither a gap nor a remaining step, and your summary must not say it is.`,
    ...projectGoalsBlock(o.projectGoals(project.id)),
    ...(dynamicBusiness(root)?.handedBack ? [data('YOUR PREVIOUS HANDOVER TO THE PERSON', dynamicBusiness(root)!.handedBack!),
      'Nothing in that reason is the owner\'s call (money, access, policy, data, privacy or scope), so as the Autonomous project lead you decide it: return approved with proof for every outcome, or missing with one followup. Work not yet on the default branch and open questions recorded for a later step are not missing outcomes. Return person only for a decision that is the owner\'s, and name it in ownerField.'] : []),
    data('ORIGINAL BUSINESS OUTCOMES', JSON.stringify(root.dynamicState.originalAcceptance ?? root.acceptance)),
    data('PLANNED BUSINESS CHECKS', JSON.stringify(root.acceptanceChecks)),
    data('SERVED ROADMAP ITEMS', JSON.stringify(roadmap)),
    data('CHILDREN AND EVIDENCE', JSON.stringify(children.map((item) => ({ id: item.id, title: item.title, acceptance: item.acceptance, acceptanceChecks: item.acceptanceChecks, evidence: item.evidence, openPoints: itemOpenPoints(o.d.db, item.id).map(({ gate, lines }) => ({ gate, lines })), run: o.d.orchestrator.latestRun(item.id)?.id })))),
    'A child\'s openPoints are what it ended without proving. Look at the work itself for each: give proof you found there, or treat the outcome it belongs to as missing. An open point is never proof.',
    `Remaining original aggregate execution allowance: ${o.dynamicTasks.remaining(root)}. Reserve remaining: ${root.dynamicContract!.reserveLimit - (root.dynamicState.reserveItemIds as string[]).length}.`,
    AGENT_PROOF_RULE,
    'Reply with a short summary for the person and exactly one orqestria-business-check JSON block: {"verdict":"approved|missing|person","summary":"What is proven or missing","criteria":[{"criterion":0,"proof":"Concrete existing child evidence proving this outcome"}],"followup":{"title":"Only the missing agreed result","description":"Specific missing work","servesCriterion":0},"ownerField":"money|publish|live_data|privacy|legal|access|scope|direction|asked","askedQuote":"with asked only: the words the person wrote saying so, copied exactly"}. The criteria use zero-based indexes from ORIGINAL BUSINESS OUTCOMES. Approved requires proof for every original criterion. Missing may name only one followup for one existing criterion, from the original reserve; omit followup for other verdicts. ownerField goes only with person: the owner\'s field the decision belongs to, or asked when the person said they want to check it. Never approve an outcome that is missing.',
  ].join('\n\n');
}

/** The business result closes the existing epic and releases its dependents through the engine. */
export function finishDynamicRoot(o: ChatService, rootId: string, actor: string): void {
  transaction(o.d.db, () => {
    let root = o.d.workItems.get(rootId);
    // An approved business check of an epic whose children are all done and proven stands in for the epic-level
    // test and preview its checks ask for: no run at epic level takes either (ugyfelkapu-letolto, 2026-11-05).
    if (root.type === 'epic' && dynamicBusiness(root)?.status === 'approved' && o.dynamicTasks.childrenDone(root)) {
      // A criterion that names several experts: the lead's business check is one of them, the parts' reviews the rest.
      const carried = childRoleReviews(root, o.d.workItems.children(root.id));
      if (carried.length) o.d.workItems.addEvidence(root.id, carried, actor);
      o.d.workItems.standInReviews(root.id, null, ['test', 'preview'], actor, ['person', 'review']);
      root = o.d.workItems.get(rootId);
    }
    if (root.type !== 'epic' || root.state === 'done' || dynamicBusiness(root)?.status !== 'approved' || !o.dynamicTasks.childrenDone(root) || evidenceGaps(root, null).length) return;
    if (!['backlog', 'ready', 'running', 'validating'].includes(root.state)) return;
    const options = { actor, reason: dynamicBusiness(root)?.summary ?? m.srv_dynamic_hub_business_yes() };
    if (root.state === 'backlog') root = o.d.workItems.transition(root.id, 'ready', options);
    if (root.state === 'ready') root = o.d.workItems.transition(root.id, 'running', options);
    if (root.state === 'running') root = o.d.workItems.transition(root.id, 'validating', options);
    if (root.state === 'validating') o.d.workItems.transition(root.id, 'done', options);
    o.d.orchestrator.itemFinished(root.id);
  });
}

function businessPersonMissing(o: ChatService, root: WorkItem): boolean {
  return root.acceptance.some((_, criterion) => root.acceptanceChecks?.[criterion]?.some((check) => check.kind === 'person')
    && !root.evidence.some((entry) => entry.kind === 'person' && entry.runId === null && !entry.invalidatedByAttempt && (entry.criterion === null || entry.criterion === criterion)));
}

export function businessNeedsPerson(o: ChatService, task: ChatTask, rootId: string, summary: string, actor: string): void {
  const root = o.d.workItems.get(rootId);
  o.d.workItems.updateDynamicState(rootId, { business: { ...dynamicBusiness(root), status: 'awaiting_person', summary } }, actor);
  o.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', businessCheck: true, text: m.srv_dynamic_hub_business_question(), workItemId: rootId, title: root.title, speaker: speakerNameOf(o, task), choices: [{ label: m.srv_dynamic_hub_business_yes(), instruction: m.srv_dynamic_hub_business_yes() }, { label: m.srv_dynamic_hub_business_no(), instruction: m.srv_dynamic_hub_business_no() }], serious: true, why: summary }, unblock: { ...task.unblock, current: null } }, actor);
  tellWaiting(o, task, 'stuck', root.title);
}

export function businessDone(o: ChatService, taskId: string, decision: BusinessDecision | null, messageId: string, actor: string): void {
  const task = o.tasks.get(taskId);
  const rootId = task.settings.dynamicRootItemId;
  if (!rootId || task.status !== 'unblocking' || task.unblock.current?.stage !== 'business' || !o.mayDecide(task)) return;
  const root = o.d.workItems.get(rootId);
  if (dynamicBusiness(root)?.status !== 'running' || !o.dynamicTasks.childrenDone(root)) return;
  if (decision?.verdict === 'person' && !dynamicBusiness(root)?.handedBack && o.dynamicTasks.remaining(root) >= 1 && o.leadDecides(task, decision.summary, decision.ownerField)) {
    // Nothing in the reason is the owner's: an Autonomous lead decides it within its authority, asked again once.
    o.d.workItems.updateDynamicState(root.id, { business: { ...dynamicBusiness(root)!, status: 'running', handedBack: decision.summary } }, actor);
    o.track(advanceUnblock(o, task.id, actor));
    return;
  }
  if (!decision || decision.verdict === 'person') return businessNeedsPerson(o, task, root.id, decision?.summary ?? m.srv_dynamic_hub_business_incomplete(), actor);
  const proven = new Set(decision.criteria.map((entry) => entry.criterion));
  if (decision.criteria.some((entry) => entry.criterion >= root.acceptance.length) || (decision.verdict === 'approved' && root.acceptance.some((_, index) => !proven.has(index)))) return businessNeedsPerson(o, task, root.id, m.srv_dynamic_hub_business_incomplete(), actor);
  if (decision.verdict === 'missing') {
    if (!decision.followup || !root.acceptance[decision.followup.servesCriterion] || proven.has(decision.followup.servesCriterion) || root.acceptance.some((_, index) => index !== decision.followup!.servesCriterion && !proven.has(index)) || riskyInstruction(`${decision.followup.title}. ${decision.followup.description ?? ''}`)) return businessNeedsPerson(o, task, root.id, decision.summary, actor);
    transaction(o.d.db, () => {
      o.d.workItems.addEvidence(root.id, decision.criteria.map((entry) => ({ kind: 'review', criterion: entry.criterion, ref: `${messageId}: ${entry.proof}`, runId: null, by: speakerNameOf(o, task) })), actor);
      const result = o.applyDynamicProposal(root.id, decision.followup!, actor);
      if (result.kind !== 'reserve') return businessNeedsPerson(o, task, root.id, decision.summary, actor);
      o.d.workItems.updateDynamicState(root.id, { business: { status: 'followup', messageId, summary: decision.summary, followupId: result.workItemId } }, actor);
      o.tasks.update(task.id, { status: 'running', question: null, unblock: { ...task.unblock, current: null } }, actor);
    });
    return;
  }
  transaction(o.d.db, () => {
    o.d.workItems.addEvidence(root.id, decision.criteria.map((entry) => ({ kind: 'review', criterion: entry.criterion, ref: `${messageId}: ${entry.proof}`, runId: null, by: speakerNameOf(o, task) })), actor);
    if (businessPersonMissing(o, o.d.workItems.get(root.id))) return businessNeedsPerson(o, task, root.id, decision.summary, actor);
    o.d.workItems.updateDynamicState(root.id, { business: { status: 'approved', messageId, summary: decision.summary } }, actor);
    o.finishDynamicRoot(root.id, actor);
    o.tasks.update(task.id, { status: 'running', question: null, unblock: { ...task.unblock, current: null } }, actor);
    o.d.events.append({ projectId: root.projectId, type: 'dynamic.business_checked', payload: { workItemId: root.id, outcome: 'approved', messageId }, actor });
  });
  o.track(o.workDone(task.id));
}

/** Every work item is done: merge, ask first, or leave it to the person. */
export async function workDone(o: ChatService, taskId: string): Promise<void> {
  if (o.stopped || !o.d.db.isOpen || o.completingTasks.has(taskId)) return;
  o.completingTasks.add(taskId);
  try {
    let task = o.bindProjectLead(o.tasks.get(taskId));
    if (task.status !== 'running') return;
    const problem = o.completionReason(task, { skipBusiness: true });
    if (problem) return holdCompletion(o, task, problem, 'orchestrator');
    if (task.settings.dynamicRootItemId && await o.checkDynamicBusiness(task.settings.dynamicRootItemId, 'orchestrator')) return;
    const finalProblem = o.completionReason(o.tasks.get(taskId));
    if (finalProblem) return holdCompletion(o, task, finalProblem, 'orchestrator');
    const savedEnd = o.savedCompletionEnd(task);
    if (savedEnd) return await o.finishMergedTask(taskId, savedEnd, null, 'orchestrator');
    if (task.autonomy !== 'autonomous' && !task.settings.mergeAtEnd) {
      finishTask(o, taskId, { state: 'no_merge' }, { kind: 'all_done_no_merge' }, 'orchestrator');
      return;
    }
    const branch = await o.mergeBranch(task);
    // A stop or a user question arriving during the Git read wins.
    if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'running') return;
    task = o.bindProjectLead(o.tasks.get(taskId));
    const ask = task.autonomy === 'approval' || (task.autonomy === 'auto' && Boolean(task.spec?.askBeforeMerge));
    if (ask || !o.mayDecide(task)) return askMerge(o, task, branch);
    await o.merge(taskId, 'orchestrator', true);
  } finally {
    o.completingTasks.delete(taskId);
  }
}

function askMerge(o: ChatService, task: ChatTask, branch: string): void {
  // With automatic go-live on, the existing explicit click grants merge and publication.
  const publish = branch === o.d.projects.get(task.projectId).defaultBranch && o.d.goLive?.()?.status(task.projectId).state === 'on';
  o.tasks.update(task.id, { status: 'awaiting_merge', question: { kind: 'merge', text: `All done and reviewed. Merge it into ${branch}?`, branch, ...(publish ? { publish } : {}) } }, 'orchestrator');
  tellWaiting(o, task, 'merge', task.spec?.title ?? task.title);
}

/** Read only persisted run evidence; an agent's completion sentence is never sufficient. */
export function completionProblem(o: ChatService, task: ChatTask): LocalizedString | null {
  const reason = o.completionReason(task);
  return reason ? taskMachineReasonText(reason) : null;
}

export function completionReason(o: ChatService, task: ChatTask, options: { skipBusiness?: boolean } = {}): TaskMachineReason | null {
  const present = o.d.db.prepare('SELECT count(*) AS n FROM work_items WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))')
    .get(JSON.stringify(task.workItemIds)) as { n: number };
  if (present.n !== task.workItemIds.length) return { kind: 'completion_missing' };
  const leaves = task.workItemIds.map((id) => o.d.workItems.get(id)).filter((item) => item.type !== 'epic');
  if (!task.spec || !leaves.length) return { kind: 'completion_missing' };
  if (uncoveredAcceptance(task.spec).length) return { kind: 'completion_requirements', title: task.spec.title };
  const expected = task.spec.subtasks.length ? task.spec.subtasks : [task.spec];
  const dynamicRoot = task.settings.dynamicRootItemId ? o.d.workItems.get(task.settings.dynamicRootItemId) : null;
  const membership = dynamicRoot?.dynamicContract ? dynamicMemberIds(dynamicRoot) : null;
  if (membership ? membership.length !== leaves.length || leaves.some((item) => !membership.includes(item.id)) : expected.length !== leaves.length) return { kind: 'completion_missing' };
  for (const [index, item] of leaves.entries()) {
    const run = o.d.orchestrator.latestRun(item.id);
    if (item.state !== 'done' || !run || run.state !== 'completed' || !run.phases.length) return { kind: 'completion_run', title: item.title, workItemId: item.id };
    const planned = dynamicRoot?.dynamicState.plannedAcceptance as Record<string, string[]> | undefined;
    const acceptance = planned?.[item.id] ?? (item.dynamicState?.reserve === true ? item.acceptance : expected[index]?.acceptance ?? []);
    if (!acceptance.length || acceptance.some((criterion) => !item.acceptance.includes(criterion))) return { kind: 'completion_requirements', title: item.title, workItemId: item.id };
    // A run that went on with open points ends with them: they stand where that gate's proof would (runRecovery.ts OpenPoint).
    if (run.openPoints?.length) continue;
    const attempts = o.d.orchestrator.attempts(run.id);
    if (item.template === 'dynamic' && (item.runPolicy.weight !== 'light' || item.acceptanceChecks?.some((checks) => checks?.some((check) => check.kind === 'review')))) {
      const checked = attempts.filter((attempt) => attempt.phase === 'dynamic').at(-1);
      if ((checked?.selection.dynamicFinalReview as { status?: string } | undefined)?.status !== 'approved') return { kind: 'completion_evidence', title: item.title, workItemId: item.id };
    }
    for (const phase of run.phases) {
      const attempt = attempts.filter((a) => a.phase === phase).at(-1);
      if (!attempt || attempt.state !== 'complete') return { kind: 'completion_evidence', title: item.title, workItemId: item.id };
      const missingVerification = (reason: import('../blockReasons.ts').CompletionVerificationFault['reason']): TaskMachineReason => ({
        kind: phase === 'preview' && reason !== 'artifact_missing' ? 'completion_preview' : 'completion_evidence', title: item.title, workItemId: item.id,
        ...(PHASES[phase].kind === 'test' ? { verificationFault: { workItemId: item.id, workItemVersion: item.version, runId: run.id,
          phase, attemptId: attempt.id, taskFingerprint: roadmapTaskFingerprint(item), reason,
          checkedRevision: typeof attempt.selection.checkedRevision === 'string' ? attempt.selection.checkedRevision : null } } : {}),
      });
      // Every current attempt freezes its task scope, even when the flow needs no documentation.
      if (typeof attempt.selection.roadmapTaskFingerprint === 'string' && attempt.selection.roadmapTaskFingerprint !== roadmapTaskFingerprint(item)) return { kind: 'completion_requirements', title: item.title, workItemId: item.id };
      const noOp = phase === 'merge_resolution' && attempt.outcome === 'no conflicts left to resolve'
        || phase === 'knowledge_review' && attempt.outcome === 'no approved knowledge to review'
        || phase === 'knowledge_update' && attempt.outcome === 'no documents to check'
        || phase === 'preview' && o.d.orchestrator.emptyChecksOnlyPreview(run, attempt, item);
      if (noOp && !attempt.artifactId) continue;
      const artifact = attempt.artifactId ? o.d.db.prepare('SELECT content, content_hash, created_at FROM artifacts WHERE id = ? AND run_id = ? AND phase = ?')
        .get(attempt.artifactId, run.id, phase) as { content: string; content_hash: string; created_at: string } | undefined : undefined;
      if (!artifact?.content.trim()) return missingVerification('artifact_missing');
      if (phase === 'testing' || phase === 'regression') {
        const event = o.d.db.prepare("SELECT payload FROM events WHERE type = 'tests.finished' AND json_extract(payload, '$.artifactId') = ? ORDER BY id DESC LIMIT 1")
          .get(attempt.artifactId) as { payload: string } | undefined;
        if (!event || ['failed', 'unsafe', 'not_started', 'timed_out'].includes(testsOf(JSON.parse(event.payload)).result)) return missingVerification(event ? 'observation_missing' : 'receipt_missing');
      }
      if (phase === 'preview') {
        const evidence = o.d.db.prepare("SELECT payload FROM events WHERE type = 'preview.finished' AND json_extract(payload, '$.artifactId') = ? ORDER BY id DESC LIMIT 1")
          .get(attempt.artifactId) as { payload: string } | undefined;
        const preview = evidence ? JSON.parse(evidence.payload) as Record<string, unknown> : null;
        if (!preview || preview.attemptId !== attempt.id || preview.workItemId !== item.id || preview.moment !== 'end'
          || preview.runId !== undefined && preview.runId !== run.id
          || !previewCompletionSatisfied({
            screensRequired: run.steps?.preview?.checksWithoutApp !== true && preview.screensRequired !== false, runId: run.id, artifactId: attempt.artifactId!,
            attachments: o.d.attachments.forOwner('preview', attempt.artifactId!).length,
            summary: { skipped: preview.skipped === true, shots: Number(preview.shots), failed: Number(preview.failed), error: preview.error },
            ...(typeof preview.verdict === 'string' ? { verdict: preview.verdict } : {}),
            ...previewCheckEvidence(o, task.projectId, item.id, run, attempt, artifact.created_at,
              run.steps?.preview?.checksWithoutApp === true || preview.screensRequired === false),
          })) return missingVerification(preview ? 'observation_missing' : 'receipt_missing');
      }
      if (PHASES[phase].mode !== 'none' && resolveStep(phase, run.steps?.[phase]).reviewers > 0) {
        const humanApproved = o.d.db.prepare("SELECT 1 FROM approvals WHERE attempt_id = ? AND state = 'approved'").get(attempt.id);
        // The review step's aggregate decided the verdict (reviews.ts: a seat's "changes requested" with nothing
        // substantiated, or a benched seat, still approves). What proves the code here is that every seat reviewed
        // THIS artifact: a review of an earlier version is no evidence for the one that was approved.
        const reviews = o.d.db.prepare('SELECT reviewer_agent_id FROM reviews WHERE attempt_id = ? AND artifact_hash = ?')
          .all(attempt.id, artifact.content_hash) as Array<{ reviewer_agent_id: string }>;
        if (!humanApproved && (!attempt.reviewerAgentIds.length || attempt.reviewerAgentIds.some((id) => !reviews.some((r) => r.reviewer_agent_id === id)))) return { kind: 'completion_evidence', title: item.title, workItemId: item.id };
      }
      if (PHASES[phase].knowledge) {
        const recorded = o.d.db.prepare(`SELECT 1 FROM knowledge_revisions WHERE json_extract(provenance, '$.attemptId') = ? AND json_extract(provenance, '$.requirementsHash') = ?
            UNION ALL SELECT 1 FROM knowledge_proposals WHERE json_extract(provenance, '$.attemptId') = ? AND json_extract(provenance, '$.requirementsHash') = ? LIMIT 1`)
          .get(attempt.id, requirementsHash(item), attempt.id, requirementsHash(item));
        if (!recorded) return { kind: 'completion_requirements', title: item.title, workItemId: item.id };
      }
    }
    if (item.dynamicContract && evidenceGaps(item, run.id).length) return { kind: 'completion_evidence', title: item.title, workItemId: item.id };
  }
  if (!options.skipBusiness && dynamicRoot?.type === 'epic' && (dynamicBusiness(dynamicRoot)?.status !== 'approved' || !o.dynamicTasks.childrenDone(dynamicRoot) || evidenceGaps(dynamicRoot, null).length)) {
    // Once the check is approved and the children are done, say which agreed outcome still lacks proof, not only that one does.
    const gaps = dynamicBusiness(dynamicRoot)?.status === 'approved' && o.dynamicTasks.childrenDone(dynamicRoot) ? evidenceGaps(dynamicRoot, null) : [];
    return gaps.length ? { kind: 'dynamic_business', missing: gaps.map((index) => dynamicRoot.acceptance[index]!) } : { kind: 'dynamic_business' };
  }
  return null;
}

/** Read the batch saved for this artifact, not today's checks or a neighboring attempt's pass. */
export function previewCheckEvidence(o: ChatService, projectId: string, workItemId: string, run: Run, attempt: Attempt, artifactAt: string, checksOnly: boolean, fulfilledAt?: string): Pick<PreviewCompletionEvidence, 'checks' | 'expectedCheckIds' | 'inFlight' | 'recoveryRequired'> {
  const inFlight = attempt.selection.roadmapChecksInFlight;
  const state = { inFlight: Array.isArray(inFlight) ? inFlight : inFlight === undefined ? [] : [inFlight], recoveryRequired: attempt.selection.recoveryRequired === true };
  if (!checksOnly) return { ...state, expectedCheckIds: [], checks: [] };
  // saveChecks timestamps the whole dispatch batch once. Later replacements must neither fill
  // holes in this artifact nor erase its expected checks; changed criteria still invalidate it.
  const batch = o.d.db.prepare(`
      WITH authored AS (
        SELECT * FROM roadmap_checks WHERE project_id = ? AND work_item_id = ? AND source_run_id = ?
          AND created_at >= ? AND created_at <= ?
      )
      SELECT k.id, k.kind, k.source_run_id, k.criterion_version, k.criterion_id, k.superseded_at,
        c.version AS current_version, c.archived_at AS criterion_archived, i.archived_at AS item_archived
      FROM authored k JOIN roadmap_criteria c ON c.id = k.criterion_id JOIN roadmap_items i ON i.id = c.item_id
      WHERE k.created_at = (SELECT MAX(created_at) FROM authored)
    `).all(projectId, workItemId, run.id, attempt.createdAt, artifactAt) as Array<{
    id: string; kind: string; source_run_id: string; criterion_id: string; criterion_version: number; current_version: number;
    superseded_at: string | null; criterion_archived: string | null; item_archived: string | null;
  }>;
  const markers = Array.isArray(attempt.selection.roadmapCheckResults) ? attempt.selection.roadmapCheckResults as Array<{
    checkId: string; artifactId: string; result: string; execution?: PreviewCompletionEvidence['checks'][number]['execution'];
  }> : [];
  const checks = markers.map(marker => {
    const check = batch.find(check => check.id === marker.checkId);
    const verification = check ? o.d.db.prepare(`SELECT result, evidence, invalidated_at FROM roadmap_verifications
        WHERE project_id = ? AND check_id = ? AND criterion_id = ? AND criterion_version = ? AND kind = ? AND stage = 'branch'
          AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC, rowid DESC LIMIT 1
      `).get(projectId, check.id, check.criterion_id, check.criterion_version, check.kind, artifactAt,
      fulfilledAt && fulfilledAt < attempt.updatedAt ? fulfilledAt : attempt.updatedAt) as {
      result: string; evidence: string; invalidated_at: string | null;
    } | undefined : undefined;
    const evidence = verification ? JSON.parse(verification.evidence) as { workItemId?: string; execution?: PreviewCompletionEvidence['checks'][number]['execution'] } : null;
    // Historical fulfillment is not erased by later criteria edits or proof invalidation. It
    // prevents a repaired obligation from becoming first again; completion still reads current proof.
    // Equal wall-clock stamps cannot make an already completed receipt a new obligation.
    const validAt = (at: string | null) => !at || !!fulfilledAt && at >= fulfilledAt;
    const valid = check && (fulfilledAt !== undefined || check.criterion_version === check.current_version)
      && validAt(check.criterion_archived) && validAt(check.item_archived)
      && (fulfilledAt ? validAt(check.superseded_at) : !check.superseded_at || check.superseded_at > artifactAt) && verification?.result === 'passed'
      && validAt(verification.invalidated_at) && evidence?.workItemId === workItemId;
    // Either retained receipt may add uncertainty; neither can turn the other's failure into a pass.
    const execution = [marker.execution, evidence?.execution].find(value => value && (value.state !== 'completed' || value.timedOut || value.cancelled))
      ?? evidence?.execution ?? marker.execution;
    return { checkId: marker.checkId, kind: check?.kind ?? '', sourceRunId: check?.source_run_id ?? null,
      artifactId: marker.artifactId, result: valid ? marker.result : 'failed', ...(execution ? { execution } : {}) };
  });
  return { ...state, expectedCheckIds: batch.map(check => check.id), checks };
}

/** A proof inconsistency needs reconciliation, never a blind rerun of completed external work. */
export function holdCompletion(o: ChatService, task: ChatTask, machineReason: TaskMachineReason, actor: string): void {
  if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
  const current = o.tasks.get(task.id);
  const why = taskMachineReasonText(machineReason);
  if (current.status !== task.status || current.status === 'cancelled') return;
  const workItemId = 'workItemId' in machineReason ? machineReason.workItemId : undefined;
  if (current.status === 'awaiting_unblock' && current.question?.kind === 'unblock' && current.question.why === why
    && current.question.workItemId === (workItemId ?? leafIds(o, task)[0] ?? task.id)
    && JSON.stringify(current.question.machineReason) === JSON.stringify(machineReason)) return;
  o.tasks.update(task.id, {
    status: 'awaiting_unblock',
    question: { kind: 'unblock', text: why, workItemId: workItemId ?? leafIds(o, task)[0] ?? task.id, title: task.spec?.title ?? task.title, speaker: speakerNameOf(o, task), choices: [], serious: true, why, machineReason },
    unblock: { ...task.unblock, current: null },
  }, actor);
  tellWaiting(o, task, 'stuck', task.spec?.title ?? task.title);
}

/**
 * Autonomous completion retains the verified merge while cleanup is retried separately. A cleanup that
 * cannot finish never holds work that is on the default branch: the worktree stays as it is (nothing is
 * deleted), the reason is recorded, the task is done, and the next start's reconcile tries the cleanup again.
 */
export async function finishMergedTask(o: ChatService, taskId: string, end: HandoffEnd, note: TaskNote | null, actor: string): Promise<void> {
  if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
  const task = o.tasks.get(taskId);
  if (task.autonomy !== 'autonomous' || end.state === 'not_merged') return finishTask(o, taskId, end, note, actor);
  if (end.state !== 'merged' || end.branch !== o.d.projects.get(task.projectId).defaultBranch) {
    return holdCompletion(o, task, { kind: 'completion_merge' }, actor);
  }
  const problem = o.completionReason(task);
  if (problem) return holdCompletion(o, task, problem, actor);
  // Save the physical result before cleanup; retrying cleanup never replays integration.
  if (!o.savedCompletionEnd(task)) noteOf(o, task, note ?? { kind: 'merged', branch: end.branch }, actor);
  // Launch teardown is queued from integration events. It stops services and restores placed files.
  await o.d.launch?.idle();
  let kept = false;
  for (const id of leafIds(o, task)) {
    if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== task.status) return;
    const worktree = o.d.worktrees.forWorkItem(id);
    if (!worktree) return holdCompletion(o, task, { kind: 'completion_merge' }, actor);
    try {
      await finalizeOnceMore(o, worktree.id, actor);
    } catch (error) {
      if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
      // What held it up (the paths, the error's details), so the next look need not guess.
      const details = error instanceof DomainError ? error.details ?? null : null;
      o.d.events.append({ projectId: task.projectId, type: 'chat.cleanup_blocked', payload: { taskId, workItemId: id, worktreeId: worktree.id, reason: error instanceof Error ? error.message : String(error), details }, actor });
      kept = true;
    }
  }
  if (kept) {
    // Only work Git still finds on the branch is done; a moved branch is a merge question, not a cleanup one.
    const landed = await o.integratedOn(task, end.branch, leafIds(o, task)).catch(() => false);
    if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== task.status) return;
    if (!landed) return holdCompletion(o, task, { kind: 'completion_merge' }, actor);
  }
  if (!o.stopped && o.d.db.isOpen && o.tasks.get(taskId).status === task.status) finishTask(o, taskId, end, null, actor);
}

/**
 * A merged worktree's cleanup, once more a moment later when it fails: right after it stops the
 * leftover processes the first try can meet a file one of them was still holding (coffee run 14,
 * twice), and the person's retry then went through at once. Cleanup is idempotent.
 */
async function finalizeOnceMore(o: ChatService, worktreeId: string, actor: string): Promise<void> {
  try {
    await o.d.worktrees.finalizeIntegrated(worktreeId, { actor });
  } catch (error) {
    if (o.stopped || !o.d.db.isOpen) throw error;
    await new Promise((resolve) => setTimeout(resolve, CLEANUP_RETRY_MS));
    await o.d.worktrees.finalizeIntegrated(worktreeId, { actor });
  }
}

/** Handoff and Done commit together: a failed handoff cannot leave a finished task behind. */
export function finishTask(o: ChatService, taskId: string, end: HandoffEnd, note: TaskNote | null, actor: string): void {
  if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
  const task = o.tasks.get(taskId);
  const problem = o.completionReason(task);
  if (problem) return holdCompletion(o, task, problem, actor);
  // A worktree whose cleanup could not finish stays behind a done task (finishMergedTask).
  if (task.autonomy === 'autonomous' && end.state !== 'not_merged' && (end.state !== 'merged' || end.branch !== o.d.projects.get(task.projectId).defaultBranch)) {
    return holdCompletion(o, task, { kind: 'completion_merge' }, actor);
  }
  const existing = savedHandoff(o, taskId);
  if (task.status === 'done' && existing?.fingerprint === handoffFingerprint(o, task) && JSON.stringify(existing.note.end) === JSON.stringify(end)) return;
  try {
    transaction(o.d.db, () => {
      if (note) noteOf(o, task, note, actor);
      o.handoff(taskId, end, actor);
      o.tasks.update(taskId, { status: 'done', question: null, failure: null }, actor);
    });
    o.learnFrom(taskId);
  } catch {
    if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
    // The physical merge (or the person's refusal) already happened. Keep that fact even when
    // the handoff transaction rolls back, so retrying the handoff cannot repeat the operation.
    if (note && !o.savedCompletionEnd(task)) noteOf(o, task, note, actor);
    holdCompletion(o, task, { kind: 'completion_handoff' }, actor);
  }
}

/** A terminal merge decision newer than the completed runs is safe to reuse after a crash. */
export function savedCompletionEnd(o: ChatService, task: ChatTask): HandoffEnd | null {
  const latestRunAt = leafIds(o, task).map((id) => o.d.orchestrator.latestRun(id)?.updatedAt ?? '').sort().at(-1) ?? '';
  const row = o.d.db.prepare("SELECT note FROM chat_messages WHERE task_id = ? AND kind = 'note' AND created_at >= ? AND json_extract(note, '$.kind') IN ('merged', 'not_merged', 'all_done_no_merge') ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(task.id, latestRunAt) as { note: string } | undefined;
  const last = row ? JSON.parse(row.note) as TaskNote : null;
  return last?.kind === 'merged' ? { state: 'merged', branch: last.branch }
    : last?.kind === 'not_merged' ? { state: 'not_merged' } : last?.kind === 'all_done_no_merge' ? { state: 'no_merge' } : null;
}

/** Reconcile missed completion events and old premature Done states, without model calls. */
/**
 * Finished autonomous work whose merge did not go in (its check failed, it was not verified, the checkout was not clean)
 * gets one fresh merge each time the default branch moves: a repaired target removes what stood in its way, and nothing
 * else would try again. Once per target commit per item; a Review column keeps every merge the person's.
 */
export async function retryHeldMerges(o: ChatService): Promise<void> {
  if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
  o.track(landFinishedParts(o));
  const rows = o.d.db.prepare(`SELECT t.id FROM chat_tasks t JOIN projects p ON p.id = t.project_id
      WHERE p.status = 'active' AND t.autonomy = 'autonomous' AND (
        t.status = 'failed' AND json_extract(t.failure, '$.kind') = 'merge_failed'
        OR t.status = 'done' AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.task_id = t.id AND json_extract(m.note, '$.kind') = 'not_merged'))
      ORDER BY t.updated_at`).all() as Array<{ id: string }>;
  for (const { id } of rows) {
    if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
    const task = o.tasks.get(id);
    const project = o.d.projects.get(task.projectId);
    if (task.status === 'done' && savedHandoff(o, id)?.note.end.state !== 'not_merged') continue;
    if (task.settings.projectLead?.manual || !o.mayDecide(task) || projectPause(project) || boardOptions(o.d.db, project.id).reviewColumn
      || o.busy(task.conversationId) || task.question || o.completingTasks.has(id) || o.mergingTasks.has(id) || o.completionReason(task)) continue;
    const branch = project.defaultBranch;
    const head = (await git(project.repoPath, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], { allowFailure: true })).stdout.trim();
    if (!head) continue;
    const leaves = leafIds(o, task);
    const pending: string[] = [];
    let allIn = leaves.length > 0;
    for (const leaf of leaves) {
      if (await o.integratedOn(task, branch, [leaf]).catch(() => false)) continue;
      allIn = false;
      const receipt = o.d.integration.list(leaf).at(-1);
      // Tried on this very target already (its own receipt, or this retry's mark): the same merge would meet the same end.
      if (receipt?.baseSha === head || o.d.events.matching(project.id, 'chat.merge_retried', 'key', `${leaf}:${head}`).length) continue;
      // Two ends only, both known: the project's check failed on an older target, or finished work was never tried
      // (its task ended done). Everything else is the integration's own verified continuation (integration.ts): a
      // passing check whose promotion stopped, or a failed merge with no receipt, where it is not known what ran.
      const failedCheck = receipt?.state === 'tests_failed' && (receipt.details.tests as { result?: string } | undefined)?.result === 'failed';
      if (receipt ? !failedCheck : task.status !== 'done') continue;
      pending.push(leaf);
    }
    // The work went in by another way (a person's merge): the task says so instead of "not merged".
    if (allIn) { await o.finishMergedTask(id, { state: 'merged', branch }, { kind: 'merged', branch }, RUNTIME_ACTOR); continue; }
    if (!pending.length) continue;
    const before = task.updatedAt;
    const current = () => {
      if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return false;
      const fresh = o.tasks.get(id), now = o.d.projects.get(fresh.projectId);
      return fresh.updatedAt === before && now.status === 'active' && !projectPause(now) && !boardOptions(o.d.db, now.id).reviewColumn;
    };
    o.completingTasks.add(id);
    try {
      for (const leaf of pending) {
        if (!current()) return;
        o.d.events.append({ projectId: project.id, type: 'chat.merge_retried', payload: { taskId: id, workItemId: leaf, key: `${leaf}:${head}`, target: head }, actor: RUNTIME_ACTOR });
        const run = o.d.orchestrator.latestRun(leaf);
        const fullTests = run?.phases.some((phase) => PHASES[phase].kind === 'test' && run.steps?.[phase]?.tests?.scope === 'all');
        await o.d.integration.integrate(leaf, RUNTIME_ACTOR, { targetBranch: branch, automatic: true, current, ...(fullTests ? { testScope: 'all' as const } : {}) }).catch((error: unknown) => {
          // A retry that stops leaves its reason: the next move of the target tries again, and a person can see why.
          const message = error instanceof Error ? error.message : String(error);
          console.error('chat: merge retry failed', id, leaf, message); // i18n-ignore: runtime log
          o.d.events.append({ projectId: project.id, type: 'chat.merge_retry_failed', payload: { taskId: id, workItemId: leaf, key: `${leaf}:${head}`, error: message }, actor: RUNTIME_ACTOR });
        });
      }
      if (current() && await o.integratedOn(task, branch, leaves).catch(() => false) && current()) {
        await o.finishMergedTask(id, { state: 'merged', branch }, { kind: 'merged', branch }, RUNTIME_ACTOR);
      }
    } finally { o.completingTasks.delete(id); }
  }
}

export async function reconcileCompletion(o: ChatService, taskId: string): Promise<boolean> {
  if (o.stopped || !o.d.db.isOpen) return false;
  const task = o.tasks.get(taskId);
  if (!['running', 'done', 'merging', 'failed', 'awaiting_unblock'].includes(task.status) || (task.settings.backlogCoordination && !task.settings.backlogCoordination.selected)) return false;
  // A paused project is not judged again: finished work waits for the person's resume, like everything else.
  if (task.status === 'done' && projectPause(o.d.projects.get(task.projectId))) return true;
  const leaves = leafIds(o, task);
  if (task.status === 'awaiting_unblock') {
    const reason = task.question?.kind === 'unblock' ? task.question.machineReason?.kind : undefined;
    // A task that was already handed over and whose proof stands again waits for nobody: the hold goes.
    const end = reason === 'dynamic_business' ? o.savedCompletionEnd(task) : null;
    if (end && JSON.stringify(savedHandoff(o, taskId)?.note.end) === JSON.stringify(end) && !o.completionReason(task)) {
      o.tasks.update(taskId, { status: 'done', question: null }, 'system');
      return true;
    }
    // A business check that never started is the lead's step, not the person's question: start it now.
    const root = reason === 'dynamic_business' && task.settings.dynamicRootItemId ? o.d.workItems.get(task.settings.dynamicRootItemId) : null;
    if (root?.type === 'epic' && dynamicBusiness(root)?.status === 'pending' && o.dynamicTasks.childrenDone(root) && task.autonomy === 'autonomous'
      && o.mayDecide(task) && !projectPause(o.d.projects.get(task.projectId))) {
      if (o.busy(task.conversationId)) return true;
      o.tasks.update(taskId, { status: 'running', question: null }, 'system');
      return o.checkDynamicBusiness(root.id, 'system');
    }
    // These are proof holds, not an unanswered owner choice or an unknown external merge result.
    if (!reason || !['completion_missing', 'completion_run', 'completion_requirements', 'completion_evidence', 'completion_preview'].includes(reason)) return false;
    if (task.autonomy !== 'autonomous' || !o.mayDecide(task) || projectPause(o.d.projects.get(task.projectId))
      || o.busy(task.conversationId) || o.completingTasks.has(taskId) || o.mergingTasks.has(taskId)) return true;
    const problem = o.completionReason(task);
    if (problem) {
      holdCompletion(o, task, problem, 'system');
      const fault = 'verificationFault' in problem ? problem.verificationFault : undefined;
      if (!fault) return true;
      o.completingTasks.add(taskId);
      try {
        const held = o.tasks.get(taskId);
        const current = () => {
          if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return false;
          const fresh = o.tasks.get(taskId);
          const observed = o.completionReason(fresh);
          return fresh.status === 'awaiting_unblock' && fresh.updatedAt === held.updatedAt && fresh.autonomy === 'autonomous'
            && o.mayDecide(fresh) && !projectPause(o.d.projects.get(fresh.projectId))
            && observed !== null && 'verificationFault' in observed && JSON.stringify(observed.verificationFault) === JSON.stringify(fault);
        };
        const admitted = await o.d.orchestrator.reopenCompletedVerification(fault, RUNTIME_ACTOR, current);
        if (!admitted) return true;
        o.tasks.update(taskId, { status: 'running', question: null }, 'system');
        if (admitted.retry) o.d.orchestrator.resume(fault.workItemId, RUNTIME_ACTOR);
        else {
          const blocked = o.d.orchestrator.getRun(fault.runId);
          o.track(startUnblock(o, taskId, fault.workItemId, blocked.blockedReason ?? '', blocked.blockedDetail, RUNTIME_ACTOR));
        }
      } finally { o.completingTasks.delete(taskId); }
      return true;
    }
    o.completingTasks.add(taskId);
    let resume = false;
    try {
      const saved = o.savedCompletionEnd(task);
      if (saved) { await o.finishMergedTask(taskId, saved, null, 'system'); return true; }
      const branch = await o.mergeBranch(task);
      const landed = await o.integratedOn(task, branch, leaves);
      if (o.stopped || !o.d.db.isOpen) return true;
      const fresh = o.tasks.get(taskId);
      if (fresh.status !== 'awaiting_unblock' || fresh.updatedAt !== task.updatedAt || fresh.autonomy !== 'autonomous'
        || !o.mayDecide(fresh) || projectPause(o.d.projects.get(fresh.projectId)) || o.completionReason(fresh)) return true;
      if (landed) await o.finishMergedTask(taskId, { state: 'merged', branch }, { kind: 'merged', branch }, 'system');
      else {
        // Resume the normal authorized finish. Integration itself reads the target Git state
        // and refuses a leftover integration workspace instead of replaying uncertain work.
        o.tasks.update(taskId, { status: 'running', question: null }, 'system');
        resume = true;
      }
    } finally { o.completingTasks.delete(taskId); }
    if (resume) await o.workDone(taskId);
    return true;
  }
  // A merge that failed and was then completed from the board, item by item: the task finishes as merged.
  if (task.status === 'failed') {
    if (task.failure?.kind !== 'merge_failed' || !leaves.length) return false;
    const { branch } = task.failure;
    let landed = false;
    try {
      landed = await o.integratedOn(task, branch, leaves);
    } catch {
      return false;
    }
    if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'failed') return false;
    if (landed) {
      await o.finishMergedTask(taskId, { state: 'merged', branch }, { kind: 'merged', branch }, 'system');
      return true;
    }
    if (task.autonomy !== 'autonomous' || task.settings.projectLead?.manual || !o.mayDecide(task)
      || projectPause(o.d.projects.get(task.projectId)) || o.busy(task.conversationId)
      || task.question || task.unblock.current || o.completingTasks.has(taskId) || o.mergingTasks.has(taskId) || o.completionReason(task)) return false;
    o.completingTasks.add(taskId);
    try {
      const current = () => {
        if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return false;
        const fresh = o.tasks.get(taskId);
        return fresh.status === 'failed' && fresh.updatedAt === task.updatedAt && fresh.failure?.kind === 'merge_failed'
          && fresh.failure.branch === branch && fresh.autonomy === 'autonomous' && !fresh.settings.projectLead?.manual
          && !fresh.question && !fresh.unblock.current && o.d.projects.get(task.projectId).status === 'active'
          && branch === o.d.projects.get(task.projectId).defaultBranch && o.mayDecide(fresh) && !o.completionReason(fresh);
      };
      // Prefer a checked merge containing other accepted leaves. Those leaves then use
      // ordinary nothing-to-integrate bookkeeping, without repeating their programs.
      const receipts = leaves.map(id => ({ id, receipt: o.d.integration.list(id).at(-1), covers: 0 }));
      const repo = o.d.projects.get(task.projectId).repoPath;
      for (const candidate of receipts) if (candidate.receipt?.mergeSha) {
        for (const other of receipts) if (other.receipt?.branchSha
          && (await git(repo, ['merge-base', '--is-ancestor', other.receipt.branchSha, candidate.receipt.mergeSha], { allowFailure: true })).exitCode === 0) candidate.covers++;
      }
      for (const { id } of receipts.sort((a, b) => b.covers - a.covers)) {
        if (!current()) return true;
        if (await o.integratedOn(task, branch, [id])) continue;
        const receipt = o.d.integration.list(id).at(-1);
        const run = o.d.orchestrator.latestRun(id);
        const fullTests = run?.phases.some(phase => PHASES[phase].kind === 'test' && run.steps?.[phase]?.tests?.scope === 'all');
        if (!receipt) {
          // Only a merge a gate refused before anything ran starts afresh: an outcome without its receipt is not known.
          const refused = task.failure.problems.some(problem => 'refused' in problem && problem.refused && problem.workItemId === id);
          if (refused) await o.d.integration.integrate(id, RUNTIME_ACTOR, { targetBranch: branch, automatic: true, current,
            ...(fullTests ? { testScope: 'all' as const } : {}) }).catch(() => undefined);
          continue;
        }
        await o.d.integration.resumeVerified(id, receipt.id, RUNTIME_ACTOR,
          { targetBranch: branch, ...(fullTests ? { testScope: 'all' as const } : {}), current });
      }
      if (current() && await o.integratedOn(task, branch, leaves) && current()) {
        await o.finishMergedTask(taskId, { state: 'merged', branch }, { kind: 'merged', branch }, 'system');
      } else if (current()) {
        const conflicts = [];
        for (const id of leaves) {
          const receipt = o.d.integration.list(id).at(-1);
          if (receipt?.state === 'conflict' && receipt.targetBranch === branch && !await o.integratedOn(task, branch, [id])) {
            conflicts.push({ item: o.d.workItems.get(id), files: Array.isArray(receipt.details.files) ? receipt.details.files.length : 0, integrationId: receipt.id });
          }
        }
        if (conflicts.length && current()) await bringUpToDate(o, taskId, branch, conflicts, RUNTIME_ACTOR);
      }
    } finally { o.completingTasks.delete(taskId); }
    return true;
  }
  const present = o.d.db.prepare('SELECT count(*) AS n FROM work_items WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))')
    .get(JSON.stringify(task.workItemIds)) as { n: number };
  if (present.n !== task.workItemIds.length) {
    holdCompletion(o, task, { kind: 'completion_missing' }, 'system');
    return true;
  }
  if (task.status === 'merging') {
    // The in-process merge owns this task. Only an orphaned persisted merge is reconciled.
    if (o.mergingTasks.has(taskId) || o.completingTasks.has(taskId)) return true;
    const problem = o.completionReason(task);
    if (problem) {
      holdCompletion(o, task, problem, 'system');
      return true;
    }
    const saved = o.savedCompletionEnd(task);
    if (saved) {
      await o.finishMergedTask(taskId, saved, null, 'system');
      return true;
    }
    // Integrations only persist terminal results. A missing row is an unknown outcome,
    // including a crash after Git changed but before its result committed: never replay it.
    try {
      const branch = await o.mergeBranch(task);
      if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'merging') return true;
      const landed = await o.integratedOn(task, branch, leaves);
      if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'merging') return true;
      if (!landed) {
        holdCompletion(o, task, { kind: 'completion_merge' }, 'system');
        return true;
      }
      await o.finishMergedTask(taskId, { state: 'merged', branch }, { kind: 'merged', branch }, 'system');
    } catch {
      holdCompletion(o, task, { kind: 'completion_merge' }, 'system');
    }
    return true;
  }
  if (task.status === 'running') {
    if (!leaves.length || !leaves.every((id) => o.d.workItems.get(id).state === 'done')) return false;
    await o.workDone(taskId);
    return true;
  }
  const problem = o.completionReason(task);
  if (problem) {
    const unfinished = leaves.some((id) => {
      const run = o.d.orchestrator.latestRun(id);
      return o.d.workItems.get(id).state !== 'done' && run && ['active', 'paused', 'waiting_approval', 'blocked'].includes(run.state);
    });
    if (unfinished) o.tasks.update(taskId, { status: 'running', question: null }, 'system');
    else holdCompletion(o, task, problem, 'system');
    return true;
  }
  const existing = savedHandoff(o, taskId);
  if (task.autonomy === 'autonomous') {
    const end = o.savedCompletionEnd(task);
    if (end) await o.finishMergedTask(taskId, end, null, 'system');
    else holdCompletion(o, task, { kind: 'completion_merge' }, 'system');
    return true;
  }
  if (existing?.fingerprint === handoffFingerprint(o, task)) return true;
  // The final persisted merge note is authoritative. Recovery never performs another merge.
  const end = o.savedCompletionEnd(task) ?? (!task.settings.mergeAtEnd ? { state: 'no_merge' } as const : null);
  if (end) await o.finishMergedTask(taskId, end, null, 'system');
  else holdCompletion(o, task, { kind: 'completion_handoff' }, 'system');
  return true;
}

/**
 * Every leaf's latest integration landed on `branch`: a terminal result newer than the item's
 * run, of the run's change, and an ancestor of the branch. Reads only; never merges.
 */
export async function integratedOn(o: ChatService, task: ChatTask, branch: string, leaves: string[]): Promise<boolean> {
  const project = o.d.projects.get(task.projectId);
  for (const id of leaves) {
    const run = o.d.orchestrator.latestRun(id);
    if (!run) return false;
    const result = o.d.db.prepare('SELECT id, state, target_branch, branch_sha, merge_sha, created_at FROM integrations WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(id) as { id: string; state: string; target_branch: string; branch_sha: string; merge_sha: string | null; created_at: string } | undefined;
    const artifact = o.d.db.prepare("SELECT commit_sha FROM artifacts WHERE run_id = ? AND kind = 'change' AND commit_sha IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(run.id) as { commit_sha: string } | undefined;
    const repair = recoveryState(o.d.db, run.id).completionVerification;
    const unchangedRepair = repair && (!artifact || artifact.commit_sha === repair.checkedCommit);
    if (!result || !['completed', 'nothing_to_integrate'].includes(result.state) || result.target_branch !== branch
      || result.created_at < (unchangedRepair ? repair.completedAt : run.updatedAt) || (artifact && result.branch_sha !== artifact.commit_sha)) return false;
    if (unchangedRepair) {
      const worktree = o.d.worktrees.forWorkItem(id);
      if (!worktree || result.branch_sha !== repair.checkedCommit) return false;
      if (worktree.status === 'removed') {
        const removed = o.d.events.matching(project.id, 'worktree.removed', 'worktreeId', worktree.id)
          .some(event => event.payload.workItemId === id && event.payload.integrationId === result.id
            && event.payload.branchSha === result.branch_sha && event.payload.targetBranch === branch);
        if (!removed) return false;
      } else {
        const status = await o.d.worktrees.status(worktree.id);
        if (worktree.status !== 'active' || !status.exists || status.changes.length || status.head !== result.branch_sha) return false;
      }
    }
    const ancestry = await git(project.repoPath, ['merge-base', '--is-ancestor', result.merge_sha ?? result.branch_sha, `refs/heads/${branch}`], { allowFailure: true });
    if (ancestry.exitCode !== 0) return false;
  }
  return true;
}

export async function mergeBranch(o: ChatService, task: ChatTask): Promise<string> {
  const project = o.d.projects.get(task.projectId);
  if (task.autonomy === 'autonomous') return project.defaultBranch;
  if (task.settings.mergeBranch) return task.settings.mergeBranch;
  return (await projectBranches(project.repoPath, project.defaultBranch)).main;
}

/** The task's work items that are merged: every one but an epic. */
export function leafIds(o: ChatService, task: ChatTask): string[] {
  const rows = o.d.db.prepare("SELECT id FROM work_items WHERE deleted_at IS NULL AND type != 'epic' AND id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(task.workItemIds)) as Array<{ id: string }>;
  const present = new Set(rows.map((row) => row.id));
  return task.workItemIds.filter((id) => present.has(id));
}

/** What go-live did with these work items, as one note in each task that holds any of them (go-live design §9.1). */
export function noteGoLive(o: ChatService, workItemIds: string[], note: GoLiveNote): void {
  const ids = [...new Set(workItemIds)];
  if (!ids.length || !o.d.db.isOpen) return;
  // One note per conversation, on its latest task: one publish that carries two tasks' work is said once.
  const rows = o.d.db.prepare(`
      SELECT t.id, t.conversation_id FROM chat_tasks t WHERE EXISTS (
        SELECT 1 FROM json_each(t.work_item_ids) j WHERE j.value IN (${ids.map(() => '?').join(', ')})
      ) ORDER BY t.created_at DESC, t.rowid DESC
    `).all(...ids) as Array<{ id: string; conversation_id: string }>;
  const latest = new Map<string, string>();
  for (const row of rows) if (!latest.has(row.conversation_id)) latest.set(row.conversation_id, row.id);
  for (const id of latest.values()) noteOf(o, o.tasks.get(id), note, 'orqestria:golive');
  // Every hand-off whose work it carried says where the work went, an earlier task's too.
  for (const row of rows) handoffGoesLive(o, o.tasks.get(row.id), handoffLive(note), 'orqestria:golive');
}

/**
 * The closing card once the task's work is done (handoff.ts), after the note that says how it
 * ended: read from the task, its notes, its reviews, its merge and go-live, and who worked on it.
 * A stale card is refreshed in place; completion requires the current evidence in the same transaction.
 */
export function handoff(o: ChatService, taskId: string, end: HandoffEnd, actor: string): void {
  const task = o.tasks.get(taskId);
  const fingerprint = handoffFingerprint(o, task);
  const existing = savedHandoff(o, taskId);
  if (existing?.fingerprint === fingerprint && JSON.stringify(existing.note.end) === JSON.stringify(end)) return;
  const project = o.d.projects.get(task.projectId);
  const leaves = leafIds(o, task);
  const runStarts = new Map(leaves.map((id) => [o.d.workItems.get(id).title, o.d.orchestrator.latestRun(id)?.createdAt ?? '']));
  const rows = o.d.db.prepare("SELECT id, note, created_at FROM chat_messages WHERE task_id = ? AND kind = 'note' AND note IS NOT NULL ORDER BY created_at, rowid")
    .all(task.id) as Array<{ id: string; note: string; created_at: string }>;
  let notes: NoteWithFiles[] = rows.flatMap((row) => {
    const note = JSON.parse(row.note) as TaskNote;
    // An older run's tests/screens cannot stand in for the new run's missing result.
    if (['tests', 'screenshots', 'no_screenshots', 'tryout'].includes(note.kind) && 'title' in note
      && (!runStarts.has(note.title) || row.created_at < runStarts.get(note.title)!)) return [];
    return [{ note, attachmentIds: note.kind === 'screenshots' ? o.d.attachments.forOwner('chat_message', row.id).map((a) => a.id) : [] }];
  });
  const runs = leaves.map((id) => o.d.orchestrator.latestRun(id)?.id).filter((id): id is string => Boolean(id));
  // Chat notes can be lost when the server stops after a persisted result. Rebuild the
  // handoff's checks and pictures from those exact final artifacts, without reading a chat.
  for (const id of leaves) {
    const item = o.d.workItems.get(id);
    const run = o.d.orchestrator.latestRun(id);
    if (!run) continue;
    const latest = new Map(o.d.orchestrator.attempts(run.id).map((attempt) => [attempt.phase, attempt]));
    for (const attempt of latest.values()) {
      if (!attempt.artifactId || !['testing', 'regression', 'preview'].includes(attempt.phase)) continue;
      const row = o.d.db.prepare("SELECT type, payload FROM events WHERE type IN ('tests.finished', 'preview.finished') AND json_extract(payload, '$.artifactId') = ? ORDER BY id DESC LIMIT 1")
        .get(attempt.artifactId) as { type: string; payload: string } | undefined;
      if (!row) continue;
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      if (row.type === 'tests.finished') {
        const { result, command } = testsOf(payload);
        notes.push({ note: { kind: 'tests', title: item.title, result, command: command && commandLine(command) }, attachmentIds: [] });
      } else {
        const files = payload.skipped === true ? [] : o.d.attachments.forOwner('preview', attempt.artifactId);
        if (!files.length && screenFreePreview(o, payload)) {
          notes = notes.filter(({ note }) => note.kind !== 'no_screenshots' || note.title !== item.title);
          continue;
        }
        notes.push(files.length
          ? { note: { kind: 'screenshots', title: item.title, count: files.length, failed: Number(payload.failed) || 0, decision: false, screens: previewScreens(o, attempt.artifactId) }, attachmentIds: files.map((file) => file.id) }
          : { note: { kind: 'no_screenshots', title: item.title, error: payload.error == null ? null : String(payload.error) }, attachmentIds: [] });
      }
    }
  }
  // The reviews that approved each phase's last attempt: their findings were not for fixing.
  const reviews = o.d.db.prepare(`
      SELECT a.name, json_array_length(r.findings) AS findings
      FROM reviews r JOIN phase_attempts pa ON pa.id = r.attempt_id JOIN agents a ON a.id = r.reviewer_agent_id
      WHERE r.verdict = 'approved' AND pa.run_id IN (SELECT value FROM json_each(?))
        AND pa.attempt = (SELECT max(x.attempt) FROM phase_attempts x WHERE x.run_id = pa.run_id AND x.phase = pa.phase)
      ORDER BY r.created_at, r.rowid
    `).all(JSON.stringify(runs)) as Array<{ name: string; findings: number }>;
  const commit = end.state === 'merged'
    ? (o.d.db.prepare(`
          SELECT merge_sha FROM integrations WHERE work_item_id IN (SELECT value FROM json_each(?)) AND state = 'completed' AND merge_sha IS NOT NULL
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        `).get(JSON.stringify(leaves)) as { merge_sha: string } | undefined)?.merge_sha ?? null
    : null;
  // Go-live may have said something already (a merge into another branch); otherwise it is coming when it is on.
  const said = notes.map((n) => n.note).filter((n): n is GoLiveNote => ['published', 'publish_waiting', 'publish_failed', 'publish_other_branch'].includes(n.kind)).at(-1);
  const coming = end.state === 'merged' && end.branch === project.defaultBranch && o.d.goLive?.()?.status(project.id).state === 'on';
  const live: HandoffLive | null = said ? handoffLive(said) : coming ? { state: 'pending' } : null;
  const use = new GitAttribution({ db: o.d.db, workItems: o.d.workItems, agents: o.d.agents }).task(task.id, leaves);
  const { note, attachmentIds } = handoffNote(task, notes, {
    end,
    openPoints: leaves.flatMap((id) => itemOpenPoints(o.d.db, id).map((point) => ({ title: o.d.workItems.get(id).title, gate: point.gate, lines: point.lines }))),
    live,
    reviewers: [...new Set(reviews.map((r) => r.name))],
    reviewNotes: reviews.reduce((sum, r) => sum + r.findings, 0),
    workItemId: task.workItemIds[0] ?? null,
    gitItemId: leaves[0] ?? null,
    commit,
    tokens: use.tokens.inputReported || use.tokens.outputReported ? use.tokens.inputTokens + use.tokens.outputTokens : null,
    people: use.names,
    roadmap: roadmapLines(o, task),
    goalsUnconfirmed: o.projectGoals(task.projectId)?.drafted === true,
    assumed: o.d.knowledge ? assumedHubDecisions(o.d.knowledge, task.projectId, task.conversationId) : [],
  });
  transaction(o.d.db, () => {
    if (existing) {
      o.d.db.prepare('UPDATE chat_messages SET content = ?, note = ?, completed_at = ? WHERE id = ?')
        .run(noteContent(note), JSON.stringify(note), now(), existing.id);
      o.d.db.prepare("DELETE FROM attachment_links WHERE owner_type = 'chat_message' AND owner_id = ?").run(existing.id);
      o.d.attachments.link(attachmentIds, 'chat_message', existing.id);
      o.d.db.prepare('UPDATE chat_conversations SET updated_at = ? WHERE id = ?').run(now(), task.conversationId);
      o.d.events.append({ projectId: task.projectId, type: 'chat.note', payload: { conversationId: task.conversationId, taskId, messageId: existing.id }, actor });
    } else noteOf(o, task, note, actor, attachmentIds);
    const messageId = existing?.id ?? savedHandoff(o, taskId)?.id;
    if (!messageId) throw new DomainError('conflict', m.srv_chat_completion_handoff());
    o.d.events.append({ projectId: task.projectId, type: 'chat.handoff_verified', payload: { taskId, messageId, fingerprint }, actor });
  });
}

/** Compact provenance for card reuse, kept in the existing event log rather than the UI note. */
function handoffFingerprint(o: ChatService, task: ChatTask): string {
  const evidence = leafIds(o, task).map((id) => {
    const item = o.d.workItems.get(id);
    const run = o.d.orchestrator.latestRun(id);
    const attempts = run ? o.d.db.prepare(`
        SELECT pa.id, pa.phase, pa.state, pa.artifact_id, a.content_hash,
          (SELECT max(e.id) FROM events e WHERE e.type IN ('tests.finished', 'preview.finished')
            AND json_extract(e.payload, '$.artifactId') = pa.artifact_id) AS result_event
        FROM phase_attempts pa LEFT JOIN artifacts a ON a.id = pa.artifact_id
        WHERE pa.run_id = ? AND pa.attempt = (SELECT max(x.attempt) FROM phase_attempts x WHERE x.run_id = pa.run_id AND x.phase = pa.phase)
        ORDER BY pa.phase
      `).all(run.id) : [];
    return { id, requirements: requirementsHash(item), run: run && { id: run.id, completed: run.updatedAt, phases: run.phases, steps: run.steps }, attempts };
  });
  return createHash('sha256').update(JSON.stringify({ format: 2, spec: task.spec, title: task.title, summary: task.summary, evidence })).digest('hex');
}

function savedHandoff(o: ChatService, taskId: string): { id: string; note: TaskHandoff; fingerprint: string | null } | null {
  const row = o.d.db.prepare(`
      SELECT m.id, m.note, (SELECT json_extract(e.payload, '$.fingerprint') FROM events e
        WHERE e.type = 'chat.handoff_verified' AND json_extract(e.payload, '$.messageId') = m.id ORDER BY e.id DESC LIMIT 1) AS fingerprint
      FROM chat_messages m WHERE m.task_id = ? AND m.kind = 'note' AND json_extract(m.note, '$.kind') = 'handoff'
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    `).get(taskId) as { id: string; note: string; fingerprint: string | null } | undefined;
  return row ? { ...row, note: JSON.parse(row.note) as TaskHandoff } : null;
}

/**
 * The Roadmap criteria a task's work served (Roadmap design C25), each as it stands: proven on the
 * merged code, waiting for the check after the merge, not proven with why, or with no check yet.
 */
function roadmapLines(o: ChatService, task: ChatTask): HandoffCriterion[] {
  const roadmap = o.d.roadmap;
  if (!roadmap || !o.d.roadmapEvidence) return [];
  const seen = new Set<string>();
  const parts = task.workItemIds.flatMap((id) => servedParts(roadmap, task.projectId, id)).flatMap((p) => p.criteria.map((c) => ({ path: p.path, ...c })))
    .filter((c) => !seen.has(c.id) && Boolean(seen.add(c.id)));
  if (!parts.length) return [];
  const progress = computeProgress({ items: roadmap.items(task.projectId), criteria: roadmap.criteria(task.projectId), verifications: o.d.roadmapEvidence.verifications(task.projectId), checks: o.d.roadmapEvidence.currentChecks(task.projectId, undefined, 'all'), links: roadmap.links(task.projectId) });
  return parts.map((c): HandoffCriterion => {
    const mark = progress.criteria[c.id];
    const state = mark?.state === 'verified' || mark?.state === 'confirmed' ? 'proven' : mark?.state === 'waiting_merge' ? 'waiting' : mark?.state === 'failed' ? 'failed' : 'open';
    return { path: c.path, criterion: c.text, state, reason: state === 'failed' ? mark?.evidence?.reason ?? null : null };
  });
}

/** A check run after a merge ended (roadmap/verifier.ts): the hand-off cards of the work it checked say how the criteria stand now. */
export function noteRoadmapChecked(o: ChatService, workItemId: string): void {
  if (!o.d.db.isOpen) return;
  const rows = o.d.db.prepare("SELECT DISTINCT t.id FROM chat_tasks t, json_each(t.work_item_ids) j WHERE j.value = ?").all(workItemId) as Array<{ id: string }>;
  for (const { id } of rows) {
    const task = o.tasks.get(id);
    const row = o.d.db.prepare("SELECT id, note FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') = 'handoff' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(task.id) as { id: string; note: string } | undefined;
    if (!row) continue;
    const lines = roadmapLines(o, task);
    const note: TaskHandoff = { ...(JSON.parse(row.note) as TaskHandoff), roadmap: lines };
    transaction(o.d.db, () => {
      o.d.db.prepare('UPDATE chat_messages SET content = ?, note = ? WHERE id = ?').run(noteContent(note), JSON.stringify(note), row.id);
      o.d.events.append({ projectId: task.projectId, type: 'chat.note', payload: { conversationId: task.conversationId, taskId: task.id }, actor: 'runtime' });
    });
  }
}

/** Go-live settled after the task's hand-off: the card says where the work went. */
function handoffGoesLive(o: ChatService, task: ChatTask, live: HandoffLive, actor: string): void {
  const row = o.d.db.prepare("SELECT id, note FROM chat_messages WHERE task_id = ? AND kind = 'note' AND json_extract(note, '$.kind') = 'handoff' ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(task.id) as { id: string; note: string } | undefined;
  if (!row) return;
  const note: TaskHandoff = { ...(JSON.parse(row.note) as TaskHandoff), live };
  transaction(o.d.db, () => {
    o.d.db.prepare('UPDATE chat_messages SET content = ?, note = ? WHERE id = ?').run(noteContent(note), JSON.stringify(note), row.id);
    o.d.events.append({ projectId: task.projectId, type: 'chat.note', payload: { conversationId: task.conversationId, taskId: task.id }, actor });
  });
}

/** Parts being merged right now, so a heartbeat never starts a second merge of one. */
const landing = new Set<string>();

/**
 * An autonomous task's work item that finished while others still work goes into the default
 * branch at once, through the same checked integration, so other work builds on it and a stuck
 * sibling holds back nothing that is done. Only once its own dependencies are there; anything
 * that does not merge cleanly here is tried again on the heartbeat (openMerges.ts) and at the task's
 * end (merge). `starting` runs right before the merge does, once nothing holds it back.
 */
export async function mergeFinished(o: ChatService, taskId: string, workItemId: string, starting?: () => void): Promise<void> {
  if (landing.has(workItemId) || o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false || o.mergingTasks.has(taskId)) return;
  const task = o.bindProjectLead(o.tasks.get(taskId));
  if (task.autonomy !== 'autonomous' || !['running', 'unblocking', 'awaiting_unblock'].includes(task.status) || !o.mayDecide(task)) return;
  const item = o.d.workItems.get(workItemId);
  if (item.state !== 'done' || item.type === 'epic') return;
  if (landed(o, item.id)) return;
  landing.add(item.id);
  try {
    if (!(await dependenciesIn(o, item))) return;
    starting?.();
    const run = o.d.orchestrator.latestRun(item.id);
    const fullTests = run?.phases.some((phase) => PHASES[phase].kind === 'test' && run.steps?.[phase]?.tests?.scope === 'all');
    await o.d.integration.integrate(item.id, 'orchestrator', { targetBranch: o.d.projects.get(task.projectId).defaultBranch, automatic: true, ...(fullTests ? { testScope: 'all' as const } : {}) });
  } catch (error) {
    // The task's own merge at its end meets the same problem and handles it as always.
    o.d.events.append({ projectId: task.projectId, type: 'chat.early_merge_skipped', payload: { taskId, workItemId: item.id, reason: error instanceof Error ? error.message : String(error) }, actor: 'orchestrator' });
  } finally { landing.delete(item.id); }
}

const landed = (o: ChatService, id: string) => o.d.integration.list(id).some((i) => i.state === 'completed' || i.state === 'nothing_to_integrate');

/** Every dependency is in the default branch, or comes in with the item's own branch. */
export async function dependenciesIn(o: ChatService, item: WorkItem): Promise<boolean> {
  for (const d of o.d.workItems.dependencies(item.id)) if (d.type !== 'epic' && !landed(o, d.id) && !(await carriesConflicted(o, item.id, d))) return false;
  return true;
}

/** The item's branch holds this finished dependency, whose own merge only met a conflict: merging the item lands both. */
async function carriesConflicted(o: ChatService, itemId: string, dependency: WorkItem): Promise<boolean> {
  const [own, theirs] = [o.d.worktrees.forWorkItem(itemId), o.d.worktrees.forWorkItem(dependency.id)];
  if (!own || !theirs || dependency.state !== 'done' || o.d.integration.list(dependency.id).at(-1)?.state !== 'conflict') return false;
  const { repoPath } = o.d.projects.get(dependency.projectId);
  return (await git(repoPath, ['merge-base', '--is-ancestor', `refs/heads/${theirs.branch}`, `refs/heads/${own.branch}`], { allowFailure: true })).exitCode === 0;
}

/** Merges every finished work item of the task, in the order it was split into. */
export async function merge(o: ChatService, taskId: string, actor: string, automatic = false): Promise<void> {
  if (o.stopped || !o.d.db.isOpen || o.mergingTasks.has(taskId)) return;
  o.mergingTasks.add(taskId);
  try {
    const current = o.tasks.get(taskId);
    if (!['running', 'awaiting_merge'].includes(current.status)) return;
    const problem = o.completionReason(current);
    if (problem) return holdCompletion(o, current, problem, actor);
    const task = o.tasks.update(taskId, { status: 'merging', question: null }, actor);
    const branch = await o.mergeBranch(task);
    if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'merging') return;
    const leaves = task.workItemIds.map((id) => o.d.workItems.get(id)).filter((i) => i.type !== 'epic');
    const problems: MergeProblem[] = [];
    /** The problems of items that went on with open points and whose merge check did not pass. */
    const unverified: MergeProblem[] = [];
    /** The problems that are an item's first conflict with the target: a resolution round brings the target in. */
    const conflicts = new Map<MergeProblem, { item: WorkItem; files: number; integrationId: string }>();
    for (const item of leaves) {
      if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'merging') return;
      const receiptsBefore = o.d.integration.list(item.id).length;
      try {
        const landed = await o.integratedOn(task, branch, [item.id]);
        if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'merging') return;
        if (landed) continue;
        if (automatic) {
          const fresh = o.bindProjectLead(o.tasks.get(taskId));
          if (!o.mayDecide(fresh) || fresh.autonomy === 'approval' || fresh.autonomy === 'auto' && fresh.spec?.askBeforeMerge) return askMerge(o, fresh, branch);
        }
        const run = o.d.orchestrator.latestRun(item.id);
        const fullTests = run?.phases.some((phase) => PHASES[phase].kind === 'test' && run.steps?.[phase]?.tests?.scope === 'all');
        const currentIntegration = () => {
          if (o.stopped || !o.d.db.isOpen) return false;
          const fresh = o.tasks.get(taskId);
          return fresh.status === 'merging' && fresh.autonomy !== 'approval'
            && !(fresh.autonomy === 'auto' && fresh.spec?.askBeforeMerge) && o.mayDecide(fresh) && !o.completionReason(fresh);
        };
        // A sibling's completed repair must not turn a retained uncertain outcome
        // into an ordinary automatic retry. Known conflicts are resolved by their
        // own run; passing receipts retain the targeted continuation contract.
        const previous = task.failure?.kind === 'merge_failed' ? o.d.integration.list(item.id).at(-1) : undefined;
        if (automatic && task.failure?.kind === 'merge_failed' && (!previous || previous.state === 'tests_failed')) {
          const resumed = previous && await o.d.integration.resumeVerified(item.id, previous.id, actor, {
            targetBranch: branch, ...(fullTests ? { testScope: 'all' as const } : {}),
            current: currentIntegration,
          });
          if (resumed?.state === 'completed' || resumed?.state === 'nothing_to_integrate') continue;
          const latest = o.d.integration.list(item.id).at(-1);
          const problem: MergeProblem = { title: item.title, state: latest?.state ?? 'unknown' };
          problems.push(problem);
          if (latest?.state === 'conflict') conflicts.set(problem, { item, integrationId: latest.id, files: Array.isArray(latest.details.files) ? latest.details.files.length : 0 });
          continue;
        }
        const result = await o.d.integration.integrate(item.id, actor, { targetBranch: branch, automatic,
          ...(automatic ? { current: currentIntegration } : {}), ...(fullTests ? { testScope: 'all' as const } : {}) });
        if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'merging') return;
        if (result.state !== 'completed' && result.state !== 'nothing_to_integrate') {
          const problem: MergeProblem = { title: item.title, state: result.state };
          problems.push(problem);
          if (result.state === 'tests_failed' && itemOpenPoints(o.d.db, item.id).length) unverified.push(problem);
          if (result.state === 'conflict') conflicts.set(problem, { item, integrationId: result.id, files: (result.details.files as string[] | undefined)?.length ?? 0 });
        }
      } catch (error) {
        if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'merging') return;
        // A gate's no before any receipt: nothing ran, so a later retry repeats nothing (failed-merge sweep).
        // A merge no check verified together is the person's to accept, not a gate to try again.
        const refused = error instanceof DomainError && error.details?.reason !== 'unverified_merge' && o.d.integration.list(item.id).length === receiptsBefore;
        const problem: MergeProblem = { title: item.title, error: (error as Error).message, ...(refused ? { workItemId: item.id, refused: true as const } : {}) };
        problems.push(problem);
        if (error instanceof DomainError && error.details?.reason === 'unverified_merge' && itemOpenPoints(o.d.db, item.id).length) unverified.push(problem);
      }
    }
    if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'merging') return;
    if (problems.length && conflicts.size === problems.length) {
      await bringUpToDate(o, taskId, branch, [...conflicts.values()], actor);
    } else if (automatic && problems.length && !conflicts.size && unverified.length === problems.length) {
      // Work that went on with open points and does not pass the merge check is done on its branch: it never makes the
      // target worse by itself, and the person merges it when they accept what stayed open.
      o.tasks.update(taskId, { status: 'running', question: null }, actor);
      finishTask(o, taskId, { state: 'not_merged' }, { kind: 'not_merged' }, actor);
    } else if (problems.length) {
      o.tasks.update(taskId, { status: 'failed', failure: { kind: 'merge_failed', branch, problems } }, actor);
      noteOf(o, task, { kind: 'merge_problems', branch, problems }, actor);
      o.handoff(taskId, { state: 'merge_problems', branch, problems }, actor);
    } else {
      await o.finishMergedTask(taskId, { state: 'merged', branch }, { kind: 'merged', branch }, actor);
    }
  } finally {
    o.mergingTasks.delete(taskId);
  }
}

/**
 * An item whose branch conflicts with the target is brought up to date by its own run: the
 * target is queued as its worktree's pending merge (worktrees.ts queueMerge) and the run's
 * merge-resolution phase brings it in and resolves the conflicts as it does a dependency branch,
 * reviewed and tested as any change. The exact integration receipt deduplicates the resolution;
 * a later target revision is new work under the same task authority and execution allowance.
 */
async function bringUpToDate(o: ChatService, taskId: string, branch: string, conflicts: Array<{ item: WorkItem; files: number; integrationId: string }>, actor: string): Promise<void> {
  const task = o.tasks.update(taskId, { status: 'running', question: null }, actor);
  for (const { item, files, integrationId } of conflicts) {
    if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'running') return;
    noteOf(o, task, { kind: 'merge_conflict', title: item.title, branch, files }, actor);
    try {
      await o.d.orchestrator.resolveMerge(item.id, integrationId, actor, { commitmentTaskId: taskId });
    } catch (error) {
      if (o.stopped || !o.d.db.isOpen || o.tasks.get(taskId).status !== 'running') return;
      noteOf(o, task, { kind: 'start_failed', title: item.title, error: (error as Error).message }, actor);
    }
  }
}
