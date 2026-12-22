import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { recordHubDecisions } from '../src/workflow/reviewDecisions.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectId: string;
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const handoffs = () => rt.db.prepare("SELECT m.content FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id WHERE c.project_id = ? AND json_extract(m.note, '$.kind') = 'project_run_handoff'").all(projectId) as Array<{ content: string }>;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: () => ({ answer: 'Thinking.' }) }) });
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  const lead = rt.agents.create({ name: 'Orion', role: 'Project planner', provider: 'codex' }, 't').id;
  rt.projectLead.update(projectId, { agentId: lead, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
  for (let i = 0; i < 5; i++) rt.roadmap.createItem({ projectId, parentId: null, title: `Part ${i}`, committed: true }, 't');
});
afterEach(async () => { await rt.chat.idle(); rt.close(); cleanup(dir); });

describe('the morning hand-off of a project run', () => {
  it('is written once when the run stops, with what the morning needs', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8), paidServers: ['media-studio'] }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    rt.chat.applyProjectRunMust(task.id, [{ title: 'Session renewal', parentId: null, reason: 'The download flow needs it.' }, { title: 'Dark mode', parentId: null, reason: '' }], 'Orion');
    rt.projectRun.countPaid(projectId, 'media-studio', 3);
    rt.db.prepare("UPDATE chat_tasks SET status = 'done' WHERE id = ?").run(task.id);
    rt.projectRun.stop(projectId, 'person', 'person');
    expect(rt.chat.handOffProjectRun(projectId)).not.toBeNull();
    expect(rt.chat.handOffProjectRun(projectId)).toBeNull();
    const [note] = handoffs();
    expect(handoffs()).toHaveLength(1);
    expect(note!.content).toContain(m.srv_chat_project_run_handoff_title());
    expect(note!.content).toContain(m.project_lead_run_reason_person());
    expect(note!.content).toContain('Session renewal');
    expect(note!.content).toContain('The download flow needs it.');
    expect(note!.content).toContain('Dark mode');
    expect(note!.content).toContain('media-studio');
    expect(note!.content).toContain('docs/project-run/research.md');
  });

  // Principle 7: what the team assumed in the person's place is in the morning summary, each with why, so the person can change it.
  it('lists what the team assumed in the person\'s place during the run', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    const note = (body: object) => rt.db.prepare(`INSERT INTO chat_messages (id, conversation_id, task_id, role, author, content, status, kind, note, created_at, completed_at)
      VALUES (?, ?, ?, 'assistant', 'Orion', '', 'done', 'note', ?, ?, ?)`).run(crypto.randomUUID(), task.conversationId, task.id, JSON.stringify(body), new Date().toISOString(), new Date().toISOString());
    note({ kind: 'unblock_chosen', title: 'Export screen', choice: 'Keep the CSV export and add Excel later', speaker: 'Orion', why: 'The goals name CSV only', assumed: true });
    note({ kind: 'unblock_chosen', title: 'Login', choice: 'Retry the provider', speaker: 'Orion', why: 'Known fix' });
    note({ kind: 'settled_by_agents', question: 'Should the archive keep deleted clients?' });
    recordHubDecisions(rt.knowledge, { projectId, conversationId: task.conversationId, title: task.title, decidedBy: 'Orion', decisions: [
      { questionId: 'date-format', class: 'taste', choice: 'ISO dates in the list', why: 'Nothing in the goals says otherwise', basis: 'assumed', reversible: true },
      { questionId: 'db', class: 'technical_direction', choice: 'SQLite', why: 'Principle', basis: 'principle', reversible: true },
    ] });
    rt.db.prepare("UPDATE chat_tasks SET status = 'done' WHERE id = ?").run(task.id);
    rt.projectRun.stop(projectId, 'person', 'person');
    rt.chat.handOffProjectRun(projectId);
    const [handoff] = handoffs();
    expect(handoff!.content).toContain(m.srv_chat_project_run_handoff_assumed());
    expect(handoff!.content).toContain('Keep the CSV export and add Excel later');
    expect(handoff!.content).toContain('The goals name CSV only');
    expect(handoff!.content).toContain('Should the archive keep deleted clients?');
    expect(handoff!.content).toContain('ISO dates in the list');
    // What was known, not assumed, is not on the list.
    expect(handoff!.content).not.toContain('Retry the provider');
    expect(handoff!.content).not.toContain('SQLite');
  });

  it('writes nothing while the run is active', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    expect(rt.chat.handOffProjectRun(projectId)).toBeNull();
    expect(handoffs()).toHaveLength(0);
  });
});
