/**
 * The rules reach their author (handoff lessons design, step 5): the speaker writing a specification, a project
 * run slice's lead writing a stage document, a reviewer writing findings, each its own rules of that kind, in its
 * own project only.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { CORTEX_AUTHOR } from '../src/learning/briefAuthor.ts';
import { applyLessonOps, readLessons, writeLessons } from '../src/learning/lessons.ts';
import { newLeadBudget } from '../src/projectLeadResources.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { approve, item, run, setup } from './evidenceHelpers.ts';

const AT = '2026-11-06T10:00:00.000Z';
/** One rule of `kind` for `author` in `projectId`. */
function rule(rt: Runtime, projectId: string, author: string, kind: 'task_spec' | 'document' | 'finding', text: string) {
  const id = `S${Math.random()}`;
  const { state } = applyLessonOps(readLessons(rt.knowledge, projectId, author).state, [{ op: 'add', rule: text, evidence: [id] }], [{ id, kind, fromReviewer: false }], 'task-0', AT);
  writeLessons(rt.knowledge, { projectId, author, authorName: author, state, actor: 'test' });
}

const open: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of open.splice(0)) { await rt.chat.idle(); rt.close(); cleanup(dir); }
});

describe('the speaker writing a specification', () => {
  async function hub() {
    const dir = scratchDir();
    const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
    const spec = { workflow: 'small', title: 'Archive closed orders', description: 'Move closed orders.', acceptance: ['Closed orders are archived'], lead: { agent: 'Leo' }, reviewers: [], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '' };
    const backend = new ScriptedBackend({ script: async (req: ExecutionRequest) => req.prompt.includes('Now write the specification')
      ? { answer: `Plan.${fence('orqestria-task-spec', spec)}` } : { answer: `Understood.${fence('orqestria-task', { title: 'Archive closed orders', summary: '', consult: [] })}` } });
    const rt = makeRuntime(dir, {}, { backend });
    open.push({ rt, dir });
    const project = await rt.projects.register({ repoPath: await makeRepo(dir, 'a'), name: 'Shop' }, 'test');
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'b'), name: 'Blog' }, 'test');
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const maya = rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
    return { rt, backend, project, other, leo, maya };
  }
  const specPrompts = (backend: ScriptedBackend) => backend.calls.filter((c) => c.prompt.includes('Now write the specification')).map((c) => c.prompt);
  async function planned(rt: Runtime, conversationId: string) {
    for (let i = 0; i < 200 && rt.chat.tasks.list(conversationId)[0]?.status !== 'awaiting_start'; i++) { await rt.chat.idle(); await new Promise((r) => setTimeout(r, 10)); }
  }

  it('gets its own task-specification rules, never another agent’s or another project’s', async () => {
    const { rt, backend, project, other, leo, maya } = await hub();
    rule(rt, project.id, leo.id, 'task_spec', 'Say whether archiving moves or deletes the rows.');
    rule(rt, project.id, leo.id, 'finding', 'Quote the clause a finding is about.');
    rule(rt, project.id, maya.id, 'task_spec', 'Name the reviewer of every legal clause.');
    rule(rt, other.id, leo.id, 'task_spec', 'Name the blog’s audience.');
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Archive the closed orders', autonomy: 'approval' }, 'test');
    await planned(rt, sent.conversation.id);
    const [prompt] = specPrompts(backend);
    expect(prompt).toContain('Rules you wrote from your earlier specifications in this project; follow them unless this task clearly differs.\n- Say whether archiving moves or deletes the rows.');
    for (const foreign of ['Quote the clause', 'Name the reviewer of every legal clause', 'Name the blog’s audience']) expect(prompt).not.toContain(foreign);
  });

  it('gets Cortex’s rules when Cortex writes it', async () => {
    const { rt, backend, project } = await hub();
    rule(rt, project.id, CORTEX_AUTHOR, 'task_spec', 'Name the time zone of every date.');
    const sent = await rt.chat.send(project.id, { message: 'Archive the closed orders', autonomy: 'approval' }, 'test');
    await planned(rt, sent.conversation.id);
    expect(specPrompts(backend)[0]).toContain('- Name the time zone of every date.');
  });
});

describe('a run’s lead and reviewers', () => {
  async function sliceRun(stage: 'research' | 'build') {
    const calls: ExecutionRequest[] = [];
    const made = await setup(async (req: ExecutionRequest) => {
      calls.push(req);
      if (req.role === 'reviewer') return { answer: approve() };
      writeFileSync(join(req.cwd, 'research.md'), `# Research ${Math.random()}\n`);
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    });
    open.push(made);
    const { rt, project } = made;
    const leo = rt.agents.list().find((a) => a.name === 'Leo')!, maya = rt.agents.list().find((a) => a.name === 'Maya')!;
    rt.projectLead.update(project.id, { agentId: leo.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Research source evidence', committed: true }, 'test');
    const mandate = rt.projectRun.start(project.id, { budget: 100, deadline: new Date(Date.now() + 3_600_000).toISOString() }, 'test');
    const work = rt.workItems.update(item(rt, project.id, [{ type: 'implementation', reviewerCount: 1 }], ['The research names its sources']).id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'u');
    const conversationId = randomUUID(), at = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)').run(conversationId, project.id, stage, 'test', at, at);
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: null, originMessageId: null, title: stage, summary: '', consult: [], path: 'chat', autonomy: 'autonomous', status: 'running', settings: { projectRunId: mandate.id, projectRunStage: stage, leadBudget: newLeadBudget(100) } as never }, 'test');
    rt.chat.tasks.update(task.id, { workItemIds: [work.id] }, 'test');
    rule(rt, project.id, leo.id, 'document', 'Name the source of every claim.');
    rule(rt, project.id, leo.id, 'task_spec', 'Say whether archiving moves or deletes the rows.');
    rule(rt, project.id, maya.id, 'finding', 'Quote the sentence a finding is about.');
    await run(rt, work.id);
    return { rt, calls };
  }

  it('gives a research slice’s lead its document rules, and a build slice’s lead none', async () => {
    const research = await sliceRun('research');
    const leadOf = (calls: ExecutionRequest[]) => calls.find((c) => c.role === 'lead' && c.agent.name === 'Leo')!.prompt;
    expect(leadOf(research.calls)).toContain('Rules you wrote from your earlier documents in this project; follow them unless this document clearly differs.\n- Name the source of every claim.');
    expect(leadOf(research.calls)).not.toContain('archiving moves');
    const build = await sliceRun('build');
    expect(leadOf(build.calls)).not.toContain('Name the source of every claim.');
  }, 90_000);

  it('gives a reviewer its finding rules', async () => {
    const { calls } = await sliceRun('build');
    const reviewer = calls.find((c) => c.role === 'reviewer' && c.agent.name === 'Maya')!.prompt;
    expect(reviewer).toContain('Rules you wrote from your earlier review findings in this project; follow them unless this finding clearly differs.\n- Quote the sentence a finding is about.');
    expect(reviewer).not.toContain('Name the source of every claim.');
  }, 90_000);
});
