/**
 * The signals about a brief (handoff lessons design, steps 1–3): a reviewer's checked spec finding, a lead's
 * assumption of taste or technical direction, and what the person sent back or rewrote; nothing the program
 * composed, nothing mechanical, nothing without an author.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { lateSignals, taskSignals } from '../src/learning/lessonSignals.ts';
import type { Runtime } from '../src/runtime.ts';
import { decisionRecordKey, hubDecisionRecordKey, recordHubDecisions, recordReviewDecision } from '../src/workflow/reviewDecisions.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Contracts' }, 'test');
  // A contract template task, not the UI example the design started from.
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Supplier contract template', description: 'The deadline is 30 days from the order.', briefAuthor: 'leo' }, 'test');
  return { rt, project, item };
}

function review(rt: Runtime, projectId: string, workItemId: string, findings: unknown[]): string {
  const runId = randomUUID(), attemptId = randomUUID(), reviewId = randomUUID(), at = new Date().toISOString();
  rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, budget, execution_count, created_at, updated_at) VALUES (?, ?, ?, 'small', '[\"implementation\"]', 'completed', '{}', 1, ?, ?)").run(runId, projectId, workItemId, at, at);
  rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, 'complete', '{}', ?, ?)").run(attemptId, runId, at, at);
  const maya = rt.agents.list().find((a) => a.name === 'Maya') ?? rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
  rt.db.prepare("INSERT INTO reviews (id, attempt_id, reviewer_agent_id, provider, verdict, summary, findings, artifact_hash, missing_skills, created_at) VALUES (?, ?, ?, 'codex', 'changes_requested', 's', ?, 'h', '[]', ?)").run(reviewId, attemptId, maya.id, JSON.stringify(findings), at);
  return reviewId;
}

describe('the signals of a task', () => {
  it('are the checked spec findings, each with the author its quote names', async () => {
    const { rt, project, item } = await setup();
    const reviewId = review(rt, project.id, item.id, [
      { severity: 'major', kind: 'fix', cause: 'spec', specGap: 'ambiguous', specQuote: 'The deadline is 30 days', specSource: { kind: 'task_spec', author: 'leo' }, location: 'contract.md', evidence: 'Calendar or working days?', fix: 'Say which.' },
      { severity: 'major', kind: 'fix', cause: 'spec', specGap: 'missing', location: 'contract.md', evidence: 'Unattributed.', fix: '' },
      { severity: 'major', kind: 'fix', cause: 'code', location: 'contract.md', evidence: 'Typo.', fix: '' },
    ]);
    const signals = taskSignals(rt.db, rt.knowledge, project.id, [item.id]);
    expect(signals).toEqual([expect.objectContaining({ id: `F:${reviewId}:0`, author: 'leo', kind: 'task_spec', source: 'review', fromReviewer: true, gap: 'ambiguous', quote: 'The deadline is 30 days' })]);
  });

  it('count a lead’s assumption of technical direction, never a mechanical one', async () => {
    const { rt, project, item } = await setup();
    const decide = (questionId: string, decisionClass: 'mechanical' | 'technical_direction') => recordReviewDecision(rt.knowledge, { projectId: project.id, workItem: { id: item.id, title: item.title }, phase: 'dynamic', questions: [questionId], decision: 'Working days', why: 'Usual', decidedBy: 'Leo', assumed: true, decisionClass });
    decide('file-name', 'mechanical');
    decide('deadline-days', 'technical_direction');
    expect(taskSignals(rt.db, rt.knowledge, project.id, [item.id]).map((s) => [s.source, s.text.includes('deadline-days')])).toEqual([['assumption', true]]);
  });

  it('count the person’s change request, never one the program composed', async () => {
    const { rt, project, item } = await setup();
    const own = rt.conversation.post(item.id, { kind: 'change_request', body: 'The deadline runs from delivery, not from the order.' }, 'gabor').comment;
    rt.conversation.post(item.id, { kind: 'change_request', body: 'The app did not start.', generated: true }, 'gabor');
    rt.conversation.post(item.id, { kind: 'comment', body: 'Nice.' }, 'gabor');
    expect(taskSignals(rt.db, rt.knowledge, project.id, [item.id]).map((s) => [s.id, s.author])).toEqual([[`C:${own.id}`, 'leo']]);
  });

  it('count the person rewriting a decision the team had assumed', async () => {
    const { rt, project, item } = await setup();
    recordReviewDecision(rt.knowledge, { projectId: project.id, workItem: { id: item.id, title: item.title }, phase: 'dynamic', questions: ['archive-or-delete'], decision: 'Delete the rows', why: 'Simpler', decidedBy: 'Leo', assumed: true, decisionClass: 'mechanical' });
    const doc = rt.knowledge.list(project.id, { workItemId: item.id }).find((d) => d.canonicalKey === decisionRecordKey(item.id))!;
    const edited = rt.knowledge.humanEdit(doc.id, { content: '# Decisions\n\nArchiving moves the rows; it never deletes them.', expectedVersion: doc.currentVersion }, 'gabor');
    expect(taskSignals(rt.db, rt.knowledge, project.id, [item.id]).map((s) => [s.id, s.source, s.author])).toEqual([[`E:${edited.revision!.id}`, 'assumption_rewritten', 'leo']]);
  });

  it('give the person rewriting a speaker’s assumption to that speaker, not to another item’s author', async () => {
    const { rt, project } = await setup();
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const conversationId = randomUUID(), at = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)').run(conversationId, project.id, 'Migration', 'test', at, at);
    // A data migration: the speaker assumed archiving deletes; a reserve item in the same conversation has another author.
    const spec = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Archive old orders', briefAuthor: leo.id, chatConversationId: conversationId }, 'test');
    const reserve = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Check archived orders', briefAuthor: 'orion', chatConversationId: conversationId }, 'test');
    recordHubDecisions(rt.knowledge, { projectId: project.id, conversationId, title: 'Migration', decidedBy: 'Leo', decisions: [{ questionId: 'archive-meaning', class: 'technical_direction', choice: 'Archiving deletes the rows', why: 'Simpler', basis: 'assumed', reversible: true }] });
    const doc = rt.knowledge.list(project.id).find((d) => d.canonicalKey === hubDecisionRecordKey(conversationId))!;
    rt.knowledge.humanEdit(doc.id, { content: 'Archiving moves the rows to orders_archive.', expectedVersion: doc.currentVersion }, 'gabor');
    expect(taskSignals(rt.db, rt.knowledge, project.id, [reserve.id, spec.id]).map((s) => [s.source, s.author])).toEqual([['assumption_rewritten', leo.id]]);
    expect(lateSignals(rt.db, rt.knowledge, project.id, 'orion', [])).toEqual([]);
  });

  it('have no author for a brief a person wrote', async () => {
    const { rt, project } = await setup();
    const own = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Written by the person' }, 'gabor');
    rt.conversation.post(own.id, { kind: 'change_request', body: 'Use the 2024 template.' }, 'gabor');
    expect(taskSignals(rt.db, rt.knowledge, project.id, [own.id])).toEqual([]);
  });
});

describe('the late signals of an author', () => {
  it('are what the person sent back on the author’s earlier work items, after their task ended', async () => {
    const { rt, project, item } = await setup();
    const later = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Customer contract template', briefAuthor: 'leo' }, 'test');
    const comment = rt.conversation.post(item.id, { kind: 'change_request', body: 'Name the governing law too.' }, 'gabor').comment;
    expect(lateSignals(rt.db, rt.knowledge, project.id, 'leo', [later.id]).map((s) => s.id)).toEqual([`C:${comment.id}`]);
    expect(lateSignals(rt.db, rt.knowledge, project.id, 'maya', [later.id])).toEqual([]);
  });
});
