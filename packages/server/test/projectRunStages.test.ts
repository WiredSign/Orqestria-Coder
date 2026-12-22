import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractSpec, specPrompt } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
async function commit(path: string, text: string, when?: string) {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), text);
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', path, ...(when ? ['--date', when] : [])]);
}
const slice = () => { const task = rt.chat.continueProjectRun(projectId)!; rt.db.prepare("UPDATE chat_tasks SET status = 'done' WHERE id = ?").run(task.id); return task; };
/** The plan a slice's lead answers, with its structured fields. */
const plan = (fields: Record<string, unknown>) => extractSpec('```orqestria-task-spec\n' + JSON.stringify({ title: 's', description: 'd', acceptance: ['a'], lead: { agent: 'Orion' }, reviewers: [], subtasks: [], reason: '', ...fields }) + '\n```').spec!;
/** The research slice answers whether the product has screens; then the stage after the research. */
async function stageAfterResearch(productInterface: unknown): Promise<string | undefined> {
  rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
  const research = slice();
  expect(research.settings.projectRunStage).toBe('research');
  const spec = plan(productInterface === undefined ? {} : { productInterface });
  if (spec.productInterface) rt.chat.applyProjectRunInterface(research.id, spec.productInterface, 'Orion');
  await commit('docs/project-run/research.md', '# Research');
  return slice().settings.projectRunStage;
}

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: () => ({ answer: 'Thinking.' }) }) });
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
  const lead = rt.agents.create({ name: 'Orion', role: 'Project planner', provider: 'codex' }, 't').id;
  rt.projectLead.update(projectId, { agentId: lead, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
  rt.roadmap.createItem({ projectId, parentId: null, title: 'Client documents', committed: true }, 't');
});
afterEach(async () => { await rt.chat.idle(); rt.close(); cleanup(dir); });

describe('the research slice\'s answer', () => {
  it('sends a research plan without its screens answer back to the lead once, and takes the answer it then gives', async () => {
    const specs: string[] = [];
    const reply = (fields: Record<string, unknown>) => '```orqestria-task-spec\n' + JSON.stringify({ title: 'Research', description: 'Write the research', acceptance: ['The research is on main'], lead: { agent: 'Orion' }, reviewers: [], subtasks: [], reason: 'The research stage', ...fields }) + '\n```';
    rt.close();
    rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: (req) => {
      if (req.phase !== 'chat' || !req.prompt.includes('Now write the specification')) return { answer: 'Thinking.' };
      specs.push(req.prompt);
      return { answer: reply(specs.length === 1 ? {} : { productInterface: 'none' }) };
    } }) });
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    expect(task.settings.projectRunStage).toBe('research');
    await rt.chat.idle();
    expect(specs).toHaveLength(2);
    // The first prompt already names the stage: it is the task's from its start.
    expect(specs.map((prompt) => prompt.match(/Stage of this slice: \w+/)?.[0])).toEqual(['Stage of this slice: research', 'Stage of this slice: research']);
    expect(specs[0]).toContain('Stage of this slice: research');
    expect(specs[1]).toContain('it has no "productInterface"');
    expect(rt.projectRun.get(projectId)?.productInterface).toBe('none');
  });
});

describe('the stages of a project run', () => {
  it('researches first, then designs, then plans the business, then builds', async () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    expect(slice().settings.projectRunStage).toBe('research');
    await commit('docs/project-run/research.md', '# Research');
    expect(slice().settings.projectRunStage).toBe('design');
    expect(slice().settings.projectRunStage).toBe('business');
    await commit('docs/project-run/business-plan.md', '# Business plan');
    expect(slice().settings.projectRunStage).toBe('build');
  });

  it('asks the design slice for directions the owner chooses from, before any screen is built', async () => {
    await commit('docs/project-run/research.md', '# Research');
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    expect(task.settings.projectRunStage).toBe('design');
    expect(rt.chat.projectRunBrief(task)).toContain('"visualDesign" to "directions"');
  });

  it('plans the business again when its plan was deleted from the default branch', async () => {
    await commit('docs/project-run/research.md', '# Research');
    await commit('docs/project-run/business-plan.md', '# Business plan');
    await git(repo, ['rm', '-q', 'docs/project-run/business-plan.md']);
    await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'drop the plan']);
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    rt.projectRun.noteSlice(projectId, 'design', 1);
    expect(slice().settings.projectRunStage).toBe('business');
  });

  it('gives a product without screens no design stage, as its research slice said', async () => {
    expect(await stageAfterResearch('none')).toBe('business');
  });

  it('designs a product whose research slice says it has screens', async () => {
    expect(await stageAfterResearch('screens')).toBe('design');
  });

  it('designs when the answer is missing or not one it knows', async () => {
    expect(await stageAfterResearch(undefined)).toBe('design');
    expect(plan({ productInterface: 'terminal' }).productInterface).toBeUndefined();
  });

  it('designs when a part of the frozen scope is a page, whatever the answer', async () => {
    rt.roadmap.createItem({ projectId, parentId: null, title: 'Invoice list', kind: 'page', committed: true }, 't');
    expect(await stageAfterResearch('none')).toBe('design');
  });

  it('asks the research slice for the structured answer', async () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    expect(rt.chat.projectRunBrief(task)).toContain('"productInterface"');
  });

  it('redoes research written before the goals last changed', async () => {
    await commit('docs/project-run/research.md', '# Old research', '2020-01-01T00:00:00Z');
    await commit('docs/project-run/business-plan.md', '# Old plan', '2020-01-01T00:00:00Z');
    rt.knowledge.createDocument({ projectId, docType: 'spec', title: 'Goals', content: 'Serve accountants.', canonicalKey: 'project:goals' }, 'person');
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    expect(slice().settings.projectRunStage).toBe('research');
  });

  it('builds once the design used a quarter of the allowance', async () => {
    await commit('docs/project-run/research.md', '# Research');
    await commit('docs/project-run/business-plan.md', '# Business plan');
    rt.projectRun.start(projectId, { budget: 40, deadline: inHours(8) }, 'person');
    rt.projectRun.noteSlice(projectId, 'design', 10, false);
    expect(rt.chat.continueProjectRun(projectId)!.settings.projectRunStage).toBe('build');
  });

  it('tells the planning lead the stage, the frozen scope and the nightly limits', () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    const prompt = specPrompt(task, false, ['Orion (Project planner, Codex)'], [], task.settings as never, 6, undefined, { draftGoals: false, run: rt.chat.projectRunBrief(task) ?? undefined });
    expect(prompt).toContain('PROJECT RUN');
    expect(prompt).toContain('Stage of this slice: research');
    expect(prompt).toContain('Client documents');
    expect(prompt).toContain('docs/project-run/research.md');
    expect(prompt).toMatch(/new purchases/i);
    expect(prompt).toMatch(/MIT, Apache-2\.0, BSD/);
  });

  it('runs a post-completion ideate slice with teammates and attaches next-release ideas to the morning hand-off', async () => {
    const prompts: string[] = [];
    rt.close();
    rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: (req) => {
      prompts.push(req.prompt);
      if (req.phase === 'chat' && req.prompt.includes('Stage of this slice: ideate') && req.prompt.includes('Now write the specification')) {
        return {
          answer: 'Here are the next-release proposals.\n```orqestria-roadmap\n' + JSON.stringify([
            { title: 'Audit trail export', parentId: null, description: 'Signed CSV and JSON export of compliance events.', reason: 'Deferred in business-plan.md for release 2' },
            { title: 'Batch document upload', parentId: null, description: 'Upload a folder of client PDFs in one step.', reason: 'Top workflow friction after initial launch' },
          ]) + '\n```',
        };
      }
      return { answer: 'From my domain perspective, we should prioritize audit exports and batch uploads next.' };
    } }) });
    rt.agents.create({ name: 'Sentinel', role: 'Security & Compliance Engineer', provider: 'codex' }, 't');
    rt.agents.create({ name: 'Nova', role: 'Product & UX Strategist', provider: 'codex' }, 't');
    await commit('docs/project-run/research.md', '# Research\nDeferred nice-to-have: batch document upload.');
    await commit('docs/project-run/business-plan.md', '# Business plan\nRelease 2 candidate: signed audit trail export.');
    const item = rt.roadmap.items(projectId)[0]!;
    rt.roadmap.addCriterion(projectId, item.id, 'Client documents can be uploaded', 't');
    rt.roadmapEvidence.confirm(projectId, item.id, rt.roadmap.plan(projectId).version, 'person');

    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    expect(task.settings.projectRunStage).toBe('ideate');
    expect(task.consult).toEqual(['Nova', 'Sentinel']);
    await rt.chat.idle();

    expect(prompts.some((p) => p.includes('Deferred nice-to-have: batch document upload.'))).toBe(true);
    expect(prompts.some((p) => p.includes('Release 2 candidate: signed audit trail export.'))).toBe(true);
    const finished = rt.projectRun.get(projectId)!;
    expect(finished).toMatchObject({ status: 'done', stoppedReason: 'done', ideateDone: true });
    expect(finished.handoffMessageId).toEqual(expect.any(String));
    const handoff = rt.chat.message(finished.handoffMessageId!);
    expect(handoff.roadmapIdeas?.map((i) => ({ title: i.title, status: i.status }))).toEqual([
      { title: 'Audit trail export', status: 'pending' },
      { title: 'Batch document upload', status: 'pending' },
    ]);
  });

  it('prepares eligible next-release items on the Roadmap when the project lead has direction_decisions', async () => {
    rt.close();
    rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: (req) => {
      if (req.phase === 'chat' && req.prompt.includes('Stage of this slice: ideate') && req.prompt.includes('Now write the specification')) {
        return {
          answer: 'Prepared next release.\n```orqestria-roadmap\n' + JSON.stringify([
            { title: 'Audit trail export', parentId: null, description: 'Signed CSV export of compliance events.', reason: 'Release 2 compliance foundation' },
            { title: 'Paid Stripe subscription billing tier', parentId: null, description: 'Charge customers a monthly subscription fee.', reason: 'Monetization tier' },
          ]) + '\n```',
        };
      }
      return { answer: 'Thinking.' };
    } }) });
    const leadId = rt.projectLead.get(projectId).policy.agentId!;
    rt.projectLead.update(projectId, { agentId: leadId, autonomy: 'autonomous', allowances: ['direction_decisions'], instructions: '', expectedRevision: 1 }, 'person');
    await commit('docs/project-run/research.md', '# Research');
    await commit('docs/project-run/business-plan.md', '# Business plan');
    const item = rt.roadmap.items(projectId)[0]!;
    rt.roadmap.addCriterion(projectId, item.id, 'Client documents can be uploaded', 't');
    rt.roadmapEvidence.confirm(projectId, item.id, rt.roadmap.plan(projectId).version, 'person');

    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    expect(task.settings.projectRunStage).toBe('ideate');
    await rt.chat.idle();

    const items = rt.roadmap.items(projectId);
    expect(items.find((i) => i.title === 'Audit trail export')).toMatchObject({ committed: false, origin: 'agent' });
    expect(items.find((i) => i.title === 'Paid Stripe subscription billing tier')).toBeUndefined();
    const handoff = rt.chat.message(rt.projectRun.get(projectId)!.handoffMessageId!);
    expect(handoff.roadmapIdeas?.map((i) => ({ title: i.title, status: i.status }))).toEqual([
      { title: 'Audit trail export', status: 'applied' },
      { title: 'Paid Stripe subscription billing tier', status: 'pending' },
    ]);
    expect(rt.events.matching(projectId, 'authority.allowance_used', 'taskId', task.id).map((e) => e.payload)).toMatchObject([
      { allowance: 'direction_decisions', label: 'Audit trail export' },
    ]);
  });
});
