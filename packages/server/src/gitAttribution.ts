/**
 * Who and what made the commits and developments on the Git page (GIT-VIEW-DESIGN.md
 * "Attribution: where each field comes from"): the agents of each attempt with their CLI, model
 * and tokens, the Agent Hub chat that planned the work, and the Knowledge Base documents it wrote
 * or was built on. Read-only, and batched: one query per kind of fact for a whole page of commits.
 *
 * Tokens are summed exactly as the CLIs reported them. `runs` counts the agent runs (executions,
 * Agent Hub replies), `reported` those that reported usage, and `<figure>Reported` those that
 * reported that figure (Codex reports no cache writes and no cost); nothing is estimated.
 */
import type { UsageObservation } from '@orqestria/providers';
import type { AgentRegistry } from './agents.ts';
import type { Db } from './db.ts';
import type { LogCommit } from './gitLog.ts';
import type { ContextRef } from './knowledge.ts';
import type { WorkItemStore } from './workItems.ts';

export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  runs: number;
  reported: number;
  inputReported: number;
  outputReported: number;
  cacheReadReported: number;
  cacheWriteReported: number;
  costReported: number;
}

export interface AgentHead {
  id: string;
  name: string;
  avatarUrl: string | null;
  provider: string;
}

export interface ExecutionSummary {
  agent: AgentHead;
  role: 'lead' | 'reviewer';
  /** The CLI this execution ran on (the work item's policy may differ from the agent's own). */
  provider: string;
  model: string | null;
  usage: UsageObservation | null;
}

export interface CommitAttribution {
  sha: string;
  /**
   * checkpoint: an orchestrator commit of a work item of this Orqestria; merge: an integration or
   * dependency merge; manual: a person's commit (no work item trailer, or not authored by
   * Orqestria, as a commit from the Git page); foreign: the work item is unknown here (made by
   * another Orqestria on another clone).
   */
  kind: 'checkpoint' | 'merge' | 'manual' | 'foreign';
  executions: ExecutionSummary[];
  /** Null for merges, manual and foreign commits: no agent of this Orqestria ran for them. */
  tokens: TokenTotals | null;
}

export interface DocRef {
  documentId: string;
  title: string;
  docType: string;
  /** The highest version written or used; null for a document listed only as the item's own. */
  version: number | null;
  /** The work item has an open stale flag on the document (it was built on an older version). */
  stale: boolean;
}

export interface DevelopmentSummary {
  /** Present release state, supplied by the Git view from the publishing ledger. */
  live?: boolean;
  workItemId: string;
  known: boolean;
  title: string;
  parentTitle: string | null;
  type: string | null;
  state: string | null;
  /** Distinct agents with an execution on the item's runs, leads first. */
  agents: AgentHead[];
  /** All executions of all runs of the item, plus the Agent Hub replies of its chat task. */
  tokens: TokenTotals;
  chatConversationId: string | null;
}

export interface DevelopmentCard extends DevelopmentSummary {
  description: string;
  chat: { conversationId: string; title: string } | null;
  byAgent: Array<{ agent: AgentHead; role: 'lead' | 'reviewer'; provider: string; model: string | null; tokens: TokenTotals }>;
  /** Replies of the Agent Hub task that produced the item; null when no chat task did. */
  chatTokens: TokenTotals | null;
  /** The chat task produced more than one development, and each card shows its replies. */
  chatShared: boolean;
  knowledge: { wrote: DocRef[]; builtOn: DocRef[] };
}

export interface DevelopmentRef {
  workItemId: string;
  title: string;
  parentTitle: string | null;
  state: string;
}

export type OpenRunState = 'active' | 'waiting_approval' | 'paused' | 'blocked';

export interface GitAttributionDeps {
  db: Db;
  workItems: WorkItemStore;
  agents: AgentRegistry;
}

/** `<phase>: <title> (attempt n)`, `Integrate: <title>`. */
const SUBJECT_TITLE = /^(?:Integrate: )?(?:[^:]+: )?(.+?)(?: \(attempt \d+\))?$/;
/**
 * The author email of every commit Orqestria makes itself (checkpoints and merges, worktrees.ts and
 * integration.ts); repositories from before the rename have CodersAI's.
 */
const RUNTIME_EMAILS = new Set(['orqestria@localhost', 'codersai@localhost']);

function isDependencyMerge(subject: string): boolean {
  return subject.startsWith('Bring in dependency');
}

/**
 * The development title in the subject of a commit Orqestria made; null for a dependency merge,
 * whose subject names only the branch it brought in.
 */
export function titleFromSubject(subject: string): string | null {
  if (isDependencyMerge(subject)) return null;
  return SUBJECT_TITLE.exec(subject)?.[1] ?? subject;
}

/** Integration and dependency merges: Orqestria made them, no agent ran for them. */
function isMerge(subject: string): boolean {
  return subject.startsWith('Integrate: ') || isDependencyMerge(subject);
}

function zero(): TokenTotals {
  return {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs: 0, reported: 0,
    inputReported: 0, outputReported: 0, cacheReadReported: 0, cacheWriteReported: 0, costReported: 0,
  };
}

/** Each figure of a usage report, with the count of the runs that reported it. */
const FIGURES = [
  ['inputTokens', 'inputReported'],
  ['outputTokens', 'outputReported'],
  ['cacheReadTokens', 'cacheReadReported'],
  ['cacheWriteTokens', 'cacheWriteReported'],
  ['costUsd', 'costReported'],
] as const;

/** Counts one run: the figures it reported, or only the run when it reported nothing. */
function count(totals: TokenTotals, usage: UsageObservation | null): TokenTotals {
  totals.runs += 1;
  if (!usage) return totals;
  totals.reported += 1;
  for (const [figure, reported] of FIGURES) {
    const value = usage[figure];
    if (typeof value !== 'number') continue;
    totals[figure] += value;
    totals[reported] += 1;
  }
  return totals;
}

function add(a: TokenTotals, b: TokenTotals): TokenTotals {
  const sum = zero();
  for (const key of Object.keys(sum) as Array<keyof TokenTotals>) sum[key] = a[key] + b[key];
  return sum;
}

function usageOf(json: string | null): UsageObservation | null {
  return json ? JSON.parse(json) as UsageObservation : null;
}

/** Execution rows by `key` (a work item id or a commit sha), in query order. */
function groupBy<K extends string>(rows: Array<ExecutionRow & Record<K, string>>, key: K): Map<string, ExecutionRow[]> {
  const out = new Map<string, ExecutionRow[]>();
  for (const row of rows) {
    const execution: ExecutionRow = { agentId: row.agentId, role: row.role, provider: row.provider, model: row.model, usage: row.usage };
    const list = out.get(row[key]);
    if (list) list.push(execution);
    else out.set(row[key], [execution]);
  }
  return out;
}

/** Agent ids of the executions (in start order), leads first, each once. */
function agentIds(executions: ExecutionRow[]): string[] {
  return [...new Set([...executions.filter((e) => e.role === 'lead'), ...executions].map((e) => e.agentId))];
}

/**
 * `earliest`: the artifacts that recorded each commit of the first parameter (a JSON array of
 * [sha, work item id]) in the project of the second, from the runs of that commit's own work item;
 * `n = 1` is the earliest. An attempt that made no changes records the existing HEAD, so several
 * artifacts can share a commit, and that HEAD can be a person's commit, a merge, or another
 * development's commit: only the earliest artifact of the commit's own work item (the attempt that
 * created it) is attributed to it.
 */
const EARLIEST_ARTIFACTS = `
  WITH wanted AS (SELECT json_extract(value, '$[0]') AS sha, json_extract(value, '$[1]') AS workItemId FROM json_each(?)),
  earliest AS (
    SELECT a.id, a.commit_sha, row_number() OVER (PARTITION BY a.commit_sha ORDER BY a.created_at, a.rowid) AS n
    FROM wanted w JOIN artifacts a ON a.commit_sha = w.sha JOIN runs r ON r.id = a.run_id AND r.work_item_id = w.workItemId
    WHERE a.project_id = ?
  )`;

/**
 * The documents (`d`) a development can have written: not the observed experience the runtime
 * records about each of its runs (learning/experience.ts), which is the host's record, not its work.
 */
const WRITTEN = "d.canonical_key NOT LIKE 'experience:%'"; // i18n-ignore: internal SQL.

interface ItemInfo {
  id: string;
  title: string;
  type: string;
  state: string;
  parentTitle: string | null;
  chatConversationId: string | null;
}

interface ExecutionRow {
  agentId: string;
  role: 'lead' | 'reviewer';
  provider: string;
  model: string | null;
  usage: string | null;
}

interface ChatUse {
  tokens: TokenTotals;
  shared: boolean;
}

export class GitAttribution {
  private readonly d: GitAttributionDeps;

  constructor(deps: GitAttributionDeps) {
    this.d = deps;
  }

  /** One summary per work item id in `commits` (newest first, as `git log` lists them). */
  summaries(projectId: string, commits: LogCommit[]): Record<string, DevelopmentSummary> {
    // An unknown development is named by its newest commit that has a title in its subject, else
    // by the newest subject as it is.
    const newest = new Map<string, string>();
    const titles = new Map<string, string | null>();
    for (const commit of commits) {
      if (!commit.workItemId) continue;
      if (!newest.has(commit.workItemId)) newest.set(commit.workItemId, commit.subject);
      if (!titles.get(commit.workItemId)) titles.set(commit.workItemId, titleFromSubject(commit.subject));
    }
    const items = this.items(projectId, [...newest.keys()]);
    const known = [...items.keys()];
    const executions = this.executionsOf(known);
    const chat = this.chatOf(known);
    const head = this.heads();
    const out: Record<string, DevelopmentSummary> = {};
    for (const [id, subject] of newest) {
      const item = items.get(id);
      out[id] = item
        ? this.summary(item, executions.get(id) ?? [], chat.get(id) ?? null, head)
        : { workItemId: id, known: false, title: titles.get(id) ?? subject, parentTitle: null, type: null, state: null, agents: [], tokens: zero(), chatConversationId: null };
    }
    return out;
  }

  commits(projectId: string, commits: LogCommit[]): Record<string, CommitAttribution> {
    const items = this.items(projectId, [...new Set(commits.flatMap((c) => (c.workItemId ? [c.workItemId] : [])))]);
    // A person's commit in a task worktree carries the work item trailer too (it belongs to that
    // development), but no agent ran for it: only Orqestria's own commits are checkpoints or merges.
    const kindOf = (c: LogCommit): CommitAttribution['kind'] =>
      !c.workItemId || !RUNTIME_EMAILS.has(c.authorEmail) ? 'manual' : isMerge(c.subject) ? 'merge' : items.has(c.workItemId) ? 'checkpoint' : 'foreign';
    const checkpoints = commits.flatMap((c) => (c.workItemId && kindOf(c) === 'checkpoint' ? [{ sha: c.sha, workItemId: c.workItemId }] : []));
    const executions = this.commitExecutions(projectId, checkpoints);
    const head = this.heads();
    const out: Record<string, CommitAttribution> = {};
    for (const commit of commits) {
      const kind = kindOf(commit);
      if (kind !== 'checkpoint') {
        out[commit.sha] = { sha: commit.sha, kind, executions: [], tokens: null };
        continue;
      }
      const rows = executions.get(commit.sha) ?? [];
      out[commit.sha] = {
        sha: commit.sha,
        kind,
        executions: rows.map((e) => ({ agent: head(e.agentId), role: e.role, provider: e.provider, model: e.model, usage: usageOf(e.usage) })),
        tokens: rows.reduce((totals, e) => count(totals, usageOf(e.usage)), zero()),
      };
    }
    return out;
  }

  card(workItemId: string): DevelopmentCard {
    const item = this.d.workItems.get(workItemId);
    const parent = item.parentId ? this.d.workItems.get(item.parentId) : null;
    const info: ItemInfo = { id: item.id, title: item.title, type: item.type, state: item.state, parentTitle: parent?.title ?? null, chatConversationId: item.chatConversationId };
    const executions = this.executionsOf([item.id]).get(item.id) ?? [];
    const chat = this.chatOf([item.id]).get(item.id) ?? null;
    const head = this.heads();
    // The chat that planned the item, or its parent (an epic's subtasks were planned in the epic's chat).
    const conversationId = item.chatConversationId ?? parent?.chatConversationId ?? null;
    const conversation = conversationId
      ? this.d.db.prepare('SELECT id, title FROM chat_conversations WHERE id = ? AND project_id = ?').get(conversationId, item.projectId) as { id: string; title: string } | undefined
      : undefined;
    const byAgent = new Map<string, DevelopmentCard['byAgent'][number]>();
    for (const e of [...executions.filter((x) => x.role === 'lead'), ...executions.filter((x) => x.role !== 'lead')]) {
      const key = JSON.stringify([e.agentId, e.role, e.provider, e.model]);
      const entry = byAgent.get(key) ?? { agent: head(e.agentId), role: e.role, provider: e.provider, model: e.model, tokens: zero() };
      byAgent.set(key, entry);
      count(entry.tokens, usageOf(e.usage));
    }
    return {
      ...this.summary(info, executions, chat, head),
      description: item.description,
      chat: conversation ? { conversationId: conversation.id, title: conversation.title } : null,
      byAgent: [...byAgent.values()],
      chatTokens: chat?.tokens ?? null,
      chatShared: chat?.shared ?? false,
      knowledge: this.developmentKnowledge(item.projectId, item.id, item.parentId),
    };
  }

  /**
   * The documents a commit wrote (revisions whose provenance names it) and the ones its attempt
   * was built on, within the project and the commit's own work item (its trailer): an attempt that
   * made no changes records the existing HEAD, which may be a person's commit, a merge, or a commit
   * of another project on a shared history. As for the agents, only the earliest attempt counts.
   * Empty for a commit without a work item.
   */
  commitKnowledge(projectId: string, sha: string, workItemId: string | null): { wrote: DocRef[]; builtOn: DocRef[] } {
    if (!workItemId) return { wrote: [], builtOn: [] };
    const attempt = this.d.db.prepare(`
      ${EARLIEST_ARTIFACTS}
      SELECT pa.context_refs AS refs FROM earliest a JOIN phase_attempts pa ON pa.artifact_id = a.id WHERE a.n = 1
    `).get(JSON.stringify([[sha, workItemId]]), projectId) as { refs: string } | undefined;
    const revisions = this.d.db.prepare(`
      SELECT r.document_id AS documentId, r.version
      FROM knowledge_revisions r JOIN knowledge_documents d ON d.id = r.document_id
      WHERE d.project_id = ? AND json_extract(r.provenance, '$.commitSha') = ? AND json_extract(r.provenance, '$.workItemId') = ?
    `).all(projectId, sha, workItemId) as Array<{ documentId: string; version: number }>;
    const refs = attempt ? JSON.parse(attempt.refs) as ContextRef[] : [];
    return {
      wrote: this.docRefs(projectId, revisions, workItemId),
      builtOn: this.docRefs(projectId, refs.map((r) => ({ documentId: r.documentId, version: r.version })), workItemId),
    };
  }

  /**
   * For each of the project's work items among `workItemIds`, the documents it wrote or updated
   * (the rule of its card's "Wrote or updated": the documents of the item or its parent, and the
   * revisions whose provenance names the item), of the project only, newest write first, at most
   * `limit`, with how many there are in all. One query for all of them; an item that wrote nothing
   * has none.
   */
  writtenDocuments(projectId: string, workItemIds: string[], limit: number): Map<string, { documents: Array<{ documentId: string; title: string }>; total: number }> {
    const rows = this.d.db.prepare(`
      WITH items AS (
        SELECT id, parent_id AS parentId FROM work_items WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))
      ),
      writes AS (
        SELECT i.id AS workItemId, d.id AS documentId, d.created_at AS at
        FROM items i JOIN knowledge_documents d ON d.work_item_id = i.id OR d.work_item_id = i.parentId
        UNION ALL
        SELECT json_extract(r.provenance, '$.workItemId'), r.document_id, r.created_at
        FROM knowledge_revisions r WHERE json_extract(r.provenance, '$.workItemId') IN (SELECT id FROM items)
      )
      SELECT w.workItemId, d.id AS documentId, d.title, max(w.at) AS at
      FROM writes w JOIN knowledge_documents d ON d.id = w.documentId
      WHERE d.project_id = ? AND ${WRITTEN}
      GROUP BY w.workItemId, d.id
      ORDER BY at DESC, d.rowid DESC
    `).all(projectId, JSON.stringify(workItemIds), projectId) as Array<{ workItemId: string; documentId: string; title: string }>;
    const out = new Map<string, { documents: Array<{ documentId: string; title: string }>; total: number }>();
    for (const row of rows) {
      const entry = out.get(row.workItemId) ?? { documents: [], total: 0 };
      out.set(row.workItemId, entry);
      entry.total += 1;
      if (entry.documents.length < limit) entry.documents.push({ documentId: row.documentId, title: row.title });
    }
    return out;
  }

  /** The developments that wrote a document, and those built on it with the version they used. */
  documentDevelopments(documentId: string): { wrote: DevelopmentRef[]; usedBy: Array<DevelopmentRef & { version: number; stale: boolean }> } {
    // The document's own work item first, then the ones its revisions name, oldest revision first.
    const writers = (this.d.db.prepare(`
      SELECT w.id FROM (
        SELECT work_item_id AS id, 0 AS version FROM knowledge_documents WHERE id = ?
        UNION ALL
        SELECT json_extract(provenance, '$.workItemId'), version FROM knowledge_revisions WHERE document_id = ?
      ) w JOIN knowledge_documents d ON d.id = ? WHERE w.id IS NOT NULL AND ${WRITTEN} ORDER BY w.version
    `).all(documentId, documentId, documentId) as Array<{ id: unknown }>).flatMap((r) => (typeof r.id === 'string' ? [r.id] : []));
    const users = this.d.db.prepare(`
      SELECT r.work_item_id AS id, max(CAST(json_extract(j.value, '$.version') AS INTEGER)) AS version,
        EXISTS (SELECT 1 FROM knowledge_stale s WHERE s.work_item_id = r.work_item_id AND s.document_id = ? AND s.state = 'stale') AS stale
      FROM phase_attempts pa JOIN runs r ON r.id = pa.run_id, json_each(pa.context_refs) j
      WHERE json_extract(j.value, '$.documentId') = ?
      GROUP BY r.work_item_id ORDER BY min(pa.created_at)
    `).all(documentId, documentId) as Array<{ id: string; version: number; stale: number }>;
    const developments = this.developments([...writers, ...users.map((u) => u.id)]);
    const wrote = new Map<string, DevelopmentRef>();
    for (const id of writers) for (const ref of developments.get(id) ?? []) if (!wrote.has(ref.workItemId)) wrote.set(ref.workItemId, ref);
    const usedBy = new Map<string, DevelopmentRef & { version: number; stale: boolean }>();
    for (const use of users) {
      for (const ref of developments.get(use.id) ?? []) {
        const seen = usedBy.get(ref.workItemId);
        if (!seen || use.version > seen.version) usedBy.set(ref.workItemId, { ...ref, version: use.version, stale: use.stale === 1 });
        else if (use.version === seen.version && use.stale === 1) seen.stale = true;
      }
    }
    return { wrote: [...wrote.values()], usedBy: [...usedBy.values()] };
  }

  /** What is happening in a work item: its open run (see "Being worked on") and who is running now. */
  activity(workItemId: string): { runState: OpenRunState | null; agent: AgentHead | null } {
    const run = this.d.db.prepare(`
      SELECT id, state FROM runs WHERE work_item_id = ? AND state IN ('active', 'waiting_approval', 'paused', 'blocked')
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(workItemId) as { id: string; state: OpenRunState } | undefined;
    if (!run) return { runState: null, agent: null };
    const running = this.d.db.prepare(`
      SELECT agent_id AS agentId FROM executions WHERE run_id = ? AND state = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1
    `).get(run.id) as { agentId: string } | undefined;
    return { runState: run.state, agent: running ? this.heads()(running.agentId) : null };
  }

  /**
   * Who worked on an Agent Hub task and the tokens it took (the Hub's hand-off card): every execution
   * of its work items' runs, leads first, then its own replies (the speaker and its planning views).
   */
  task(taskId: string, workItemIds: string[]): { names: string[]; tokens: TokenTotals } {
    const executions = [...this.executionsOf(workItemIds).values()].flat();
    const replies = this.d.db.prepare(`
      SELECT author, usage FROM chat_messages WHERE task_id = ? AND role = 'assistant' AND kind = 'message' ORDER BY created_at, rowid
    `).all(taskId) as Array<{ author: string; usage: string | null }>;
    const head = this.heads();
    let tokens = executions.reduce((totals, e) => count(totals, usageOf(e.usage)), zero());
    tokens = replies.reduce((totals, r) => count(totals, usageOf(r.usage)), tokens);
    return { names: [...new Set([...agentIds(executions).map((id) => head(id).name), ...replies.map((r) => r.author)])], tokens };
  }

  // ------------------------------------------------------------------ internals

  private summary(item: ItemInfo, executions: ExecutionRow[], chat: ChatUse | null, head: (agentId: string) => AgentHead): DevelopmentSummary {
    const runs = executions.reduce((totals, e) => count(totals, usageOf(e.usage)), zero());
    return {
      workItemId: item.id,
      known: true,
      title: item.title,
      parentTitle: item.parentTitle,
      type: item.type,
      state: item.state,
      agents: agentIds(executions).map(head),
      tokens: chat ? add(runs, chat.tokens) : runs,
      chatConversationId: item.chatConversationId,
    };
  }

  /** The project's work items among `ids`, with their parent's title. */
  private items(projectId: string, ids: string[]): Map<string, ItemInfo> {
    const rows = this.d.db.prepare(`
      SELECT w.id, w.title, w.type, w.state, p.title AS parentTitle, w.chat_conversation_id AS chatConversationId
      FROM work_items w LEFT JOIN work_items p ON p.id = w.parent_id
      WHERE w.project_id = ? AND w.id IN (SELECT value FROM json_each(?))
    `).all(projectId, JSON.stringify(ids)) as unknown as ItemInfo[];
    return new Map(rows.map((r) => [r.id, { ...r }]));
  }

  /** Every execution of every run of the work items, in start order. */
  private executionsOf(workItemIds: string[]): Map<string, ExecutionRow[]> {
    const rows = this.d.db.prepare(`
      SELECT r.work_item_id AS workItemId, e.agent_id AS agentId, e.role, e.provider, e.model, e.usage
      FROM executions e JOIN runs r ON r.id = e.run_id
      WHERE r.work_item_id IN (SELECT value FROM json_each(?))
      ORDER BY e.started_at, e.rowid
    `).all(JSON.stringify(workItemIds)) as unknown as Array<ExecutionRow & { workItemId: string }>;
    return groupBy(rows, 'workItemId');
  }

  /** The executions behind each checkpoint commit (see EARLIEST_ARTIFACTS), the lead first. */
  private commitExecutions(projectId: string, commits: Array<{ sha: string; workItemId: string }>): Map<string, ExecutionRow[]> {
    const rows = this.d.db.prepare(`
      ${EARLIEST_ARTIFACTS}
      SELECT a.commit_sha AS sha, e.agent_id AS agentId, e.role, e.provider, e.model, e.usage
      FROM earliest a JOIN phase_attempts pa ON pa.artifact_id = a.id JOIN executions e ON e.attempt_id = pa.id
      WHERE a.n = 1
      ORDER BY e.role <> 'lead', e.started_at, e.rowid
    `).all(JSON.stringify(commits.map((c) => [c.sha, c.workItemId])), projectId) as unknown as Array<ExecutionRow & { sha: string }>;
    return groupBy(rows, 'sha');
  }

  /**
   * Agent Hub replies of the chat tasks that produced the work items: tasks whose work items list
   * the item or its parent (an epic's children were planned in its task). `shared` when such a
   * task lists more than one development (epics have none of their own).
   */
  private chatOf(workItemIds: string[]): Map<string, ChatUse> {
    const rows = this.d.db.prepare(`
      WITH tasks AS (
        SELECT DISTINCT w.id AS workItemId, t.id AS taskId, t.work_item_ids AS listed
        FROM work_items w, chat_tasks t, json_each(t.work_item_ids) j
        WHERE w.id IN (SELECT value FROM json_each(?)) AND t.project_id = w.project_id AND j.value IN (w.id, w.parent_id)
      )
      SELECT tasks.workItemId,
        (SELECT count(*) FROM json_each(tasks.listed) k JOIN work_items x ON x.id = k.value WHERE x.type <> 'epic') AS developments,
        m.id AS messageId, m.usage
      FROM tasks LEFT JOIN chat_messages m ON m.task_id = tasks.taskId AND m.role = 'assistant' AND m.kind = 'message'
    `).all(JSON.stringify(workItemIds)) as Array<{ workItemId: string; developments: number; messageId: string | null; usage: string | null }>;
    const out = new Map<string, ChatUse>();
    for (const row of rows) {
      const use = out.get(row.workItemId) ?? { tokens: zero(), shared: false };
      out.set(row.workItemId, use);
      if (row.developments > 1) use.shared = true;
      if (row.messageId !== null) count(use.tokens, usageOf(row.usage));
    }
    return out;
  }

  /**
   * Wrote: the documents of the item or its parent, and the revisions whose provenance names the
   * item. Built on: the context documents of all attempts of all its runs.
   */
  private developmentKnowledge(projectId: string, workItemId: string, parentId: string | null): { wrote: DocRef[]; builtOn: DocRef[] } {
    const wrote = this.d.db.prepare(`
      SELECT id AS documentId, NULL AS version FROM knowledge_documents d WHERE work_item_id IN (?, ?) AND ${WRITTEN}
      UNION ALL
      SELECT r.document_id, r.version FROM knowledge_revisions r JOIN knowledge_documents d ON d.id = r.document_id
      WHERE json_extract(r.provenance, '$.workItemId') = ? AND ${WRITTEN}
    `).all(workItemId, parentId, workItemId) as Array<{ documentId: string; version: number | null }>;
    const builtOn = this.d.db.prepare(`
      SELECT json_extract(j.value, '$.documentId') AS documentId, CAST(json_extract(j.value, '$.version') AS INTEGER) AS version
      FROM phase_attempts pa JOIN runs r ON r.id = pa.run_id, json_each(pa.context_refs) j
      WHERE r.work_item_id = ?
    `).all(workItemId) as Array<{ documentId: string; version: number }>;
    return { wrote: this.docRefs(projectId, wrote, workItemId), builtOn: this.docRefs(projectId, builtOn, workItemId) };
  }

  /**
   * Each document of `uses` that belongs to the project once, at the highest version used (null
   * when no use names one), oldest document first; stale when `workItemId` has an open stale flag
   * on it.
   */
  private docRefs(projectId: string, uses: Array<{ documentId: string; version: number | null }>, workItemId: string): DocRef[] {
    const versions = new Map<string, number | null>();
    for (const use of uses) {
      const seen = versions.get(use.documentId) ?? null;
      versions.set(use.documentId, seen === null ? use.version : use.version === null ? seen : Math.max(seen, use.version));
    }
    if (!versions.size) return [];
    const rows = this.d.db.prepare(`
      SELECT d.id, d.title, d.doc_type AS docType,
        EXISTS (SELECT 1 FROM knowledge_stale s WHERE s.document_id = d.id AND s.work_item_id = ? AND s.state = 'stale') AS stale
      FROM knowledge_documents d WHERE d.project_id = ? AND d.id IN (SELECT value FROM json_each(?))
      ORDER BY d.created_at, d.rowid
    `).all(workItemId, projectId, JSON.stringify([...versions.keys()])) as Array<{ id: string; title: string; docType: string; stale: number }>;
    return rows.map((r) => ({ documentId: r.id, title: r.title, docType: r.docType, version: versions.get(r.id) ?? null, stale: r.stale === 1 }));
  }

  /** Development refs for work items; an epic, which has no commits, is replaced by its children. */
  private developments(workItemIds: string[]): Map<string, DevelopmentRef[]> {
    const ids = JSON.stringify(workItemIds);
    const rows = this.d.db.prepare(`
      SELECT w.id, w.parent_id AS parentId, w.type, w.title, w.state, p.title AS parentTitle
      FROM work_items w LEFT JOIN work_items p ON p.id = w.parent_id
      WHERE w.deleted_at IS NULL AND (w.id IN (SELECT value FROM json_each(?)) OR (p.type = 'epic' AND p.id IN (SELECT value FROM json_each(?))))
      ORDER BY w.created_at, w.rowid
    `).all(ids, ids) as Array<{ id: string; parentId: string | null; type: string; title: string; state: string; parentTitle: string | null }>;
    const out = new Map<string, DevelopmentRef[]>();
    for (const id of new Set(workItemIds)) {
      const item = rows.find((r) => r.id === id);
      if (!item) continue;
      const developments = item.type === 'epic' ? rows.filter((r) => r.parentId === id) : [item];
      out.set(id, developments.map((r) => ({ workItemId: r.id, title: r.title, parentTitle: r.parentTitle, state: r.state })));
    }
    return out;
  }

  /** Agent heads by id, each agent read once per call. */
  private heads(): (agentId: string) => AgentHead {
    const cache = new Map<string, AgentHead>();
    return (agentId) => {
      let head = cache.get(agentId);
      if (!head) {
        const agent = this.d.agents.get(agentId);
        head = { id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl, provider: agent.provider };
        cache.set(agentId, head);
      }
      return head;
    };
  }
}
