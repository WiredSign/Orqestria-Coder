import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });

/** Default script: write phases change a file, reviewers approve, documents echo the phase. */
const cooperative = (overrides: Partial<Record<'lead' | 'reviewer', ScriptFn>> = {}): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return overrides.reviewer ? overrides.reviewer(req) : { answer: APPROVE };
  if (overrides.lead) return overrides.lead(req);
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
};

type Member = Partial<Agent> & { name: string; provider: Agent['provider'] };

async function setup(script: ScriptFn, options: { team?: Member[]; liveModels?: boolean; retiredAgy?: boolean } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const providers = options.liveModels ? new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!,
    listModelsFn: async (adapter, cwd) => options.retiredAgy && adapter.id === 'antigravity'
      ? { provider: 'antigravity', source: 'live', models: ['current-review-high', 'current-review-medium'],
        options: [{ id: 'current-review', label: 'Current review model', efforts: ['medium', 'high'], defaultEffort: 'medium' }] }
      : ({ ...(await fakeListModels!(adapter, cwd)), source: 'live' }) }) : undefined;
  const rt = makeRuntime(dir, {}, { backend, ...(providers ? { providers } : {}) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  const team: Member[] = options.team ?? [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
  ];
  const agents = team.map((a) => rt.agents.create({ role: 'Engineer', preferredModel: null, fallbackModels: [], ...a } as never, 'test'));
  const byName = (n: string) => agents.find((a) => a.name === n)!;
  return { rt, backend, project, leo: byName('Leo'), maya: byName('Maya'), nova: byName('Nova') };
}

const leadCalls = (b: ScriptedBackend, phase?: string) => b.calls.filter((c) => c.role === 'lead' && (!phase || c.phase === phase));
const reviewerCalls = (b: ScriptedBackend, phase?: string) => b.calls.filter((c) => c.role === 'reviewer' && (!phase || c.phase === phase));

/** Saves the built-in `small` with `change` laid over the steps it names. */
function editSteps(rt: Runtime, change: Partial<Record<StepSettings['type'], Partial<StepSettings>>>) {
  const current = rt.workflows.get('small');
  const steps = current.steps.map((s) => (change[s.type] ? { ...s, ...change[s.type] } : s));
  return rt.workflows.save('small', { ...current, steps }, current.version, 'u');
}

async function runSmall(rt: Runtime, projectId: string) {
  const item = rt.workItems.create({ projectId, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
  await rt.orchestrator.start(item.id, 'u');
  await rt.orchestrator.waitForIdle();
  return item;
}

describe('Model level or exact model set on a step', () => {
  it('keeps host preview images as readable evidence without inventing image input capability', async () => {
    const { rt, backend, project } = await setup(cooperative(), { liveModels: true, retiredAgy: true, team: [
      { name: 'Leo', provider: 'antigravity', modelSelection: 'auto', preferredModel: 'retired-engine' },
      { name: 'Maya', provider: 'codex' }, { name: 'Nova', provider: 'codex' },
    ] });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Repair the stock report', preferredLeadAgentId: rt.agents.list().find(a => a.name === 'Leo')!.id }, 'test');
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const shot = await rt.attachments.upload(project.id, { name: 'report-preview.png', mime: 'image/png', bytes: png, workItemId: item.id }, 'orchestrator');
    rt.attachments.link([shot.id], 'preview', 'owned-preview-report');
    await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    const call = leadCalls(backend, 'implementation')[0]!;
    const path = rt.attachments.files([shot])[0]!.path;
    expect(call.attachments).toContainEqual(expect.objectContaining({ path, withPrompt: false }));
    expect(call.prompt).toContain(path);
    // A person's new visual requirement must still be sent as an image and gated.
    const supplied = await rt.attachments.upload(project.id, { name: 'required-design.png', mime: 'image/png', bytes: png, workItemId: item.id }, 'person');
    const files = (rt.orchestrator as unknown as { filesOf(id: string): Array<{ path: string; withPrompt?: boolean }> }).filesOf(item.id);
    expect(files.find(f => f.path === rt.attachments.files([supplied])[0]!.path)?.withPrompt).not.toBe(false);
  });

  it('keeps a weight-raised reviewer tier automatic when its shipped model retired', async () => {
    const { rt, backend, project } = await setup(cooperative(), { liveModels: true, retiredAgy: true, team: [
      { name: 'Leo', role: 'Lead developer', provider: 'claude-code', modelSelection: 'auto' },
      { name: 'Maya', role: 'Code reviewer', provider: 'antigravity', modelSelection: 'auto', preferredModel: 'retired-reviewer' },
      { name: 'Nova', role: 'QA reviewer', provider: 'antigravity', modelSelection: 'auto', preferredModel: 'retired-reviewer' },
    ] });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Validate the asset compiler',
      runPolicy: { weight: 'heavy' } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const reviews = reviewerCalls(backend, 'implementation');
    expect(reviews.length).toBeGreaterThan(0);
    // The Codex branch expected the first current agy catalog model. Merged with main (4ac61dba): no model is picked
    // from catalog order; the agent's next engine with a listed model goes first, its CLI's default after that.
    expect(reviews.every(call => call.model !== 'retired-reviewer' && call.agent.provider === 'codex' && call.model === 'gpt-6-astra')).toBe(true);
    const selections = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id)
      .flatMap(attempt => Object.values(attempt.selection.modelSelections ?? {}) as Array<{ source: string; tier: string; provider: string }>);
    expect(selections).toContainEqual(expect.objectContaining({ source: 'auto', tier: 'strong' }));
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('runs the step’s level on each agent’s provider', async () => {
    const { rt, backend, project } = await setup(cooperative());
    editSteps(rt, { implementation: { reviewerCount: 2, level: 'strong' } });
    const item = await runSmall(rt, project.id);

    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(leadCalls(backend, 'implementation')[0]).toMatchObject({ agent: { name: 'Leo' }, model: 'opus' });
    const reviewers = reviewerCalls(backend, 'implementation');
    expect(reviewers.find((c) => c.agent.name === 'Maya')!.model).toBe('gpt-6-astra');
    expect(reviewers.find((c) => c.agent.name === 'Nova')!.model).toBe('gemini-4-carbon-high');
  });

  it('leaves an agent on its own model when the step’s level is default', async () => {
    const { rt, backend, project } = await setup(cooperative(), {
      team: [
        { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'sonnet' },
        { name: 'Maya', role: 'Code reviewer', provider: 'codex', preferredModel: 'gpt-5.6-terra' },
        { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
      ],
    });
    editSteps(rt, { implementation: { reviewerCount: 2, level: 'default', model: 'opus' } });
    await runSmall(rt, project.id);

    // 'default' sets no level, so not even the exact model counts.
    expect(leadCalls(backend, 'implementation').map((c) => c.model)).toEqual(['sonnet']);
    const reviewers = reviewerCalls(backend, 'implementation');
    expect(reviewers.find((c) => c.agent.name === 'Maya')!.model).toBe('gpt-5.6-terra');
    expect(reviewers.find((c) => c.agent.name === 'Nova')!.model).toBeNull();
  });

  it('runs the exact model for the chosen lead only', async () => {
    const { rt, backend, project, leo } = await setup(cooperative());
    editSteps(rt, { implementation: { reviewerCount: 2, lead: leo.id, level: 'balanced', model: 'opus' } });
    await runSmall(rt, project.id);

    expect(leadCalls(backend, 'implementation')[0]).toMatchObject({ agent: { name: 'Leo' }, model: 'opus' });
    const reviewers = reviewerCalls(backend, 'implementation');
    expect(reviewers.find((c) => c.agent.name === 'Maya')!.model).toBe('gpt-6-sol');
    expect(reviewers.find((c) => c.agent.name === 'Nova')!.model).toBe('gemini-4-hydrogen-high');
  });

  it('falls back to the agent’s own models when the step’s is unsupported', async () => {
    const { rt, backend, project, leo } = await setup(
      cooperative({ lead: async (req) => {
        if (req.model === 'opus') return { ok: false, errorClass: 'model_unsupported' };
        writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
        return { answer: 'done' };
      } }),
      { team: [
        { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'sonnet', fallbackModels: ['haiku'] },
        { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
        { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
      ] },
    );
    editSteps(rt, { implementation: { lead: leo.id, level: 'strong', model: 'opus' } });
    const item = await runSmall(rt, project.id);

    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(leadCalls(backend, 'implementation').slice(0, 2).map((c) => c.model)).toEqual(['opus', 'sonnet']);
  });

  it('does not try the same model twice when the step’s is also the agent’s own', async () => {
    const { rt, backend, project, leo } = await setup(
      cooperative({ lead: async (req) => {
        if (req.model === 'opus') return { ok: false, errorClass: 'model_unsupported' };
        writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
        return { answer: 'done' };
      } }),
      { team: [
        { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus', fallbackModels: ['sonnet'] },
        { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
        { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
      ] },
    );
    editSteps(rt, { implementation: { lead: leo.id, level: 'strong', model: 'opus' } });
    await runSmall(rt, project.id);

    expect(leadCalls(backend, 'implementation').slice(0, 2).map((c) => c.model)).toEqual(['opus', 'sonnet']);
  });

  it('the item’s own model wins', async () => {
    const { rt, backend, project, leo, maya } = await setup(cooperative(), { liveModels: true });
    editSteps(rt, { implementation: { level: 'strong' } });
    const item = rt.workItems.create({
      projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'],
      runPolicy: { models: { [leo.id]: { provider: 'antigravity', model: 'gemini-4-argon-medium', effort: null } } },
    }, 'u');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    // Leo has a choice of his own on this item; the step's level only reaches Maya, who has none.
    expect(leadCalls(backend, 'implementation')[0]).toMatchObject({ agent: { name: 'Leo', provider: 'antigravity' }, model: 'gemini-4-argon-medium' });
    expect(reviewerCalls(backend, 'implementation')[0]).toMatchObject({ agent: { name: 'Maya' }, model: 'gpt-6-astra' });
  });

  it('follows changed model levels', async () => {
    const { rt, backend, project } = await setup(cooperative());
    editSteps(rt, { implementation: { level: 'strong' } });
    rt.workflows.setModelLevels({ 'claude-code': { strong: 'sonnet' } }, 'u');
    await runSmall(rt, project.id);

    expect(leadCalls(backend, 'implementation')[0]!.model).toBe('sonnet');
  });
});
