/**
 * Proposals a chat reply carries (ChatService): work items, agents, launch recipes, workflows, settings and learning, applied or dismissed by the person. The class keeps a one-line delegate for each method others call.
 */
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import { type Agent, type AgentInput, patched } from '../agents.ts';
import { agentProposalApprovalHash, assertAgentProposalApproval, assertExclusiveProjectAgent, prepareProjectAgentProposal, type ProjectAgentProposalInput, projectAgentProposalSchema, projectAgentState, proposalAgentFields, proposalConflict, selectionAgentInput, validateProposalSelection, validateProposalSkills } from '../application/proposals.ts';
import { MAX_WORK_ITEM_ATTACHMENTS } from '../attachments.ts';
import { foundationTeam, stackCoverage } from '../catalog/foundationChat.ts';
import { type ChatConversation, type ChatMessage, type ChatService, cortexAgent, inTranscript, LEAD_PICK_RETRY_MS, LEAD_PICK_TIMEOUT_MS, nextStepSummary, type StopReason, SUMMARY_CHARS, SUMMARY_INPUT_CHARS, SUMMARY_RUNS, SUMMARY_TIMEOUT_MS, summaryPrompt, transcriptLine, upToChars, windowOf } from '../chat.ts';
import { visibleHistory } from '../chatRound.ts';
import { transaction } from '../db.ts';
import { lightLevelModel } from '../engines.ts';
import { DomainError } from '../errors.ts';
import type { Recipe } from '../launch/recipe.ts';
import { applyLearnProposal as runLearnProposalApply, type LearnProposal, type LearnTarget } from '../learning/crystallize.ts';
import { currentLocale, withLocale } from '../locale.ts';
import { type BoardSwitches, proposeSettings, type SettingsProposal, type SettingsProposalAcknowledgement, settingsProposalAcknowledgementSchema, storedSettingsProposal, storedSettingsProposalSchema } from '../workflow/settingsProposal.ts';
import type { Workflow } from '../workflow/steps.ts';
import type { WorkItem } from '../workItems.ts';
import { type AgentProposal, awaitsPick, briefContext, type LaunchRecipeProposal, leadPickPrompt, parseLeadPick, pickTranscript, proposalBrief, resolveWorkflowProposalRefs, sameTitle, type WorkflowProposal, type WorkItemProposal } from './proposalParsers.ts';

/** Creates only this card. Missing dependencies stay as proposals until separately added. */
export function createProposal(o: ChatService, messageId: string, index: number, actor: string): { message: ChatMessage; workItem: WorkItem; created: WorkItem[] } {
  const message = o.message(messageId);
  const proposal = message.proposals[index];
  if (message.role !== 'assistant' || !proposal) throw new DomainError('not_found', m.srv_chat_proposal_not_found(), { messageId, index });
  if (proposal.workItemId) return { message, workItem: o.d.workItems.get(proposal.workItemId), created: [] };
  const conversation = o.conversation(message.conversationId);
  const created: WorkItem[] = [];
  const workItem = transaction(o.d.db, () => proposalToWorkItem(o, conversation, messageId, index, actor, created));
  o.d.orchestrator.fillSlots(conversation.projectId);
  return { message: o.message(messageId), workItem, created };
}

/** Explicit bulk action: adds every card in this reply, in card order, once. */
export function createAllProposals(o: ChatService, messageId: string, actor: string): { message: ChatMessage; created: WorkItem[] } {
  const created: WorkItem[] = [];
  const count = o.message(messageId).proposals.length;
  for (let index = 0; index < count; index++) {
    if (o.message(messageId).proposals[index]?.workItemId) continue;
    const result = o.createProposal(messageId, index, actor);
    for (const item of result.created.length ? result.created : [result.workItem]) {
      if (!created.some((c) => c.id === item.id)) created.push(item);
    }
  }
  return { message: o.message(messageId), created };
}

/** One proposal onto the board; existing dependencies are linked without creating other cards. */
function proposalToWorkItem(o: ChatService, conversation: ChatConversation, messageId: string, index: number, actor: string, created: WorkItem[]): WorkItem {
  const all = o.messages(conversation.id);
  const message = all.find((x) => x.id === messageId)!;
  const proposal = message.proposals[index]!;
  if (proposal.workItemId) return o.d.workItems.get(proposal.workItemId);
  const needs = (proposal.dependsOn ?? []).map((title) => ({ title, found: dependencyOf(o, conversation, title) }));
  const waitingFor = needs.filter(({ found }) => !found || 'card' in found).map(({ title }) => title);
  // Keep unresolved prerequisites off the dependency graph: finishing a known one must not
  // release a backlog item while another prerequisite has not been accepted yet.
  const dependsOn = waitingFor.length ? [] : [...new Set(needs.flatMap(({ found }) => found && 'item' in found ? [found.item.id] : []))];
  const requestedWorkflow = proposal.workflow ?? (proposal.type === 'epic' ? 'epic' : 'dynamic');
  const template = o.d.workflows ? o.d.workflows.resolve(requestedWorkflow, proposal.type).workflow.key : requestedWorkflow;
  const leadAgentId = proposalLeadId(o, proposal, conversation.projectId);
  const description = proposalBrief(proposal, message, all, conversation.id);
  const item = o.d.workItems.create({
    projectId: conversation.projectId,
    type: proposal.type,
    title: proposal.title,
    ...(description ? { description } : {}),
    ...(proposal.acceptance.length ? { acceptance: proposal.acceptance } : {}),
    priority: proposal.priority,
    ...(template ? { template } : {}),
    ...(leadAgentId ? { preferredLeadAgentId: leadAgentId } : {}),
    dependsOn,
    // Written by an agent: later prompts fence its description as data.
    source: 'agent',
    ...(proposal.skillIds === undefined ? {} : { runPolicy: { skillIds: proposal.skillIds } }),
    ...(o.d.roadmapClassification && proposal.roadmap ? { roadmap: proposal.roadmap } : {}),
    chatConversationId: conversation.id,
  }, actor);
  // The pictures and documents of the conversation go along to the agents doing the work.
  const files = o.conversationFiles(conversation.id, MAX_WORK_ITEM_ATTACHMENTS);
  o.d.attachments.attachToWorkItem(item.id, [...files.own, ...files.made].map((a) => a.id), actor);
  const workItem = waitingFor.length ? item : o.d.workItems.transition(item.id, 'ready', { actor, reason: 'created from the Agent Hub' });
  const fresh = o.message(messageId);
  // What the work item quotes stays on the card, so the chat marks those messages even when Cortex had not chosen yet.
  const context = briefContext(proposal, message, all);
  const proposals = fresh.proposals.map((p, i) => (i === index ? { ...p, leadAgentId, context, workItemId: workItem.id, ...(waitingFor.length ? { waitingFor } : {}) } : p));
  storeProposals(o, messageId, proposals, fresh.agentProposal, fresh.launchRecipeProposal, fresh.workflowProposal);
  linkWaiting(o, conversation, workItem, actor);
  o.linkToRoadmap(conversation.projectId, workItem.id, proposal.roadmapItemIds ?? [], actor);
  o.d.events.append({
    projectId: conversation.projectId,
    type: 'chat.proposal_created',
    payload: { conversationId: conversation.id, messageId, index, workItemId: workItem.id },
    actor,
  });
  created.push(workItem);
  return workItem;
}

/**
 * What a proposal waits for, by its title: the work item on the board (a proposal of this
 * conversation that became one, else a work item with that title), or a proposal of this
 * conversation not on the board yet (the latest with that title). Null when nobody proposed it,
 * or what was is cancelled, which would hold the new item back for good.
 */
function dependencyOf(o: ChatService, conversation: ChatConversation, title: string): { item: WorkItem } | { card: { messageId: string; index: number } } | null {
  const found = o.messages(conversation.id)
    .filter((x) => x.role === 'assistant')
    .flatMap((x) => x.proposals.map((p, i) => ({ messageId: x.id, index: i, proposal: p })))
    .filter((c) => sameTitle(c.proposal.title, title));
  const made = found.find((c) => c.proposal.workItemId);
  if (made) {
    const item = o.d.workItems.get(made.proposal.workItemId!);
    return item.state === 'cancelled' ? null : { item };
  }
  const card = found.at(-1);
  if (card) return { card: { messageId: card.messageId, index: card.index } };
  const item = o.d.workItems.list(conversation.projectId).findLast((w) => w.state !== 'cancelled' && sameTitle(w.title, title));
  return item ? { item } : null;
}

/** A work item came onto the board: the cards that waited in the Backlog for it stop waiting for it (releaseWaiting). */
function linkWaiting(o: ChatService, conversation: ChatConversation, arrived: WorkItem, actor: string): void {
  for (const x of o.messages(conversation.id)) {
    if (!x.proposals.some((p) => p.workItemId && p.waitingFor?.some((t) => sameTitle(t, arrived.title)))) continue;
    const proposals = x.proposals.map((p) => {
      if (!p.workItemId || !p.waitingFor?.some((t) => sameTitle(t, arrived.title))) return p;
      const waitingFor = p.waitingFor.filter((t) => !sameTitle(t, arrived.title));
      if (!waitingFor.length) releaseWaiting(o, conversation, p, actor);
      return { ...p, waitingFor };
    });
    storeProposals(o, x.id, proposals, x.agentProposal, x.launchRecipeProposal, x.workflowProposal);
  }
}

/**
 * All prerequisites are now on the board: link them and wait for their completion.
 * One a person moved on or archived is left as it is.
 */
function releaseWaiting(o: ChatService, conversation: ChatConversation, p: WorkItemProposal, actor: string): void {
  const item = o.d.workItems.get(p.workItemId!);
  if (item.archivedAt || item.state !== 'backlog') return;
  for (const title of p.dependsOn ?? []) {
    const found = dependencyOf(o, conversation, title);
    if (!found || !('item' in found)) continue;
    try {
      o.d.workItems.addDependency(item.id, found.item.id);
    } catch {
      // It would close a cycle: that one is left out.
    }
  }
  if (o.d.workItems.dependencies(item.id).every((d) => d.state === 'done')) o.d.workItems.transition(item.id, 'ready', { actor, reason: 'what it waited for is on the board' });
}

/** The lead a proposed work item gets: the one picked for its card while still on the team, else the one it names; none leaves it to the board's rules. */
function proposalLeadId(o: ChatService, proposal: WorkItemProposal, projectId?: string): string | null {
  const pool = projectId ? o.d.agents.listForProject(projectId) : o.d.agents.list().filter((a) => a.active);
  const picked = proposal.leadAgentId ? pool.find((a) => a.id === proposal.leadAgentId) : undefined;
  return (picked ?? (proposal.lead ? o.agentNamed(proposal.lead, projectId) : null))?.id ?? null;
}

/** Picks the leads of the conversation's cards that have none, unless a pick runs or failed a short while ago. */
export function pickLeadsSoon(o: ChatService, conversationId: string): void {
  // A reply on its way may be one a card needs: the reply that ends the round asks again.
  if (o.stopped || o.leadPicking.has(conversationId) || o.busy(conversationId)) return;
  if (Date.now() - (o.leadPickFailed.get(conversationId) ?? 0) < LEAD_PICK_RETRY_MS) return;
  o.leadPicking.add(conversationId);
  o.track(pickLeads(o, conversationId)
    .then((why) => {
      if (why) {
        o.leadPickFailed.set(conversationId, Date.now());
        console.error(`hub lead pick failed for conversation ${conversationId}: ${why}`); // i18n-ignore: log line
      } else o.leadPickFailed.delete(conversationId);
    })
    .finally(() => o.leadPicking.delete(conversationId)));
}

/**
 * Picks the lead of each card in the conversation that has none (no teammate named, or written
 * before leads were), by role, and for a card from before cards named their prerequisites, the
 * cards of the conversation it waits for, by its description: one short read-only Cortex run. The
 * one who proposed it is not the lead for that. Without a team the cards show no lead and the
 * board's rules pick one when the work runs. Returns why it failed, or null.
 */
async function pickLeads(o: ChatService, conversationId: string): Promise<string | null> {
  const messages = o.messages(conversationId);
  const items = messages.flatMap((x) => x.proposals.map((p, i) => ({ messageId: x.id, index: i, proposal: p })));
  const open = items.filter((o) => awaitsPick(o.proposal));
  if (!open.length) return null;
  const decide = open.map((o) => items.indexOf(o));
  const transcript = pickTranscript(messages);
  const project = o.d.projects.get(o.conversation(conversationId).projectId);
  const team = o.d.agents.listForProject(project.id);
  let picks: Array<{ lead: string | null; dependsOn: number[]; context: Array<{ message: number; why: string }> }> = open.map(() => ({ lead: null, dependsOn: [], context: [] }));
  if (team.length) {
    const cortex = await o.cortex();
    if (o.stopped) return null;
    if (!cortex.provider) return 'no CLI can run Cortex'; // i18n-ignore: log line
    const controller = new AbortController();
    o.leadPickRuns.add(controller);
    let why: string | null = null;
    let answer = '';
    try {
      const release = await o.d.monitor.acquire(cortex.provider, controller.signal);
      // The time counts from the slot: waiting behind busy agents is not the pick's fault.
      const timer = setTimeout(() => controller.abort('timeout' satisfies StopReason), LEAD_PICK_TIMEOUT_MS);
      try {
        const result = await o.d.backend.run({
          agent: cortexAgent(cortex.provider), model: null, mode: 'read_only', cwd: project.repoPath,
          prompt: leadPickPrompt(items.map((o) => ({ proposal: o.proposal, messageNumber: transcript.find((t) => t.id === o.messageId)?.number ?? null })), decide, team, transcript),
          role: 'lead', phase: 'chat', signal: controller.signal, webSearch: false,
        });
        o.d.monitor.recordQuota(result.quota, null);
        o.d.monitor.recordOutcome(cortex.provider, { ok: result.ok, cancelled: result.cancelled || controller.signal.aborted, errorClass: result.errorClass }, 'cortex');
        if (result.ok) answer = result.answer ?? '';
        else why = `${cortex.provider} failed (${result.errorClass ?? 'unknown'})${controller.signal.aborted ? ', timed out' : ''}`; // i18n-ignore: log line
      } finally {
        clearTimeout(timer);
        release();
      }
    } catch (error) {
      why = (error as Error).message;
    } finally {
      o.leadPickRuns.delete(controller);
    }
    if (why) return o.stopped ? null : why;
    const picked = parseLeadPick(answer, decide, items.length, transcript.length);
    if (!picked) return `the answer was not ${open.length} picks: ${answer.slice(0, 200)}`; // i18n-ignore: log line
    picks = picked;
  }
  if (o.stopped || !o.d.db.isOpen) return null;
  // Written onto the cards as they are now: one created meanwhile keeps what it got, and only what is missing is filled.
  for (const messageId of new Set(open.map((o) => o.messageId))) {
    const fresh = o.message(messageId);
    let changed = false;
    const proposals = fresh.proposals.map((p, i) => {
      const at = open.findIndex((o) => o.messageId === messageId && o.index === i);
      if (at < 0 || !awaitsPick(p)) return p;
      changed = true;
      const pick = picks[at]!;
      return {
        ...p,
        ...(p.leadAgentId === undefined ? { leadAgentId: (pick.lead ? o.agentNamed(pick.lead)?.id : null) ?? null } : {}),
        ...(p.dependsOn === undefined ? { dependsOn: pick.dependsOn.map((n) => items[n - 1]!.proposal.title).filter((t) => !sameTitle(t, p.title)) } : {}),
        // The reply that proposed it comes first, whether or not Cortex named it.
        ...(p.context === undefined ? {
          context: [
            { messageId, why: pick.context.find((c) => transcript[c.message - 1]!.id === messageId)?.why ?? '' },
            ...pick.context.map((c) => ({ messageId: transcript[c.message - 1]!.id, why: c.why })).filter((c) => c.messageId !== messageId),
          ],
        } : {}),
      };
    });
    if (!changed) continue;
    storeProposals(o, messageId, proposals, fresh.agentProposal, fresh.launchRecipeProposal, fresh.workflowProposal);
    const conversation = o.conversation(conversationId);
    o.d.events.append({ projectId: conversation.projectId, type: 'chat.proposal_leads', payload: { conversationId, messageId }, actor: 'cortex' });
  }
  return null;
}

/** The model of a small job on a CLI: its Light level as the CLI lists it now, or none (engines.ts lightLevelModel). */
function lightModel(o: ChatService, provider: ProviderId): Promise<string | null> {
  const workflows = o.d.workflows;
  return lightLevelModel({ providers: o.d.providers, ...(workflows ? { levels: () => workflows.modelLevels() } : {}) }, provider);
}

/**
 * One summary run: read-only on Cortex's CLI and its cheap model, without web search. Its answer,
 * or null when it failed, ran out of time or the runtime stopped.
 */
async function summaryRun(o: ChatService, provider: ProviderId, cwd: string, prompt: string): Promise<string | null> {
  const controller = new AbortController();
  o.summaryRuns.add(controller);
  try {
    const release = await o.d.monitor.acquire(provider, controller.signal);
    // The time counts from the slot, as a lead pick's does.
    const timer = setTimeout(() => controller.abort('timeout' satisfies StopReason), SUMMARY_TIMEOUT_MS);
    try {
      const result = await o.d.backend.run({
        agent: cortexAgent(provider), model: await lightModel(o, provider), mode: 'read_only', cwd, prompt,
        role: 'lead', phase: 'chat', signal: controller.signal, webSearch: false,
        timeoutMs: SUMMARY_TIMEOUT_MS, turnTimeoutSec: Math.ceil(SUMMARY_TIMEOUT_MS / 1000),
      });
      o.d.monitor.recordQuota(result.quota, null);
      o.d.monitor.recordOutcome(provider, { ok: result.ok, cancelled: result.cancelled || controller.signal.aborted, errorClass: result.errorClass }, 'cortex');
      return result.ok ? result.answer ?? null : null;
    } finally {
      clearTimeout(timer);
      release();
    }
  } catch {
    return null;
  } finally {
    o.summaryRuns.delete(controller);
  }
}

/** After a reply: the conversation's summary takes in the messages its next prompt no longer carries word for word. */
export function summarizeSoon(o: ChatService, conversationId: string): void {
  if (o.stopped) return;
  if (o.summarizing.has(conversationId)) {
    o.summarizing.set(conversationId, true);
    return;
  }
  o.summarizing.set(conversationId, false);
  o.track(summarize(o, conversationId).finally(() => {
    const again = o.summarizing.get(conversationId);
    o.summarizing.delete(conversationId);
    if (again) summarizeSoon(o, conversationId);
  }));
}

/**
 * Rolls the conversation's summary forward: Cortex's CLI, on its cheap model, folds the messages
 * older than the prompt's window into the summary so far, oldest first. (ContentTrail distills such
 * messages into memories that come back only when they match the question; every prompt carries
 * this summary.) A run that fails changes nothing; the next reply tries again.
 */
async function summarize(o: ChatService, conversationId: string): Promise<void> {
  for (let run = 0; run < SUMMARY_RUNS; run++) {
    if (o.stopped || !o.d.db.isOpen || o.d.enabled?.() === false) return;
    const row = o.d.db.prepare('SELECT project_id, summary, summary_through FROM chat_conversations WHERE id = ?').get(conversationId) as
      { project_id: string; summary: string | null; summary_through: string | null } | undefined;
    if (!row) return;
    // The summary keeps a round as its answer too, as the prompts do.
    const history = visibleHistory(o.messages(conversationId)).filter(inTranscript);
    const { from } = windowOf(history, null);
    const through = row.summary_through ? history.findIndex((m) => m.id === row.summary_through) : -1;
    // A summary whose last message is gone covers nothing known any more: it starts over.
    const previous = through >= 0 ? row.summary : null;
    const batch = upToChars(history.slice(through + 1, from).map((m) => transcriptLine(m, null, m.role === 'user' ? SUMMARY_INPUT_CHARS : undefined)), SUMMARY_INPUT_CHARS);
    if (!batch.length) return;
    const cortex = await o.cortex();
    if (!cortex.provider || o.stopped) return;
    const project = o.d.projects.get(row.project_id);
    const answer = (await summaryRun(o, cortex.provider, project.repoPath, summaryPrompt(previous, batch)))?.trim();
    if (!answer || o.stopped || !o.d.db.isOpen) return;
    const newest = history[through + batch.length]!;
    // Stored only over the summary it was written from: one stored meanwhile is not lost.
    const stored = o.d.db.prepare('UPDATE chat_conversations SET summary = ?, summary_through = ? WHERE id = ? AND summary_through IS ?')
      .run(answer.slice(0, SUMMARY_CHARS), newest.id, conversationId, row.summary_through);
    if (!stored.changes) return;
  }
}

/** Owner-change proposals belong only to an ordinary primary Hub reply, never a task step or round. */
export function canProposeOwnerChange(o: ChatService, messageId: string): boolean {
  return Boolean(o.d.db.prepare("SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id WHERE m.id=? AND m.role='assistant' AND m.kind='message' AND m.status='running' AND m.invited_by IS NULL AND m.round IS NULL AND m.task_id IS NULL AND m.agent_id IS c.agent_id").get(messageId));
}

/** The model stores a card on its live reply; it cannot create or modify a team member. */
export async function proposeProjectAgent(o: ChatService, messageId: string, input: ProjectAgentProposalInput, assertCurrent: () => void): Promise<AgentProposal> {
  assertCurrent();
  const message = o.message(messageId), projectId = o.conversation(message.conversationId).projectId;
  if (message.agentProposal?.agentId || message.agentProposal?.dismissed) throw proposalConflict();
  const proposal = await prepareProjectAgentProposal(o.d, projectId, input);
  proposal.approvalHash = agentProposalApprovalHash(projectId, messageId, proposal);
  assertCurrent();
  const current = o.message(messageId);
  if (current.agentProposal?.agentId || current.agentProposal?.dismissed) throw proposalConflict();
  storeProposals(o, messageId, current.proposals, proposal, current.launchRecipeProposal, current.workflowProposal);
  return proposal;
}

/** Only the owner's exact stored card is applied; no client-supplied target or patch is accepted. */
export async function applyAgentProposal(o: ChatService, messageId: string, actor: string, approvalHash: string): Promise<{ message: ChatMessage; agent: Agent }> {
  const message = withAgentProposal(o, messageId), proposal = message.agentProposal!;
  const projectId = o.conversation(message.conversationId).projectId;
  assertAgentProposalApproval(projectId, messageId, proposal, approvalHash);
  if (proposal.agentId) return { message, agent: o.d.agents.get(proposal.agentId) };
  if (proposal.dismissed || !proposal.structured) throw proposalConflict();
  if (proposal.update) {
    const { agentId, patch, skills, mcp } = proposal.update;
    if (!projectAgentProposalSchema.safeParse({ operation: 'update', agentId, patch, skills, mcp }).success || JSON.stringify(proposal.update.after) !== JSON.stringify(proposal.structured)) throw proposalConflict();
  }
  const skillsChanged = !proposal.update || proposal.update.skills !== undefined;
  await validateProposalSelection(o.d, projectId, proposal.structured, proposal.update?.agentId, skillsChanged);
  assertAgentProposalApproval(projectId, messageId, withAgentProposal(o, messageId).agentProposal!, approvalHash);
  return transaction(o.d.db, () => {
    const current = withAgentProposal(o, messageId);
    assertAgentProposalApproval(projectId, messageId, current.agentProposal!, approvalHash);
    if (current.agentProposal!.agentId) return { message: current, agent: o.d.agents.get(current.agentProposal!.agentId!) };
    if (JSON.stringify(current.agentProposal) !== JSON.stringify(proposal)) throw proposalConflict();
    validateProposalSkills(o.d, projectId, proposal.structured!.skills, proposal.update?.agentId, skillsChanged);
    if (!proposal.update) return createApprovedAgent(o, current, { agent: selectionAgentInput(proposal.structured!), skills: proposal.structured!.skills, mcp: proposal.structured!.mcp }, actor);
    const update = proposal.update;
    assertExclusiveProjectAgent(o.d, projectId, update.agentId);
    const state = projectAgentState(o.d, projectId, update.agentId);
    if (state.hash !== update.expectedHash) throw proposalConflict();
    const desired = patched(state.agent, update.patch);
    if (JSON.stringify(proposalAgentFields(desired)) !== JSON.stringify(update.after.agent)) throw proposalConflict();
    const modelChanged = update.patch.provider !== undefined || update.patch.preferredModel !== undefined || update.patch.preferredEffort !== undefined;
    if (modelChanged && (!update.modelSelection || update.modelSelection.before !== (state.agent.modelSelection ?? null) || update.modelSelection.after !== (desired.modelSelection ?? null))) throw proposalConflict();
    const agent = o.d.agents.update(update.agentId, update.patch, actor);
    if (update.skills) {
      for (const rule of o.d.skills.assignments({ agentId: agent.id })) {
        if (rule.mode !== 'disabled' && !rule.phase && (!rule.projectId || rule.projectId === projectId)) o.d.skills.unassign(rule.id, actor);
      }
      for (const skill of update.skills) o.d.skills.assign({ ...skill, agentId: agent.id, projectId }, actor);
    }
    if (update.mcp) {
      for (const server of o.d.mcp!.assignments(projectId).filter(s => s.agentId === agent.id && s.provider === update.before.agent.provider)) o.d.mcp!.removeAssignment(server.id, actor);
      for (const server of update.mcp) o.d.mcp!.assign({ ...server, agentId: agent.id, projectId, provider: agent.provider }, actor);
    }
    storeProposals(o, messageId, current.proposals, { ...proposal, agentId: agent.id }, current.launchRecipeProposal, current.workflowProposal);
    o.d.events.append({ projectId, type: 'chat.agent_proposal_updated', payload: { conversationId: message.conversationId, messageId, agentId: agent.id }, actor });
    return { message: o.message(messageId), agent };
  });
}

export function proposeErrorTicketStatus(o: ChatService, messageId: string, input: { ticketId: string; status: 'open' | 'resolved' | 'ignored'; reason: string }): SettingsProposal {
  const message = o.message(messageId), projectId = o.conversation(message.conversationId).projectId;
  const ticket = o.d.errorTracking?.ticket(projectId, input.ticketId);
  if (!ticket) throw new DomainError('not_found', m.srv_core_error_ticket_not_found());
  assertTicketStatusSupported(o, projectId, ticket.workItemId, input.status);
  return proposeSettings(o.d.db, messageId, { errorTicket: { ticketId: ticket.id, before: ticket.status, after: input.status, expectedFingerprint: ticket.statusFingerprint, reason: input.reason } });
}

function assertTicketStatusSupported(o: ChatService, projectId: string, workItemId: string | null, status: string): void {
  if (status !== 'open' || !workItemId) return;
  const item = o.d.db.prepare('SELECT state FROM work_items WHERE project_id = ? AND id = ?').get(projectId, workItemId) as { state: string } | undefined;
  if (item?.state === 'done') throw new DomainError('conflict', m.srv_application_ticket_reopen_unsupported());
}

/**
 * Creates the agent Cortex proposed, as the person left it on the card or in the editor, with the
 * skills they kept. All or nothing; a proposal becomes at most one agent.
 */
export function createAgentFromProposal(o: ChatService, 
  messageId: string,
  input: { agent: AgentInput; skills: Array<{ skillId: string; mode: 'mandatory' | 'dynamic' }>; mcp?: Array<{ serverName: string; instruction: string }> },
  actor: string,
): { message: ChatMessage; agent: Agent } {
  const message = withAgentProposal(o, messageId);
  if (message.agentProposal!.structured || message.agentProposal!.update) throw proposalConflict();
  return createApprovedAgent(o, message, input, actor);
}

function createApprovedAgent(o: ChatService, 
  message: ChatMessage,
  input: { agent: AgentInput; skills: Array<{ skillId: string; mode: 'mandatory' | 'dynamic' }>; mcp?: Array<{ serverName: string; instruction: string }> },
  actor: string,
): { message: ChatMessage; agent: Agent } {
  const messageId = message.id, proposal = message.agentProposal!;
  if (proposal.dismissed && !proposal.agentId) throw proposalConflict();
  if (proposal.agentId) return { message, agent: o.d.agents.get(proposal.agentId) };
  const conversation = o.conversation(message.conversationId);
  return transaction(o.d.db, () => {
    // The kinds Cortex gave, unless the person set their own in the editor (an empty list too).
    const agent = o.d.agents.create({ ...input.agent, roleKinds: input.agent.roleKinds !== undefined ? input.agent.roleKinds : proposal.roleKinds?.length ? proposal.roleKinds : null }, actor);
    // Proposed for this project's need: the other projects' teams do not change by themselves.
    o.d.agents.keepToProject(agent.id, conversation.projectId, actor);
    for (const skill of input.skills) o.d.skills.assign({ skillId: skill.skillId, agentId: agent.id, mode: skill.mode }, actor);
    // MCP servers are given per project: in the project of the conversation.
    for (const server of input.mcp ?? []) {
      if (!o.d.mcp) throw new DomainError('validation_error', m.srv_chat_mcp_unavailable());
      o.d.mcp.assign({ projectId: conversation.projectId, provider: agent.provider, serverName: server.serverName, agentId: agent.id, instruction: server.instruction }, actor);
    }
    storeProposals(o, messageId, message.proposals, { ...proposal, agentId: agent.id, dismissed: false }, message.launchRecipeProposal, message.workflowProposal);
    o.d.events.append({
      projectId: conversation.projectId,
      type: 'chat.agent_proposal_created',
      payload: { conversationId: conversation.id, messageId, agentId: agent.id },
      actor,
    });
    return { message: o.message(messageId), agent };
  });
}

/** The person does not want the proposed agent: its card folds away. */
export function dismissAgentProposal(o: ChatService, messageId: string, actor: string): ChatMessage {
  const message = withAgentProposal(o, messageId);
  if (message.agentProposal!.agentId || message.agentProposal!.dismissed) return message;
  const conversation = o.conversation(message.conversationId);
  transaction(o.d.db, () => {
    storeProposals(o, messageId, message.proposals, { ...message.agentProposal!, dismissed: true }, message.launchRecipeProposal, message.workflowProposal);
    o.d.events.append({ projectId: conversation.projectId, type: 'chat.agent_proposal_dismissed', payload: { conversationId: conversation.id, messageId }, actor });
  });
  return o.message(messageId);
}

/** Turns on in the conversation's project the teammate a TEAM FIT card proposed; a second click changes nothing. */
export function activateProposedAgent(o: ChatService, messageId: string, actor: string): { message: ChatMessage; agent: Agent } {
  const message = withAgentProposal(o, messageId);
  const proposal = message.agentProposal!;
  if (proposal.structured || proposal.update) throw proposalConflict();
  if (proposal.dismissed && !proposal.agentId) throw proposalConflict();
  if (!proposal.activate) throw new DomainError('not_found', m.srv_chat_agent_proposal_not_found(), { messageId });
  const agent = o.d.agents.get(proposal.activate.agentId);
  if (proposal.agentId) return { message, agent };
  const conversation = o.conversation(message.conversationId);
  return transaction(o.d.db, () => {
    o.d.agents.activateInProject(conversation.projectId, [agent.id], actor);
    storeProposals(o, messageId, message.proposals, { ...proposal, agentId: agent.id, dismissed: false }, message.launchRecipeProposal, message.workflowProposal);
    o.d.events.append({ projectId: conversation.projectId, type: 'chat.agent_proposal_activated', payload: { conversationId: conversation.id, messageId, agentId: agent.id }, actor });
    resumeFoundationTasks(o);
    return { message: o.message(messageId), agent };
  });
}

/** Only a completed assessment with a recorded mandate may hand off to ordinary task planning. */
export function foundationHandoff(o: ChatService, messageId: string, actor: string): void {
  const message = o.message(messageId);
  if (message.status !== 'done' || message.round?.step !== 'final' || message.taskId) return;
  const draft = o.message(message.round.of);
  const foundation = draft.round?.step === 'draft' ? draft.round.foundation : null;
  if (!foundation?.intent || foundation.intent === 'none' || draft.round?.step !== 'draft' || draft.round.stopped) return;
  const intent = foundation.intent;
  // A plan-only mandate is scope, not autonomy: the plan is presented and nothing is implemented, even when Autonomous.
  const autonomy = intent === 'plan' ? 'approval' : draft.round.autonomy;
  const conversation = o.conversation(message.conversationId);
  const project = o.d.projects.get(conversation.projectId);
  if (project.status !== 'active' || o.stopped || o.d.enabled?.() === false) return;
  const messages = o.messages(conversation.id);
  // A later user turn owns its own scope; never revive a superseded assessment after restart.
  if (messages.slice(messages.findIndex(value => value.id === messageId) + 1).some(value => value.role === 'user')) return;
  if (o.tasks.list(conversation.id).some(task => !['done', 'failed', 'cancelled'].includes(task.status))) return;
  const owner = o.projectLead(project.id);
  const agentId = owner?.available ? owner.policy.agentId : conversation.agentId;
  const locale = draft.round.locale ?? currentLocale();
  withLocale(locale, () => transaction(o.d.db, () => {
    if (o.d.events.matching(project.id, 'chat.foundation_handoff_started', 'messageId', messageId).length) return;
    const task = o.startTask({ project, conversationId: conversation.id, messageId, agent: agentId ? o.d.agents.get(agentId) : null,
      actor, autonomy, locale, round: { step: 'final', draftId: draft.id } },
    { title: m.srv_chat_next_step_title({ project: project.name }), summary: intent === 'plan' ? nextStepSummary(autonomy) : m.srv_chat_foundation_implementation_summary(), consult: [] }, intent === 'plan',
    { intent, ...(message.agentProposal?.activate && !message.agentProposal.agentId ? { requiredAgentId: message.agentProposal.activate.agentId } : {}) });
    o.d.events.append({ projectId: project.id, type: 'chat.foundation_handoff_started', payload: { messageId, taskId: task.id }, actor });
  }));
}

export function resumeFoundationTasks(o: ChatService): void {
  if (o.stopped || o.d.enabled?.() === false) return;
  const rows = o.d.db.prepare("SELECT id FROM chat_tasks WHERE status = 'awaiting_unblock' AND json_extract(question, '$.waitingForAgentId') = json_extract(settings, '$.foundationHandoff.requiredAgentId')").all() as Array<{ id: string }>;
  for (const row of rows) {
    const task = o.tasks.get(row.id);
    if (o.d.projects.get(task.projectId).status !== 'active') continue;
    if (!o.d.agents.listForProject(task.projectId).some(agent => agent.id === task.settings.foundationHandoff!.requiredAgentId)) continue;
    o.tasks.update(task.id, { status: 'consulting', question: null }, 'system');
    o.track(o.advanceTask(task.id, 'system'));
  }
}

/** The card for a speaker's TEAM FIT block: only a teammate off in this project, for a framework no active agent covers. */
export function activationProposal(o: ChatService, projectId: string, asked: { name: string; framework: string }): AgentProposal | null {
  const [coverage] = stackCoverage([asked.framework], foundationTeam(o.d, projectId));
  if (!coverage || coverage.active.length) return null;
  const agent = o.d.agents.projectAgents(projectId).find((candidate) => !candidate.activeInProject
    && candidate.name.toLowerCase() === asked.name.toLowerCase() && coverage.inactive.includes(candidate.name));
  if (!agent) return null;
  return { kind: 'agent', name: agent.name, role: agent.role, provider: agent.provider, preferredModel: agent.preferredModel, preferredEffort: agent.preferredEffort,
    gender: null, persona: {}, skills: [], mcp: [], activate: { agentId: agent.id, framework: coverage.framework }, agentId: null, dismissed: false };
}

function withAgentProposal(o: ChatService, messageId: string): ChatMessage {
  const message = o.message(messageId);
  if (message.role !== 'assistant' || !message.agentProposal) throw new DomainError('not_found', m.srv_chat_agent_proposal_not_found(), { messageId });
  return message;
}

/**
 * Saves the launch recipe proposed in the message onto the project (into `.orqestria/launch.json`
 * when that file exists, otherwise `settings.launch`) and marks the proposal applied.
 */
export function applyLaunchRecipeProposal(o: ChatService, messageId: string, actor: string): { message: ChatMessage; recipe: Recipe; source: 'repo' | 'settings' } {
  const message = withLaunchRecipeProposal(o, messageId);
  const proposal = message.launchRecipeProposal!;
  const conversation = o.conversation(message.conversationId);
  if (!o.d.launch) throw new DomainError('not_found', m.srv_chat_launch_recipe_not_found(), { messageId });
  const { recipe, source } = o.d.launch.applyRecipe(conversation.projectId, proposal.recipe, actor);
  transaction(o.d.db, () => {
    storeProposals(o, messageId, message.proposals, message.agentProposal, { ...proposal, recipe, applied: true, source, dismissed: false }, message.workflowProposal);
    o.d.events.append({
      projectId: conversation.projectId,
      type: 'chat.launch_recipe_applied',
      payload: { conversationId: conversation.id, messageId, source },
      actor,
    });
  });
  return { message: o.message(messageId), recipe, source };
}

/** The person does not want the proposed launch recipe: its card folds away. */
export function dismissLaunchRecipeProposal(o: ChatService, messageId: string, actor: string): ChatMessage {
  const message = withLaunchRecipeProposal(o, messageId);
  const conversation = o.conversation(message.conversationId);
  transaction(o.d.db, () => {
    storeProposals(o, messageId, message.proposals, message.agentProposal, { ...message.launchRecipeProposal!, dismissed: true }, message.workflowProposal);
    o.d.events.append({ projectId: conversation.projectId, type: 'chat.launch_recipe_dismissed', payload: { conversationId: conversation.id, messageId }, actor });
  });
  return o.message(messageId);
}

function withLaunchRecipeProposal(o: ChatService, messageId: string): ChatMessage {
  const message = o.message(messageId);
  if (message.role !== 'assistant' || !message.launchRecipeProposal) throw new DomainError('not_found', m.srv_chat_launch_recipe_not_found(), { messageId });
  return message;
}

/**
 * Creates or updates the workflow proposed in the message and marks the proposal saved.
 */
export function applyWorkflowProposal(o: ChatService, messageId: string, actor: string): { message: ChatMessage; workflow: Workflow } {
  const message = withWorkflowProposal(o, messageId);
  const proposal = message.workflowProposal!;
  if (!o.d.workflows) throw new DomainError('not_found', m.srv_chat_workflow_proposal_not_found(), { messageId });
  if (proposal.savedKey) {
    return { message, workflow: o.d.workflows.get(proposal.savedKey) };
  }
  const conversation = o.conversation(message.conversationId);
  const normalized = resolveWorkflowProposalRefs(proposal.workflow, o.d.agents.list(), o.d.skills.list());
  const saved = o.d.workflows.upsert(proposal.key, normalized, actor);
  transaction(o.d.db, () => {
    storeProposals(o, 
      messageId,
      message.proposals,
      message.agentProposal,
      message.launchRecipeProposal,
      { ...proposal, workflow: normalized, savedKey: saved.key, dismissed: false },
    );
    o.d.events.append({
      projectId: conversation.projectId,
      type: 'chat.workflow_applied',
      payload: { conversationId: conversation.id, messageId, workflowKey: saved.key },
      actor,
    });
  });
  return { message: o.message(messageId), workflow: saved };
}

/** The person does not want the proposed workflow: its card folds away. */
export function dismissWorkflowProposal(o: ChatService, messageId: string, actor: string): ChatMessage {
  const message = withWorkflowProposal(o, messageId);
  const conversation = o.conversation(message.conversationId);
  transaction(o.d.db, () => {
    storeProposals(o, messageId, message.proposals, message.agentProposal, message.launchRecipeProposal, { ...message.workflowProposal!, dismissed: true });
    o.d.events.append({ projectId: conversation.projectId, type: 'chat.workflow_dismissed', payload: { conversationId: conversation.id, messageId }, actor });
  });
  return o.message(messageId);
}

function withWorkflowProposal(o: ChatService, messageId: string): ChatMessage {
  const message = o.message(messageId);
  if (message.role !== 'assistant' || !message.workflowProposal) throw new DomainError('not_found', m.srv_chat_workflow_proposal_not_found(), { messageId });
  return message;
}

/**
 * The person applies the settings change on the reply's card, as the person: the Dynamic change at the revision it was
 * proposed against, the Board switches only while they still hold the values it was proposed against.
 */
export function applySettingsProposal(o: ChatService, messageId: string, actor: string, acknowledgement?: SettingsProposalAcknowledgement): ChatMessage {
  const message = withSettingsProposal(o, messageId);
  const proposal = message.settingsProposal!;
  if (proposal.applied) return message;
  if (!storedSettingsProposalSchema.safeParse(proposal).success) throw proposalConflict();
  const projectId = o.conversation(message.conversationId).projectId;
  const { dynamic, board, errorTicket } = proposal;
  if (errorTicket) {
    const accepted = settingsProposalAcknowledgementSchema.safeParse(acknowledgement);
    if (!accepted.success || JSON.stringify(accepted.data.errorTicket) !== JSON.stringify({ ticketId: errorTicket.ticketId, status: errorTicket.after, expectedFingerprint: errorTicket.expectedFingerprint })) throw new DomainError('conflict', m.srv_application_ticket_acknowledgement());
  }
  if ((dynamic && !o.d.dynamicWorkflow) || (board && !o.d.boardSettings)) throw new DomainError('not_found', m.srv_chat_settings_proposal_not_found(), { messageId });
  transaction(o.d.db, () => {
    if (errorTicket) {
      const ticket = o.d.errorTracking?.ticket(projectId, errorTicket.ticketId);
      if (!ticket || ticket.status !== errorTicket.before || ticket.statusFingerprint !== errorTicket.expectedFingerprint) throw proposalConflict();
      assertTicketStatusSupported(o, projectId, ticket.workItemId, errorTicket.after);
    }
    if (dynamic && o.d.dynamicWorkflow!.get(projectId).revision !== dynamic.expectedRevision) throw proposalConflict();
    if (board) {
      const options = o.d.boardSettings!.get(projectId).options;
      if ((Object.keys(board.before) as Array<keyof BoardSwitches>).some((key) => options[key] !== board.before[key])) {
        throw new DomainError('version_conflict', m.srv_chat_settings_proposal_changed(), { messageId });
      }
    }
    if (dynamic?.reset) o.d.dynamicWorkflow!.reset(projectId, { expectedRevision: dynamic.expectedRevision, reason: dynamic.reason }, actor);
    else if (dynamic) o.d.dynamicWorkflow!.update(projectId, { expectedRevision: dynamic.expectedRevision, patch: dynamic.after, reason: dynamic.reason }, actor);
    if (board) o.d.boardSettings!.save(projectId, { ...board.changes }, actor);
    if (errorTicket) {
      const result = o.d.errorTracking!.setStatus(projectId, errorTicket.ticketId, errorTicket.after, actor);
      if (result.status !== errorTicket.after) throw proposalConflict();
    }
    storeProposals(o, messageId, message.proposals, message.agentProposal, message.launchRecipeProposal, message.workflowProposal, { ...proposal, applied: true });
    o.d.events.append({ projectId, type: 'chat.settings_proposal_applied', payload: { conversationId: message.conversationId, messageId }, actor });
  });
  return o.message(messageId);
}

/** The person does not want the proposed settings change: nothing is written and its card folds away. */
export function dismissSettingsProposal(o: ChatService, messageId: string, actor: string): ChatMessage {
  const message = withSettingsProposal(o, messageId);
  if (message.settingsProposal!.applied) return message;
  const projectId = o.conversation(message.conversationId).projectId;
  transaction(o.d.db, () => {
    storeProposals(o, messageId, message.proposals, message.agentProposal, message.launchRecipeProposal, message.workflowProposal, { ...message.settingsProposal!, dismissed: true });
    o.d.events.append({ projectId, type: 'chat.settings_proposal_dismissed', payload: { conversationId: message.conversationId, messageId }, actor });
  });
  return o.message(messageId);
}

function withSettingsProposal(o: ChatService, messageId: string): ChatMessage {
  const message = o.message(messageId);
  if (message.role !== 'assistant' || !message.settingsProposal || message.settingsProposal.dismissed) throw new DomainError('not_found', m.srv_chat_settings_proposal_not_found(), { messageId });
  return message;
}

/**
 * Applies an institutional learning card (`orqestria-learn`) after verifying `approvalHash`
 * against the proposed (or human-edited) target.
 */
export function applyLearnProposal(o: ChatService, 
  messageId: string,
  input: { approvalHash: string; target?: LearnTarget; scope?: 'project' | 'team' },
  actor: string,
): { message: ChatMessage; documentId: string | null; skillId: string | null } {
  const message = withLearnProposal(o, messageId);
  if (message.learnProposal!.applied) {
    return {
      message,
      documentId: message.learnProposal!.savedDocumentId,
      skillId: message.learnProposal!.savedSkillId,
    };
  }
  const conversation = o.conversation(message.conversationId);
  const project = o.d.projects.get(conversation.projectId);
  if (project.status !== 'active') throw new DomainError('validation_error', m.srv_chat_project_archived());
  const locale = currentLocale();
  return transaction(o.d.db, () => {
    const applied = runLearnProposalApply(
      {
        ...(o.d.knowledge ? { knowledge: o.d.knowledge } : {}),
        skills: o.d.skills,
        agents: o.d.agents,
      },
      {
        projectId: project.id,
        conversationId: conversation.id,
        conversationTitle: conversation.title,
        proposal: message.learnProposal!,
        ...(input.target !== undefined ? { targetOverride: input.target } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        approvalHash: input.approvalHash,
        locale,
        actor,
      },
    );
    storeProposals(o, 
      messageId,
      message.proposals,
      message.agentProposal,
      message.launchRecipeProposal,
      message.workflowProposal,
      message.settingsProposal,
      applied.proposal,
    );
    o.d.events.append({
      projectId: project.id,
      type: 'chat.learn_proposal_applied',
      payload: {
        conversationId: conversation.id,
        messageId,
        kind: applied.proposal.target.kind,
        documentId: applied.documentId,
        skillId: applied.skillId,
        scope: input.scope ?? 'project',
      },
      actor,
    });
    return {
      message: o.message(messageId),
      documentId: applied.documentId,
      skillId: applied.skillId,
    };
  });
}

/** Dismisses an institutional learning card (`orqestria-learn`) without persisting anything. */
export function dismissLearnProposal(o: ChatService, messageId: string, actor: string): ChatMessage {
  const message = withLearnProposal(o, messageId);
  if (message.learnProposal!.applied) return message;
  const conversation = o.conversation(message.conversationId);
  transaction(o.d.db, () => {
    storeProposals(o, 
      messageId,
      message.proposals,
      message.agentProposal,
      message.launchRecipeProposal,
      message.workflowProposal,
      message.settingsProposal,
      { ...message.learnProposal!, dismissed: true },
    );
    o.d.events.append({
      projectId: conversation.projectId,
      type: 'chat.learn_proposal_dismissed',
      payload: { conversationId: conversation.id, messageId },
      actor,
    });
  });
  return o.message(messageId);
}

function withLearnProposal(o: ChatService, messageId: string): ChatMessage {
  const message = o.message(messageId);
  if (message.role !== 'assistant' || !message.learnProposal || message.learnProposal.dismissed) {
    throw new DomainError('not_found', m.srv_lessons_proposal_not_found(), { messageId });
  }
  return message;
}

/**
 * Work item proposals first, so their indexes stay those the cards use; the agent, launch recipe, workflow, settings and learn
 * proposals after them. The settings change an agent's tool put on the message stays unless one is given.
 */
function storeProposals(o: ChatService, 
  messageId: string,
  proposals: WorkItemProposal[],
  agent: AgentProposal | null,
  launchRecipe: LaunchRecipeProposal | null = null,
  workflow: WorkflowProposal | null = null,
  settings: SettingsProposal | null = storedSettingsProposal(o.d.db, messageId),
  learn: LearnProposal | null = o.message(messageId).learnProposal,
): void {
  const stored = o.message(messageId).agentProposal;
  if (!agent && stored?.structured) agent = stored;
  o.d.db.prepare('UPDATE chat_messages SET proposals = ? WHERE id = ?').run(
    JSON.stringify([
      ...proposals,
      ...(agent ? [agent] : []),
      ...(launchRecipe ? [launchRecipe] : []),
      ...(workflow ? [workflow] : []),
      ...(settings ? [settings] : []),
      ...(learn ? [learn] : []),
    ]),
    messageId,
  );
}
