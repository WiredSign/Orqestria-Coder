/**
 * Board runs and the licence (licence keys design, "Where it is enforced"): without a valid key a
 * run starts no agent and waits with its own block reason; it continues by itself once a key is
 * activated, also after a restart, and a run waiting for the key is not resumed while there is none.
 */
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { publicKeyOf, signJws, signKey, type TrustedKey } from '../src/licence/key.ts';
import type { StatusFetch } from '../src/licence/service.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const { privateKey } = generateKeyPairSync('ed25519');
const trusted: TrustedKey[] = [{ kid: 'test-1', publicKey: publicKeyOf(privateKey) }];
const nowS = Math.floor(Date.now() / 1000);
const validKey = signKey({ sn: '7K2M9QXP', name: 'Kiss Péter', src: 'friend', plan: 'full', iat: nowS, exp: nowS + 30 * 86_400 }, 'test-1', privateKey);
const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const cooperative: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase} document\n\nContent.` };
};

/** The status file's answer, which a test can change to withdraw the key. */
const statusAnswer = { withdrawn: [] as string[] };
const licenceFetch = vi.fn<StatusFetch>(async () => ({
  ok: true, status: 200, headers: { get: () => null },
  text: async () => JSON.stringify({ status: signJws({ iat: nowS, withdrawn: statusAnswer.withdrawn }, 'test-1', privateKey) }),
}));

function runtime(backend: ScriptedBackend, extra: { cooldownMs?: number } = {}, required = true): Runtime {
  dir ??= scratchDir();
  const rt = makeRuntime(dir, {}, { backend, licence: { required, trusted }, licenceFetch, ...extra });
  runtimes.push(rt);
  return rt;
}

async function setup(script: ScriptFn = cooperative, extra: { cooldownMs?: number } = {}, required = true) {
  statusAnswer.withdrawn = [];
  const backend = new ScriptedBackend({ script });
  const rt = runtime(backend, extra, required);
  const repo = await makeRepo(dir!);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  // The kinds of work each covers, as whoever made the agent set them: allocation ranks by these, not the role's words.
  for (const a of [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code', roleKinds: ['developer'] },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex', roleKinds: ['reviewer'] },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity', roleKinds: ['reviewer', 'tester'] },
  ] as const) rt.agents.create({ ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  rt.orchestrator.recover();
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
  return { rt, backend, item, project };
}

/** Lets the scheduler and its timers settle: runs that resume start others when they end. */
async function settle(rt: Runtime, rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await rt.orchestrator.waitForIdle();
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** A lead that writes a file of its own each time, so several items' runs never clash. */
const distinct: ScriptFn = async (req) => {
  if (req.role === 'lead' && req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}-${Math.random()}.txt`), 'x\n');
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return cooperative(req);
};

describe('board runs and the licence', () => {
  it('completes a local Solo run before registration and after hosted access is withdrawn', async () => {
    vi.stubEnv('ORQESTRIA_LICENCE_STATUS_URL', 'https://account.example.invalid/status');
    const { rt, item, project, backend } = await setup(distinct, {}, false);
    expect(rt.licence.state().serial).toBeNull();
    await rt.orchestrator.start(item.id, 'owner');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('completed');
    const before = backend.calls.length;
    expect(before).toBeGreaterThan(0);
    rt.licence.activate(validKey);
    statusAnswer.withdrawn = ['7K2M9QXP'];
    await rt.licence.refreshStatus();
    expect(rt.licence.state().status).toBe('withdrawn');
    const next = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Update the animal census' }, 'owner');
    await rt.orchestrator.start(next.id, 'owner');
    await rt.orchestrator.waitForIdle();
    expect(backend.calls.length).toBeGreaterThan(before);
    expect(rt.orchestrator.latestRun(next.id)?.state).toBe('completed');
  });

  it('blocks a run without a licence before any execution', async () => {
    const { rt, backend, item } = await setup();
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toEqual({ code: 'licence' });
    expect(run.blockedReason).toBe('Waiting for a licence key');
    expect(run.executionCount).toBe(0);
    expect(backend.calls).toHaveLength(0);
  });

  it('resumes the blocked run when a key is activated, and it completes', async () => {
    const { rt, item } = await setup();
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    rt.licence.activate(validKey);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('keeps a run blocked after a restart without a key, and resumes it once one is activated', async () => {
    const first = await setup();
    await first.rt.orchestrator.start(first.item.id, 'gabor');
    await first.rt.orchestrator.waitForIdle();
    first.rt.close();
    runtimes.splice(runtimes.indexOf(first.rt), 1);

    const backend = new ScriptedBackend({ script: cooperative });
    const rt = runtime(backend);
    rt.orchestrator.recover();
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(first.item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toEqual({ code: 'licence' });
    expect(backend.calls).toHaveLength(0);

    rt.licence.activate(validKey);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(first.item.id)!.state).toBe('completed');
  });

  it('blocks for the licence when it ends before the reviews, instead of storing an invalid review', async () => {
    let rt!: Runtime;
    const { rt: made, item, backend } = await setup(async (req) => {
      if (req.role === 'lead' && req.mode === 'workspace_write') {
        writeFileSync(join(req.cwd, 'a.txt'), 'a\n');
        statusAnswer.withdrawn = ['7K2M9QXP'];
        await rt.licence.refreshStatus();
        return { answer: 'LEAD-SELF-SUMMARY: changed files' };
      }
      return cooperative(req);
    });
    rt = made;
    rt.licence.activate(validKey);
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toEqual({ code: 'licence' });
    expect(backend.calls.filter((c) => c.role === 'reviewer')).toHaveLength(0);
    const reviews = rt.db.prepare('SELECT verdict FROM reviews').all() as Array<{ verdict: string }>;
    expect(reviews).toEqual([]);
  });

  it('leaves Ready work untouched without a key, and starts all of it once one is activated', async () => {
    const { rt, project } = await setup(distinct);
    rt.boardSettings.save(project.id, { maxActiveRuns: 1 }, 'gabor');
    const items = ['A', 'B', 'C'].map((title) => rt.workItems.create({ projectId: project.id, type: 'subtask', title }, 'gabor'));
    for (const item of items) rt.workItems.transition(item.id, 'ready', { actor: 'gabor' });
    rt.orchestrator.fillSlots(project.id);
    await settle(rt, 10);
    expect(items.map((item) => [rt.workItems.get(item.id).state, rt.orchestrator.latestRun(item.id)?.state ?? null])).toEqual([['ready', null], ['ready', null], ['ready', null]]);
    rt.licence.activate(validKey);
    await settle(rt);
    expect(items.map((item) => rt.orchestrator.latestRun(item.id)?.state)).toEqual(['completed', 'completed', 'completed']);
  });

  it('continues every run that waited for the key, also beyond the active-run limit', async () => {
    const { rt, project } = await setup(distinct);
    const items = ['A', 'B', 'C'].map((title) => rt.workItems.create({ projectId: project.id, type: 'subtask', title }, 'gabor'));
    for (const item of items) await rt.orchestrator.start(item.id, 'gabor');
    await settle(rt, 5);
    expect(items.map((item) => rt.orchestrator.latestRun(item.id)!.blockedDetail)).toEqual([{ code: 'licence' }, { code: 'licence' }, { code: 'licence' }]);
    rt.boardSettings.save(project.id, { maxActiveRuns: 1 }, 'gabor');
    rt.licence.activate(validKey);
    await settle(rt);
    expect(items.map((item) => rt.orchestrator.latestRun(item.id)?.state)).toEqual(['completed', 'completed', 'completed']);
  });

  it('is not resumed by a quota release while there is no key', async () => {
    const { rt, item } = await setup(cooperative, { cooldownMs: 50 });
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    const attempts = rt.orchestrator.attempts(run.id).length;
    rt.monitor.recordOutcome('codex', { ok: false, cancelled: false, errorClass: 'rate_limited' }, 'test');
    const released = () => rt.events.readAfter({ after: 0, limit: 10_000 }).some((e) => e.type === 'provider.released');
    for (let i = 0; i < 100 && !released(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(released()).toBe(true);
    await settle(rt, 5);
    expect(rt.orchestrator.attempts(run.id)).toHaveLength(attempts);
    expect(rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'run.resumed')).toHaveLength(0);
  });

  it('waits for the key when it ends while the run waits for a CLI slot, without spending an execution', async () => {
    let free!: () => void;
    const held = new Promise<void>((r) => { free = r; });
    let first = true;
    const { rt, project } = await setup(async (req) => {
      if (first && req.role === 'lead') {
        first = false;
        await held;
      }
      return distinct(req);
    });
    rt.settings.update({ 'providers.maxConcurrent': 1 }, 'test');
    rt.licence.activate(validKey);
    const a = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'A' }, 'gabor');
    const b = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'B' }, 'gabor');
    await rt.orchestrator.start(a.id, 'gabor');
    await rt.orchestrator.start(b.id, 'gabor');
    await new Promise((r) => setTimeout(r, 200));
    statusAnswer.withdrawn = ['7K2M9QXP'];
    await rt.licence.refreshStatus();
    free();
    await settle(rt, 5);
    const runB = rt.orchestrator.latestRun(b.id)!;
    expect(runB.blockedDetail).toEqual({ code: 'licence' });
    expect(runB.executionCount).toBe(0);
    expect(rt.db.prepare("SELECT COUNT(*) AS n FROM executions WHERE error_class = 'licence'").get()).toEqual({ n: 0 });
  });
});
