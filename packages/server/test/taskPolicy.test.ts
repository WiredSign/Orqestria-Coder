/**
 * Agent Hub task settings on a work item's runs (run_policy): reviewer strictness, review rounds,
 * automatic restarts, a CLI/model/effort per lead or reviewer, and Cortex as a lead or reviewer.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { git } from '../src/git.ts';
import { projectBranches } from '../src/projects.ts';
import { aggregate, type StoredReview } from '../src/workflow/reviews.ts';
import { cleanup, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const MAJOR = JSON.stringify({ verdict: 'changes_requested', summary: 'broken', findings: [{ severity: 'major', location: 'a.ts:1', evidence: 'returns 500', fix: 'fix it' }] });

const cooperative = (reviewer?: ScriptFn): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return reviewer ? reviewer(req) : { answer: APPROVE };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}-${Date.now()}.txt`), `${req.phase}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase}\n\nContent.` };
};

/**
 * The CLIs' lists for the effort tests, without running them: on Codex gpt-6-sol takes up to high,
 * gpt-5.6-luna only low and medium; Antigravity lists Claude Opus beside its Gemini models, one id
 * per level, as `agy models` does.
 */
const modelLists: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => {
  if (adapter.id === 'codex') {
    const options = [{ id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }, { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', efforts: ['low', 'medium'], defaultEffort: 'medium' }];
    return { provider: adapter.id, models: options.map((o) => o.id), source: 'live', options };
  }
  const models = [...adapter.knownModels, ...(adapter.id === 'antigravity' ? ['claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high'] : [])];
  return { provider: adapter.id, models, source: 'live', options: adapter.modelOptions(models) };
};

async function setup(script: ScriptFn) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn: modelLists }) });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'sonnet' }, 'test');
  // These tests exercise the existing configured engine/effort policy and its fallbacks.
  const maya = rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex', modelSelection: null }, 'test');
  return { rt, backend, project, leo, maya };
}

const review = (verdict: StoredReview['verdict'], severities: Array<'critical' | 'major' | 'minor' | 'suggestion'>): StoredReview => ({
  reviewerAgentId: 'r1', provider: 'codex', verdict, summary: 's', artifactHash: 'h',
  findings: severities.map((severity) => ({ severity, location: 'a.ts:1', evidence: 'seen', fix: '' })),
});

describe('reviewer strictness', () => {
  it('blocks on critical only when lenient, up to every finding when maximalist', () => {
    const minorOnly = [review('changes_requested', ['minor'])];
    expect(aggregate([review('changes_requested', ['major'])], 1, undefined, 'lenient').blocking).toBe(false);
    expect(aggregate([review('changes_requested', ['critical'])], 1, undefined, 'lenient').blocking).toBe(true);
    expect(aggregate(minorOnly, 1).blocking).toBe(false);
    expect(aggregate(minorOnly, 1, undefined, 'strict').blocking).toBe(true);
    expect(aggregate([review('approved', ['suggestion'])], 1, undefined, 'strict').blocking).toBe(false);
    expect(aggregate([review('approved', ['suggestion'])], 1, undefined, 'maximalist').blocking).toBe(true);
    // A maximalist reviewer's "changes requested" blocks without a finding.
    expect(aggregate([review('changes_requested', [])], 1, undefined, 'maximalist').reasons[0]).toMatch(/changes requested/);
  });

  it('tells the reviewers how strict to be', async () => {
    const { rt, backend, project, leo, maya } = await setup(cooperative());
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'], runPolicy: { strictness: 'maximalist' } }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(backend.calls.find((c) => c.role === 'reviewer')!.prompt).toContain('Strictness for this work item: maximalist');
  });
});

describe('models per lead and reviewer', () => {
  it('runs an agent on the CLI, model and effort the item chose for it', async () => {
    const { rt, backend, project, leo, maya } = await setup(cooperative());
    const item = rt.workItems.create({
      projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'],
      runPolicy: { models: { [leo.id]: { provider: 'antigravity', model: 'claude-opus-5-5-high', effort: null }, [maya.id]: { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'low' } } },
    }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    const lead = backend.calls.find((c) => c.role === 'lead')!;
    expect(lead).toMatchObject({ agent: { name: 'Leo', provider: 'antigravity' }, model: 'claude-opus-5-5-high' });
    const reviewer = backend.calls.find((c) => c.role === 'reviewer')!;
    expect(reviewer).toMatchObject({ agent: { name: 'Maya', provider: 'claude-code' }, model: 'claude-opus-5-5', effort: 'low' });
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(rt.orchestrator.reviews(rt.orchestrator.attempts(run.id)[0]!.id)[0]!.provider).toBe('claude-code');
  });

  it('lets Cortex lead on models it chose, without joining the team', async () => {
    const { rt, backend, project, maya } = await setup(cooperative());
    const cortex = rt.agents.cortex();
    expect(rt.agents.cortex().id).toBe(cortex.id);
    expect(rt.agents.list().map((a) => a.name)).toEqual(['Leo', 'Maya']);
    const item = rt.workItems.create({
      projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'],
      runPolicy: { models: { [cortex.id]: { provider: 'codex', model: 'gpt-6-sol', effort: 'high' } } },
    }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: cortex.id, reviewerAgentIds: [maya.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(backend.calls.filter((c) => c.role === 'lead').every((c) => c.agent.name === 'Cortex' && c.agent.provider === 'codex' && c.model === 'gpt-6-sol' && c.effort === 'high')).toBe(true);
  });
});

describe('effort per lead and reviewer', () => {
  /** Runs one subtask with Leo leading and Maya reviewing; returns the lead's and the reviewer's calls. */
  async function runWith(backend: ScriptedBackend, rt: Runtime, projectId: string, leadId: string, reviewerId: string, runPolicy = {}) {
    const item = rt.workItems.create({ projectId, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'], runPolicy }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leadId, reviewerAgentIds: [reviewerId] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    return { leads: backend.calls.filter((c) => c.role === 'lead'), reviews: backend.calls.filter((c) => c.role === 'reviewer') };
  }

  it('runs an agent at its own effort when the item chooses none, and at the CLI default without one', async () => {
    const { rt, backend, project, leo, maya } = await setup(cooperative());
    rt.agents.update(leo.id, { preferredEffort: 'high' }, 'test');
    const { leads, reviews } = await runWith(backend, rt, project.id, leo.id, maya.id);
    expect(leads.length).toBeGreaterThan(0);
    expect(leads.every((c) => c.agent.name === 'Leo' && c.model === 'sonnet' && c.effort === 'high')).toBe(true);
    expect(reviews.every((c) => c.agent.name === 'Maya' && c.effort === undefined)).toBe(true);
  });

  it('puts the item\'s choice first, and the agent\'s own level where the choice names none', async () => {
    const { rt, backend, project, leo, maya } = await setup(cooperative());
    rt.agents.update(leo.id, { preferredEffort: 'high' }, 'test');
    rt.agents.update(maya.id, { preferredModel: 'gpt-6-sol', preferredEffort: 'high' }, 'test');
    const { leads, reviews } = await runWith(backend, rt, project.id, leo.id, maya.id, {
      models: { [leo.id]: { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'low' }, [maya.id]: { provider: 'codex', model: 'gpt-6-sol', effort: null } },
    });
    expect(leads.every((c) => c.model === 'claude-opus-5-5' && c.effort === 'low')).toBe(true);
    expect(reviews.every((c) => c.model === 'gpt-6-sol' && c.effort === 'high')).toBe(true);
  });

  it('leaves the level to the CLI on a model that does not take it, and on Antigravity', async () => {
    const { rt, backend, project, leo, maya } = await setup(async (req) => {
      // Maya's preferred model is not on this account: she reviews on her fallback.
      if (req.role === 'reviewer' && req.model === 'gpt-6-sol') return { ok: false, errorClass: 'model_unsupported' };
      return cooperative()(req);
    });
    rt.agents.update(leo.id, { preferredEffort: 'high' }, 'test');
    rt.agents.update(maya.id, { preferredModel: 'gpt-6-sol', fallbackModels: ['gpt-5.6-luna'], preferredEffort: 'high' }, 'test');
    const { leads, reviews } = await runWith(backend, rt, project.id, leo.id, maya.id, {
      models: { [leo.id]: { provider: 'antigravity', model: 'claude-opus-5-5-medium', effort: null } },
    });
    expect(leads.every((c) => c.agent.provider === 'antigravity' && c.model === 'claude-opus-5-5-medium' && c.effort === undefined)).toBe(true);
    expect(reviews.map((c) => [c.model, c.effort])).toEqual(expect.arrayContaining([['gpt-6-sol', 'high'], ['gpt-5.6-luna', undefined]]));
  });
});

describe('effort of an Antigravity agent', () => {
  it('keeps the level it was given, and a run still leaves it to the model name', async () => {
    const { rt, backend, project, leo, maya } = await setup(cooperative());
    rt.agents.update(leo.id, { provider: 'antigravity', preferredModel: 'gemini-4-argon-medium', preferredEffort: 'high' }, 'test');
    expect(rt.agents.get(leo.id)).toMatchObject({ provider: 'antigravity', preferredEffort: 'high' });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const leads = backend.calls.filter((c) => c.role === 'lead');
    expect(leads.length).toBeGreaterThan(0);
    expect(leads.every((c) => c.agent.provider === 'antigravity' && c.model === 'gemini-4-argon-medium' && c.effort === undefined)).toBe(true);
  });
});

describe('review rounds and automatic restarts', () => {
  it('blocks after the item\'s own review rounds, then restarts it as often as allowed', async () => {
    const { rt, backend, project, leo, maya } = await setup(cooperative(() => ({ answer: MAJOR })));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'], runPolicy: { reviewRounds: 1, restarts: 1 } }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    // The restart runs right after the block; wait for it to settle as well.
    for (let i = 0; i < 20 && !rt.events.readAfter({ projectId: project.id, limit: 5000 }).some((e) => e.type === 'run.restarted'); i++) await new Promise((r) => setTimeout(r, 10));
    await rt.orchestrator.waitForIdle();
    for (let i = 0; i < 50 && rt.orchestrator.latestRun(item.id)!.state !== 'blocked'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      await rt.orchestrator.waitForIdle();
    }

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.budget.restartsUsed).toBe(1);
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    expect(events.filter((e) => e.type === 'run.restarted').map((e) => e.payload.restart)).toEqual([1]);
    expect(events.filter((e) => e.type === 'run.blocked')).toHaveLength(2);
    // Each round: the first attempt and one revision; twice (the start and the restart).
    expect(backend.calls.filter((c) => c.role === 'lead' && c.phase === 'implementation')).toHaveLength(4);
  });
});

describe('merging a finished task into a chosen branch', () => {
  it('lists the branches with the main one first picked, and merges into the branch asked for', async () => {
    const { rt, project, leo, maya } = await setup(cooperative());
    await git(project.repoPath, ['branch', 'develop']);
    const branches = await projectBranches(project.repoPath, project.defaultBranch);
    expect(branches.main).toBe('main');
    expect(branches.branches).toEqual(expect.arrayContaining(['main', 'develop']));

    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect((await projectBranches(project.repoPath, project.defaultBranch)).branches.some((b) => b.startsWith('cai/'))).toBe(false);

    const mainBefore = (await git(project.repoPath, ['rev-parse', 'main'])).stdout.trim();
    const result = await rt.integration.integrate(item.id, 'test', { targetBranch: 'develop' });
    expect(result).toMatchObject({ state: 'completed', targetBranch: 'develop' });
    expect((await git(project.repoPath, ['rev-parse', 'main'])).stdout.trim()).toBe(mainBefore);
    expect((await git(project.repoPath, ['log', '--oneline', '-1', 'develop'])).stdout).toContain('Integrate: Add health check');
    await expect(rt.integration.integrate(item.id, 'test', { targetBranch: '--force' })).rejects.toThrow('Invalid branch name');
    await expect(rt.integration.integrate(item.id, 'test', { targetBranch: 'nope' })).rejects.toThrow('There is no branch nope');
  });
});

