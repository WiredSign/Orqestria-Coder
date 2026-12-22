/**
 * The Roadmap's AI passes (Roadmap design §8.1, §8.2): composing a project's plan from its Hub
 * conversations, its board and its code, and elaborating one part. One read-only CLI pass each (the way
 * Publish's analysis asks: `chooseCli`, Claude in safe mode or Codex with its servers off), in the
 * project's repository, at most five minutes, one composition per project at a time. The answer is
 * checked (aiPrompts.ts) and kept as a proposal; nothing reaches the plan before the person applies it
 * (spec R13), which RoadmapStore.applyCompose / applyElaborate do in one transaction.
 */
import { randomUUID } from 'node:crypto';
import type { AttachmentFile } from '../attachments.ts';
import type { MoodboardStore } from '../moodboard/store.ts';
import { acceptedDesignContext } from '../moodboard/context.ts';
import { now, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import { gitSync } from '../git.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { currentLocale, withBaseLocale } from '../locale.ts';
import { PROJECT_RUN_DOCUMENTS } from '../projectRun.ts';
import { readOnlyPass, type AgentPassDeps } from './agentPass.ts';
import type { ProjectRegistry } from '../projects.ts';
import type { WorkItemStore } from '../workItems.ts';
import { m } from '@orqestria/i18n';
import { composePrompt, elaboratePrompt, parseCompose, parseElaborate, type ComposePayload, type ElaboratePayload, type ParseContext } from './aiPrompts.ts';
import type { RoadmapStore } from './store.ts';

export type AiStatus = 'running' | 'pending' | 'applied' | 'dismissed' | 'stale' | 'failed';
export type AiErrorCode = 'no_cli' | 'failed' | 'invalid';

export interface RoadmapAiProposal {
  id: string;
  projectId: string;
  kind: 'compose' | 'elaborate';
  anchorItemId: string | null;
  status: AiStatus;
  baseVersion: number;
  payload: ComposePayload | ElaboratePayload | null;
  /** Why it failed: a code for the page's words, and the detail as it was. */
  error: { code: AiErrorCode; detail: string } | null;
  createdAt: string;
}

interface Row { id: string; project_id: string; kind: 'compose' | 'elaborate'; anchor_item_id: string | null; status: AiStatus; base_version: number; payload: string; error: string | null; created_at: string }

const TIMEOUT_MS = 5 * 60_000;
const CONVERSATIONS = 40;
const MESSAGE_CHARS = 1500;
const CONVERSATION_BUDGET = 30_000;
const WORK_ITEMS = 200;
const OVERVIEW_CHARS = 12_000;

export interface RoadmapAiDeps extends AgentPassDeps {
  db: Db;
  events: EventStore;
  roadmap: RoadmapStore;
  projects: ProjectRegistry;
  workItems: WorkItemStore;
  knowledge: KnowledgeStore;
  moodboard?: Pick<MoodboardStore, 'bundle'>;
  timeoutMs?: number;
}

export class RoadmapAi {
  private readonly d: RoadmapAiDeps;
  private readonly running = new Set<Promise<void>>();
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private stopped = false;

  constructor(d: RoadmapAiDeps) {
    this.d = d;
  }

  /** Starts a composition (or returns the one running); the proposal is `running` until its pass ends. */
  compose(projectId: string, input: { answers?: string[] }, actor: string): RoadmapAiProposal {
    const project = this.d.projects.get(projectId);
    const busy = this.d.db.prepare("SELECT * FROM roadmap_proposals WHERE project_id = ? AND kind = 'compose' AND status = 'running'").get(projectId) as Row | undefined;
    if (busy) return toProposal(busy);
    const proposal = this.insert(projectId, 'compose', null, actor);
    const locale = currentLocale();
    const answers = (input.answers ?? []).map((a) => a.trim()).filter(Boolean).slice(0, 8);
    this.track(async () => {
      const ctx = this.parseContext(projectId);
      const prompt = composePrompt({
        project: project.name,
        locale,
        conversations: this.conversations(projectId),
        workItems: this.d.workItems.list(projectId).slice(-WORK_ITEMS).map((w) => ({ id: w.id, title: w.title, type: w.type, state: w.state, acceptance: w.acceptance.slice(0, 5) })),
        overview: this.d.knowledge.overview(projectId)?.content.slice(0, OVERVIEW_CHARS) ?? null,
        brief: this.d.knowledge.brief(projectId)?.content.slice(0, OVERVIEW_CHARS) ?? null,
        plan: this.planLines(projectId),
        answers,
      });
      const design = await acceptedDesignContext(projectId, this.d.knowledge, this.d.moodboard);
      return { prompt: [prompt, design.prompt].filter(Boolean).join('\n\n'), attachments: design.files, cwd: project.repoPath, parse: (answer: string) => parseCompose(answer, ctx) };
    }, proposal.id, projectId);
    return proposal;
  }

  /** Starts working out one part (or returns the pass running for it). */
  elaborate(projectId: string, itemId: string, actor: string): RoadmapAiProposal {
    const project = this.d.projects.get(projectId);
    const item = this.d.roadmap.item(projectId, itemId);
    const busy = this.d.db.prepare("SELECT * FROM roadmap_proposals WHERE project_id = ? AND kind = 'elaborate' AND anchor_item_id = ? AND status = 'running'").get(projectId, itemId) as Row | undefined;
    if (busy) return toProposal(busy);
    const proposal = this.insert(projectId, 'elaborate', itemId, actor);
    const locale = currentLocale();
    this.track(async () => {
      const items = this.d.roadmap.items(projectId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const path: string[] = [];
      for (let at: string | null = item.id; at; at = byId.get(at)?.parentId ?? null) path.unshift(byId.get(at)?.title ?? '');
      const related = new Set<string>([item.id]);
      for (let at: string | null = item.parentId; at; at = byId.get(at)?.parentId ?? null) related.add(at);
      const under = (id: string) => items.filter((i) => i.parentId === id);
      const stack = [item.id];
      while (stack.length) for (const child of under(stack.pop()!)) {
        related.add(child.id);
        stack.push(child.id);
      }
      const ctx = { ...this.parseContext(projectId), itemId, depth: this.d.roadmap.depth(projectId, itemId), related };
      const links = this.d.roadmap.links(projectId).filter((l) => l.itemId === itemId);
      const goals = this.d.knowledge.goals(projectId)?.content.slice(0, OVERVIEW_CHARS) ?? null;
      const research = gitSync(project.repoPath, ['show', `${project.defaultBranch}:${PROJECT_RUN_DOCUMENTS.research}`])?.trim().slice(0, OVERVIEW_CHARS) || null;
      const businessPlan = gitSync(project.repoPath, ['show', `${project.defaultBranch}:${PROJECT_RUN_DOCUMENTS.business}`])?.trim().slice(0, OVERVIEW_CHARS) || null;
      const prompt = elaboratePrompt({
        locale,
        part: { id: item.id, title: item.title, description: item.description, path },
        children: under(item.id).map((c) => c.title),
        criteria: this.d.roadmap.criteria(projectId).filter((c) => c.itemId === itemId).map((c) => c.text),
        notes: this.d.roadmap.notes(projectId).filter((n) => n.itemId === itemId).map((n) => n.text),
        plan: this.planLines(projectId),
        workItems: links.map((l) => ({ title: l.title, state: l.state })),
        goals,
        research,
        businessPlan,
      });
      const design = await acceptedDesignContext(projectId, this.d.knowledge, this.d.moodboard);
      return { prompt: [prompt, design.prompt].filter(Boolean).join('\n\n'), attachments: design.files, cwd: project.repoPath, parse: (answer: string) => parseElaborate(answer, ctx) };
    }, proposal.id, projectId);
    return proposal;
  }

  proposal(projectId: string, id: string): RoadmapAiProposal {
    const row = this.d.db.prepare("SELECT * FROM roadmap_proposals WHERE id = ? AND project_id = ? AND kind IN ('compose', 'elaborate')").get(id, projectId) as Row | undefined;
    if (!row) throw new DomainError('not_found', m.srv_roadmap_proposal_not_found(), { proposalId: id });
    return toProposal(row);
  }

  /**
   * The passes the page shows: the newest composition and the newest elaboration of each part, while it
   * is running, waiting for the person, failed or out of date. An older one under a newer one is left out.
   */
  open(projectId: string): RoadmapAiProposal[] {
    const rows = this.d.db.prepare("SELECT * FROM roadmap_proposals WHERE project_id = ? AND kind IN ('compose', 'elaborate') ORDER BY created_at DESC, rowid DESC").all(projectId) as unknown as Row[];
    const seen = new Set<string>();
    const out: RoadmapAiProposal[] = [];
    for (const row of rows) {
      const key = `${row.kind}:${row.anchor_item_id ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (row.status === 'running' || row.status === 'pending' || row.status === 'failed' || row.status === 'stale') out.push(toProposal(row));
    }
    return out.reverse();
  }

  dismiss(projectId: string, id: string, actor: string): void {
    const proposal = this.proposal(projectId, id);
    if (proposal.status === 'applied' || proposal.status === 'dismissed') throw new DomainError('conflict', m.srv_roadmap_proposal_decided(), { proposalId: id });
    this.d.db.prepare("UPDATE roadmap_proposals SET status = 'dismissed', decided_by = ?, decided_at = ? WHERE id = ?").run(actor, now(), id);
    this.d.events.append({ projectId, type: 'roadmap.proposal_decided', payload: { proposalId: id, status: 'dismissed' }, actor });
  }

  /** Stops the running passes; what they would have written is dropped (the runtime is closing). */
  stop(): void {
    this.stopped = true;
    for (const controller of this.controllers) controller.abort();
  }

  /** Waits for one proposal's pass to settle and returns its updated row. */
  async settled(projectId: string, id: string): Promise<RoadmapAiProposal> {
    const job = this.jobs.get(id);
    if (job) await job;
    return this.proposal(projectId, id);
  }

  /** Waits for the passes that are running (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  private insert(projectId: string, kind: 'compose' | 'elaborate', anchorItemId: string | null, actor: string): RoadmapAiProposal {
    const id = randomUUID();
    this.d.db.prepare("INSERT INTO roadmap_proposals (id, project_id, kind, anchor_item_id, base_version, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)")
      .run(id, projectId, kind, anchorItemId, this.d.roadmap.plan(projectId).version, actor, now());
    this.d.events.append({ projectId, type: 'roadmap.proposal_created', payload: { proposalId: id, kind, itemId: anchorItemId }, actor });
    return this.proposal(projectId, id);
  }

  /** Runs one pass in the background and records its end; the proposal's base version is the plan's when the input was read. */
  private track(prepare: () => Promise<{ prompt: string; cwd: string; attachments: AttachmentFile[]; parse: (answer: string) => ComposePayload | ElaboratePayload | { error: string } }>, id: string, projectId: string): void {
    const job = withBaseLocale(async () => {
      let result: { status: 'pending'; payload: ComposePayload | ElaboratePayload } | { status: 'failed'; error: { code: AiErrorCode; detail: string } };
      try {
        const { prompt, cwd, attachments, parse } = await prepare();
        if (this.stopped || !this.d.db.isOpen) return;
        this.d.db.prepare('UPDATE roadmap_proposals SET base_version = ? WHERE id = ?').run(this.d.roadmap.plan(projectId).version, id);
        const pass = await readOnlyPass(this.d, { cwd, prompt, attachments, timeoutMs: this.d.timeoutMs ?? TIMEOUT_MS, controllers: this.controllers });
        if ('error' in pass) result = { status: 'failed', error: { code: pass.error, detail: '' } };
        else {
          const parsed = parse(pass.answer);
          result = 'error' in parsed ? { status: 'failed', error: { code: 'invalid', detail: parsed.error } } : { status: 'pending', payload: parsed };
        }
      } catch (error) {
        result = { status: 'failed', error: { code: 'failed', detail: error instanceof Error ? error.message : String(error) } };
      }
      if (this.stopped || !this.d.db.isOpen) return;
      this.d.db.prepare("UPDATE roadmap_proposals SET status = ?, payload = ?, error = ? WHERE id = ? AND status = 'running'")
        .run(result.status, result.status === 'pending' ? JSON.stringify(result.payload) : '{}', result.status === 'failed' ? JSON.stringify(result.error) : null, id);
      this.d.events.append({ projectId, type: 'roadmap.proposal_updated', payload: { proposalId: id, status: result.status }, actor: 'system' });
    });
    const tracked = job.finally(() => {
      this.running.delete(tracked);
      this.jobs.delete(id);
    });
    this.running.add(tracked);
    this.jobs.set(id, tracked);
  }

  private parseContext(projectId: string): ParseContext {
    const conversations = this.d.db.prepare('SELECT id FROM chat_conversations WHERE project_id = ?').all(projectId) as Array<{ id: string }>;
    const messages = this.d.db.prepare('SELECT m.id, m.conversation_id FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id WHERE c.project_id = ?').all(projectId) as Array<{ id: string; conversation_id: string }>;
    const items = this.d.roadmap.items(projectId);
    return {
      workItemIds: new Set(this.d.workItems.list(projectId).map((w) => w.id)),
      conversationIds: new Set(conversations.map((c) => c.id)),
      messageIds: new Map(messages.map((x) => [x.id, x.conversation_id])),
      itemDepths: new Map(items.map((i) => [i.id, this.d.roadmap.depth(projectId, i.id)])),
    };
  }

  /** The newest conversations with their summary and the person's own messages, within a budget. */
  private conversations(projectId: string): Array<{ id: string; title: string; summary: string | null; messages: Array<{ id: string; text: string }> }> {
    const rows = this.d.db.prepare('SELECT id, title, summary FROM chat_conversations WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?').all(projectId, CONVERSATIONS) as Array<{ id: string; title: string; summary: string | null }>;
    let budget = CONVERSATION_BUDGET;
    const out = [];
    for (const row of rows) {
      if (budget <= 0) break;
      const messages = (this.d.db.prepare("SELECT id, content FROM chat_messages WHERE conversation_id = ? AND role = 'user' AND kind = 'message' ORDER BY created_at, rowid").all(row.id) as Array<{ id: string; content: string }>)
        .map((x) => ({ id: x.id, text: x.content.slice(0, MESSAGE_CHARS) }));
      const summary = row.summary?.slice(0, 2000) ?? null;
      const kept: Array<{ id: string; text: string }> = [];
      for (const message of messages) {
        if (budget - message.text.length < 0) break;
        budget -= message.text.length;
        kept.push(message);
      }
      budget -= summary?.length ?? 0;
      out.push({ id: row.id, title: row.title, summary, messages: kept });
    }
    return out;
  }

  private planLines(projectId: string): Array<{ id: string; depth: number; title: string; committed: boolean }> {
    return this.d.roadmap.items(projectId).map((i) => ({ id: i.id, depth: this.d.roadmap.depth(projectId, i.id), title: i.title, committed: i.committed }));
  }
}

function toProposal(row: Row): RoadmapAiProposal {
  const payload = row.status === 'running' || row.status === 'failed' ? null : (JSON.parse(row.payload) as ComposePayload | ElaboratePayload);
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    anchorItemId: row.anchor_item_id,
    status: row.status,
    baseVersion: row.base_version,
    payload,
    error: row.error ? (JSON.parse(row.error) as { code: AiErrorCode; detail: string }) : null,
    createdAt: row.created_at,
  };
}
