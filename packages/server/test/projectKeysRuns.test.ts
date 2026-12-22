import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { maskKeys, ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { KEY_REQUEST_FENCE } from '../src/workflow/keyRequest.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir = '';
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'fine', findings: [] });

async function setup(script: ScriptFn, settings?: Record<string, unknown>) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend, arenaProtocol: 'fixture' });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), ...(settings ? { settings } : {}) }, 'test');
  for (const a of [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
  ]) rt.agents.create({ ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  return { rt, backend, project };
}

const writes: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
  return { answer: 'done' };
};

describe('project keys in runs', () => {
  it('a writing lead gets the keys and their names; its reviewers get neither', async () => {
    const { rt, backend, project } = await setup(writes);
    rt.projectKeys.set(project.id, 'STRIPE_KEY', 'sk_live_123456789');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Charge cards' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    const lead = backend.calls.find((c) => c.role === 'lead' && c.mode === 'workspace_write')!;
    expect(lead.projectKeys).toEqual({ STRIPE_KEY: 'sk_live_123456789' });
    expect(lead.prompt).toContain('Project keys are set in your environment: STRIPE_KEY.');
    expect(lead.prompt).not.toContain('sk_live_123456789');
    const reviewer = backend.calls.find((c) => c.role === 'reviewer')!;
    expect(reviewer.projectKeys).toBeUndefined();
    expect(reviewer.prompt).not.toContain('Project keys are set');
  });

  it('a project without keys changes nothing', async () => {
    const { rt, backend, project } = await setup(writes);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    expect(backend.calls.every((c) => c.projectKeys === undefined && !c.prompt.includes('Project keys are set'))).toBe(true);
  });

  it('the test step runs with the keys, and the report masks them', async () => {
    const { rt, project } = await setup(writes, {
      testCommand: [process.execPath, '-e', 'console.log("key=" + process.env.STRIPE_KEY); process.exit(process.env.STRIPE_KEY ? 0 : 1)'],
    });
    rt.projectKeys.set(project.id, 'STRIPE_KEY', 'sk_live_123456789');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    const report = (rt.db.prepare("SELECT content FROM artifacts WHERE kind = 'test_report'").get() as { content: string }).content;
    expect(report).toContain('key=••••');
    expect(report).not.toContain('sk_live_123456789');
  });

  it('short values stay readable; longer ones are masked, also as JSON prints them', () => {
    expect(maskKeys('token sk_live_123456789 port 3000', ['sk_live_123456789', '3000'])).toBe('token •••• port 3000');
    const pem = '-----BEGIN KEY-----\nabc"def\n-----END KEY-----';
    expect(maskKeys(JSON.stringify({ text: `got ${pem}` }), [pem])).toBe(JSON.stringify({ text: 'got ••••' }));
  });
});

const asks = (names: string[]) => `I cannot charge cards without it.\n\`\`\`${KEY_REQUEST_FENCE}\n${JSON.stringify({ names, reason: 'Charging cards in the checkout' })}\n\`\`\``;

/** A lead that asks for `want` until its environment has every name, then writes. */
const asker = (want: string[]): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode !== 'workspace_write') return { answer: 'done' };
  if (want.some((name) => !req.projectKeys?.[name])) return { answer: asks(want) };
  writeFileSync(join(req.cwd, 'pay.txt'), 'x\n');
  return { answer: 'done' };
};

describe('asking for a missing project key', () => {
  it('blocks with the names, tells the lead how to ask, and goes on once the key is stored', async () => {
    const { rt, backend, project } = await setup(asker(['STRIPE_KEY']));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Checkout' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toEqual({ code: 'missing_project_key', names: ['STRIPE_KEY'], reason: 'Charging cards in the checkout' });
    expect(backend.calls[0]!.prompt).toContain('```orqestria-key');
    rt.projectKeys.set(project.id, 'STRIPE_KEY', 'sk_live_123456789');
    rt.orchestrator.resumeForKeys(project.id, 't');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    const last = backend.calls.filter((c) => c.role === 'lead' && c.mode === 'workspace_write').at(-1)!;
    expect(last.prompt).toContain('stored the project keys you asked for (STRIPE_KEY)');
  });

  it('resumes only the runs whose keys are all stored', async () => {
    let otherWorkId = '';
    const { rt, project } = await setup(async (req) => asker(rt.worktrees.forWorkItem(otherWorkId)?.path === req.cwd ? ['OTHER_KEY'] : ['STRIPE_KEY'])(req));
    const first = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Checkout' }, 't');
    const second = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Other work' }, 't');
    otherWorkId = second.id;
    await rt.orchestrator.start(first.id, 't');
    await rt.orchestrator.start(second.id, 't');
    await rt.orchestrator.waitForIdle();
    rt.projectKeys.set(project.id, 'STRIPE_KEY', 'sk_live_123456789');
    rt.orchestrator.resumeForKeys(project.id, 't');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(first.id).state).toBe('done');
    expect(rt.orchestrator.latestRun(second.id)!.blockedDetail).toMatchObject({ code: 'missing_project_key', names: ['OTHER_KEY'] });
  });

  it('a key it already has, or one it cannot have, is a note and no block', async () => {
    let asked = 0;
    const { rt, backend, project } = await setup(async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.mode !== 'workspace_write') return { answer: 'done' };
      if (asked++ === 0) return { answer: asks(['STRIPE_KEY', 'GIT_DIR']) };
      writeFileSync(join(req.cwd, 'pay.txt'), 'x\n');
      return { answer: 'done' };
    });
    rt.projectKeys.set(project.id, 'STRIPE_KEY', 'sk_live_123456789');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Checkout' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    const second = backend.calls.filter((c) => c.role === 'lead' && c.mode === 'workspace_write')[1]!;
    expect(second.prompt).toContain('STRIPE_KEY is already in your environment');
    expect(second.prompt).toContain('GIT_DIR cannot be a project key');
  });

  it('after two asks, a third waits for the person', async () => {
    const { rt, project } = await setup(async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      return { answer: asks([req.projectKeys?.A_KEY ? (req.projectKeys.B_KEY ? 'C_KEY' : 'B_KEY') : 'A_KEY']) };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Checkout' }, 't');
    await rt.orchestrator.start(item.id, 't');
    for (const name of ['A_KEY', 'B_KEY', 'C_KEY']) {
      await rt.orchestrator.waitForIdle();
      rt.projectKeys.set(project.id, name, `value-of-${name}`);
      rt.orchestrator.resumeForKeys(project.id, 't');
    }
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'missing_project_key', names: ['C_KEY'] });
  });

  it('a lead that keeps asking for what it cannot get stops after the limit and waits for the person', async () => {
    const { rt, backend, project } = await setup(async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      return { answer: asks(['NODE_OPTIONS']) };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Checkout' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.blockedDetail).toMatchObject({ code: 'missing_project_key', names: ['NODE_OPTIONS'] });
    expect(backend.calls.filter((c) => c.role === 'lead').length).toBe(3);
  });

  it('a key whose stored value is gone counts as missing', async () => {
    const { rt, project } = await setup(asker(['STRIPE_KEY']));
    rt.projectKeys.set(project.id, 'STRIPE_KEY', 'sk_live_123456789');
    const { secret_ref } = rt.db.prepare('SELECT secret_ref FROM project_keys').get() as { secret_ref: string };
    rmSync(join(rt.config.home, 'secrets', secret_ref.slice(5)));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Checkout' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'missing_project_key', names: ['STRIPE_KEY'] });
  });
});
