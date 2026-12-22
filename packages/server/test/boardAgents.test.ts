import { afterEach, describe, expect, it } from 'vitest';
import { boardSnapshot } from '../src/board.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
let rt: Runtime | undefined;

afterEach(() => {
  rt?.close();
  rt = undefined;
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup() {
  dir = scratchDir();
  const runtime = makeRuntime(dir);
  rt = runtime;
  const project = await runtime.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const agents = ['Lead', 'Reviewer', 'Attempt lead', 'Attempt reviewer'].map((name) => runtime.agents.create({ name, role: 'Developer', provider: 'codex' }, 'test'));
  const [lead, reviewer, attemptLead, attemptReviewer] = agents;
  const item = runtime.workItems.create({ projectId: project.id, type: 'task', title: 'Settings page' }, 'test');
  runtime.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead!.id, reviewerAgentIds: [reviewer!.id] } }, 'test');
  return { runtime, project, item, lead: lead!, reviewer: reviewer!, attemptLead: attemptLead!, attemptReviewer: attemptReviewer! };
}

describe('board snapshot agent assignments', () => {
  it('totals the input and output tokens every run of a card reported, and shows none where no run reported any', async () => {
    const { runtime, project, item, lead } = await setup();
    const quiet = runtime.workItems.create({ projectId: project.id, type: 'bug', title: 'Login typo' }, 'test');
    const stamp = new Date().toISOString();
    const run = (id: string, workItemId: string) => {
      runtime.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at)
        VALUES (?, ?, ?, 'task', '["implementation"]', 'completed', ?, ?)`).run(id, project.id, workItemId, stamp, stamp);
      runtime.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, created_at, updated_at)
        VALUES (?, ?, 'implementation', 1, 'complete', ?, ?)`).run(`${id}-a`, id, stamp, stamp);
    };
    const execution = (id: string, runId: string, usage: object | null) => runtime.db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, usage, started_at)
      VALUES (?, ?, ?, ?, ?, 'lead', 'codex', 'workspace_write', ?, 'succeeded', ?, ?)`).run(id, project.id, runId, `${runId}-a`, lead.id, id, usage ? JSON.stringify(usage) : null, stamp);
    run('r1', item.id);
    run('r2', item.id);
    run('r3', quiet.id);
    execution('e1', 'r1', { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 90000 });
    execution('e2', 'r2', { inputTokens: 500, outputTokens: 100 });
    execution('e3', 'r2', null);
    execution('e4', 'r3', null);
    const cards = boardSnapshot(runtime, project.id).cards;
    expect(cards.find((c) => c.id === item.id)?.tokens).toBe(2100);
    expect(cards.find((c) => c.id === quiet.id)?.tokens).toBeNull();
  });

  it('includes written, pinned, revised and read documents once, and excludes foreign documents and archived Roadmap parts', async () => {
    const { runtime, project, item } = await setup();
    const other = await runtime.projects.register({ repoPath: await makeRepo(dir!, 'other') }, 'test');
    const doc = (title: string, projectId = project.id, workItemId?: string) => runtime.knowledge.createDocument({ projectId, docType: 'spec', title, content: title, workItemId }, 'test').document;
    const written = doc('Written', project.id, item.id);
    const pinned = doc('Pinned');
    const revised = doc('Revised');
    const read = doc('Read');
    const foreign = doc('Foreign', other.id);
    // Even an inconsistent old pin must not expose a different project's document.
    runtime.db.prepare('UPDATE work_items SET pinned_document_ids = ? WHERE id = ?').run(JSON.stringify([written.id, pinned.id, foreign.id]), item.id);
    runtime.db.prepare('UPDATE knowledge_revisions SET provenance = ? WHERE document_id = ?').run(JSON.stringify({ workItemId: item.id }), revised.id);
    const timestamp = new Date().toISOString();
    runtime.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at)
      VALUES ('reading-run', ?, ?, ?, '["planning"]', 'completed', ?, ?)`).run(project.id, item.id, item.template, timestamp, timestamp);
    runtime.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, context_refs, created_at, updated_at)
      VALUES ('reading-attempt', 'reading-run', 'planning', 1, 'complete', ?, ?, ?)`).run(JSON.stringify([{ documentId: read.id, version: 1 }]), timestamp, timestamp);
    const part = runtime.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Old plan' }, 'test');
    runtime.roadmap.link(project.id, part.id, item.id, 'test');
    runtime.db.prepare('UPDATE roadmap_items SET archived_at = ? WHERE id = ?').run(timestamp, part.id);
    const links = boardSnapshot(runtime, project.id).cards.find(c => c.id === item.id)?.links;
    expect(links?.documents).toEqual([
      { id: pinned.id, title: 'Pinned' }, { id: read.id, title: 'Read' }, { id: revised.id, title: 'Revised' }, { id: written.id, title: 'Written' },
    ]);
    expect(links?.roadmap).toEqual([]);
  });

  it('carries the actual related records for task navigation, without links on unrelated work', async () => {
    const { runtime, project, item } = await setup();
    const timestamp = new Date().toISOString();
    runtime.db.prepare(`INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at)
      VALUES ('linked-chat', ?, 'Discussion', 'test', ?, ?)`).run(project.id, timestamp, timestamp);
    runtime.db.prepare('UPDATE work_items SET chat_conversation_id = ? WHERE id = ?').run('linked-chat', item.id);
    const part = runtime.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Accounts' }, 'test');
    runtime.roadmap.link(project.id, part.id, item.id, 'test');
    const document = runtime.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Specification', content: 'Saved specification', workItemId: item.id }, 'test').document;
    runtime.db.prepare(`INSERT INTO worktrees (id, project_id, work_item_id, path, branch, base_ref, base_sha, status, created_at, updated_at)
      VALUES ('linked-tree', ?, ?, '/fixture/linked-tree', 'task/linked', 'main', 'abc', 'removed', ?, ?)`).run(project.id, item.id, timestamp, timestamp);
    runtime.db.prepare(`INSERT INTO error_tickets (id, project_id, number, fingerprint, kind, level, type, message, first_seen, last_seen, work_item_id, created_at, updated_at)
      VALUES ('linked-error', ?, 12, 'fingerprint', 'server', 'error', 'TypeError', 'Error details', ?, ?, ?, ?, ?)`).run(project.id, timestamp, timestamp, item.id, timestamp, timestamp);
    runtime.db.prepare(`INSERT INTO security_findings (id, project_id, advisory_id, ecosystem, package_name, installed_version, severity, title, summary, status, work_item_id, created_at, updated_at)
      VALUES ('linked-finding', ?, 'CVE-test', 'npm', 'fixture', '1.0', 'high', 'Vulnerability', 'Details', 'resolved', ?, ?, ?)`).run(project.id, item.id, timestamp, timestamp);
    const unrelated = runtime.workItems.create({ projectId: project.id, type: 'task', title: 'Unrelated' }, 'test');
    const cards = boardSnapshot(runtime, project.id).cards;
    expect(cards.find(c => c.id === item.id)?.links).toEqual({
      chatConversationId: 'linked-chat', roadmap: [{ id: part.id, title: 'Accounts' }], git: true,
      documents: [{ id: document.id, title: 'Specification' }], errors: [{ id: 'linked-error', number: 12 }],
      security: [{ id: 'linked-finding', title: 'Vulnerability' }],
    });
    expect(cards.find(c => c.id === unrelated.id)?.links).toEqual({ chatConversationId: null, roadmap: [], git: false, documents: [], errors: [], security: [] });
  });

  it('keeps the Cortex identity and logo when it is the assigned lead', async () => {
    const { runtime, project, item } = await setup();
    const cortex = runtime.agents.cortex();
    runtime.db.prepare('UPDATE work_items SET preferred_lead_agent_id = ? WHERE id = ?').run(cortex.id, item.id);
    const snapshot = boardSnapshot(runtime, project.id);
    expect(snapshot.cards[0]?.lead).toMatchObject({ id: cortex.id, name: cortex.name, avatarUrl: cortex.avatarUrl });
    expect(snapshot.agents).toContainEqual(expect.objectContaining({ id: cortex.id, avatarUrl: cortex.avatarUrl }));
  });

  it('counts posted task messages in the board snapshot', async () => {
    const { runtime, project, item } = await setup();
    runtime.conversation.post(item.id, { kind: 'comment', body: 'First message' }, 'test');
    runtime.conversation.post(item.id, { kind: 'comment', body: 'Second message' }, 'test');
    expect(boardSnapshot(runtime, project.id).cards[0]?.commentCount).toBe(2);
  });

  it('counts lead answers and reviews from earlier runs as well as the latest run', async () => {
    const { runtime, project, item, lead, reviewer } = await setup();
    const timestamp = new Date().toISOString();
    for (const id of ['old', 'latest']) {
      runtime.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, lead_agent_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, '["planning"]', 'completed', ?, ?, ?)`).run(id, project.id, item.id, item.template, lead.id, timestamp, timestamp);
      runtime.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, created_at, updated_at)
        VALUES (?, ?, 'planning', 1, 'complete', ?, '[]', ?, ?)`).run(id, id, lead.id, timestamp, timestamp);
      runtime.db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, answer, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, 'lead', 'codex', 'read_only', ?, 'succeeded', 'Answer', ?, ?)`).run(id, project.id, id, id, lead.id, id, timestamp, timestamp);
      runtime.db.prepare(`INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, artifact_hash, created_at)
        VALUES (?, ?, ?, 'codex', 'approved', 'Reviewed', 'hash', ?)`).run(id, id, reviewer.id, timestamp);
    }
    expect(boardSnapshot(runtime, project.id).cards[0]?.commentCount).toBe(4);
  });

  it('names the current phase by its id, so the board says it in its own language', async () => {
    const { runtime, project, item } = await setup();
    const timestamp = new Date().toISOString();
    // A paused run, persisted directly so this projection test never starts an execution.
    runtime.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, created_at, updated_at)
      VALUES ('run', ?, ?, ?, '["diagnosis","fix","regression"]', 'paused', 1, ?, ?)`).run(project.id, item.id, item.template, timestamp, timestamp);
    expect(boardSnapshot(runtime, project.id).cards[0]).toMatchObject({ phase: 'Fix', phaseId: 'fix', runState: 'paused', progress: { done: 1, total: 3 } });
    runtime.db.prepare("UPDATE runs SET state = 'completed' WHERE id = 'run'").run();
    expect(boardSnapshot(runtime, project.id).cards[0]).toMatchObject({ phaseId: null, progress: { done: 3, total: 3 } });
  });

  it('shows the project lead at work while its recovery reply on a blocked run is being written', async () => {
    const { runtime, project, item, lead } = await setup();
    const timestamp = new Date().toISOString();
    runtime.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at)
      VALUES ('run', ?, ?, ?, '["planning"]', 'blocked', ?, ?)`).run(project.id, item.id, item.template, timestamp, timestamp);
    runtime.db.prepare(`INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at)
      VALUES ('chat', ?, 'Lead', 'test', ?, ?)`).run(project.id, timestamp, timestamp);
    runtime.db.prepare(`INSERT INTO chat_messages (id, conversation_id, role, author, agent_id, status, created_at)
      VALUES ('reply', 'chat', 'assistant', 'Lead', ?, 'running', ?)`).run(lead.id, timestamp);
    runtime.events.append({ projectId: project.id, type: 'recovery.action_requested', actor: 'system', payload: { runId: 'run', workItemId: item.id, messageId: 'reply', kind: 'unblock_diagnosis' } });
    expect(boardSnapshot(runtime, project.id).cards[0]?.workingAgent).toMatchObject({ id: lead.id });
    runtime.db.prepare("UPDATE chat_messages SET status = 'done' WHERE id = 'reply'").run();
    expect(boardSnapshot(runtime, project.id).cards[0]?.workingAgent).toBeNull();
  });

  it('includes manual reviewers before the first attempt and clears them with automatic allocation', async () => {
    const { runtime, project, item, lead, reviewer } = await setup();
    expect(boardSnapshot(runtime, project.id).cards[0]).toMatchObject({ id: item.id, lead: { id: lead.id }, reviewers: [{ id: reviewer.id }], runState: null });
    runtime.workItems.update(item.id, { allocation: { mode: 'auto' } }, 'test');
    expect(boardSnapshot(runtime, project.id).cards[0]).toMatchObject({ lead: null, reviewers: [] });
  });

  it('prefers the latest attempt reviewers, including an explicitly empty selection', async () => {
    const { runtime, project, item, lead, reviewer, attemptLead, attemptReviewer } = await setup();
    const timestamp = new Date().toISOString();
    // Persist a finished run directly so this projection test never starts an execution.
    runtime.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, lead_agent_id, created_at, updated_at)
      VALUES ('run', ?, ?, ?, '["planning"]', 'cancelled', ?, ?, ?)`)
      .run(project.id, item.id, item.template, lead.id, timestamp, timestamp);
    expect(boardSnapshot(runtime, project.id).cards[0]).toMatchObject({ lead: { id: lead.id }, reviewers: [{ id: reviewer.id }] });
    runtime.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, created_at, updated_at)
      VALUES ('attempt', 'run', 'planning', 1, 'complete', ?, ?, ?, ?)`)
      .run(attemptLead.id, JSON.stringify([attemptReviewer.id]), timestamp, timestamp);
    expect(boardSnapshot(runtime, project.id).cards[0]).toMatchObject({ lead: { id: attemptLead.id }, reviewers: [{ id: attemptReviewer.id }] });
    runtime.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, reviewer_agent_ids, created_at, updated_at)
      VALUES ('latest-attempt', 'run', 'planning', 2, 'complete', ?, '[]', ?, ?)`)
      .run(attemptLead.id, timestamp, timestamp);
    expect(boardSnapshot(runtime, project.id).cards[0]).toMatchObject({ lead: { id: attemptLead.id }, reviewers: [] });
  });
});
