/**
 * A workflow run walks its agent's engines (engines.ts): a CLI that cannot run is skipped, one that
 * runs out of quota, cannot take the model, is missing or signed out passes the work to the next
 * engine of the same agent. When the whole chain is out the run waits for the earliest CLI, or says
 * that no CLI can run the agent; it never hands the work to another agent (spec goal 3).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { groupAlive, runProcess, type ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { signInChanged } from '../src/blockReasons.ts';
import type { Engine } from '../src/engines.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import type { RunPolicy } from '../src/workItems.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });

/** Write phases change a file, reviewers approve, documents echo the phase. */
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'changed files' };
  }
  return { answer: `# ${req.phase}\n\nContent.` };
};

const CHAIN: Engine[] = [
  { provider: 'codex', model: 'astra', effort: 'high' },
  { provider: 'antigravity', model: 'argon', effort: 'high' },
];

type Member = Partial<Agent> & { name: string; provider: Agent['provider'] };
/** The other CLIs missing, so that an agent without fallback engines has only its own. */
const ONLY_CLAUDE = (): ProviderId[] => ['codex', 'antigravity'];

const LEO: Member = { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus', preferredEffort: 'high', fallbackEngines: CHAIN };

/** A probe that finds the CLIs in `missing` not installed. */
const probeWithout = (missing: () => ProviderId[]): ConstructorParameters<typeof ProviderHealthService>[0]['probeFn'] => async (adapter, cwd) => (
  missing().includes(adapter.id) ? { provider: adapter.id, installed: false, auth: { state: 'unknown', source: 'test' } } : fakeProbe!(adapter, cwd)
);

type ListModels = ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'];
const liveModels: ListModels = async (adapter, cwd) => ({ ...(await fakeListModels!(adapter, cwd)), source: 'live' });

async function setup(script: ScriptFn, options: { team?: Member[]; missing?: () => ProviderId[]; cooldownMs?: number; now?: () => number; list?: ListModels } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const providers = new ProviderHealthService({ cwd: dir, probeFn: probeWithout(options.missing ?? (() => [])), listModelsFn: options.list ?? fakeListModels! });
  const rt = makeRuntime(dir, {}, { backend, providers, ...(options.cooldownMs ? { cooldownMs: options.cooldownMs } : {}), ...(options.now ? { now: options.now } : {}) });
  runtimes.push(rt);
  // The probes as the server warms them at start: the engine gate reads the last result.
  await rt.providers.get();
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const agents = (options.team ?? [LEO]).map((a) => rt.agents.create({ role: 'Engineer', preferredModel: null, fallbackModels: [], fallbackEngines: [], ...a } as never, 'test'));
  const byName = (n: string) => agents.find((a) => a.name === n)!;
  return { rt, backend, project, byName };
}

async function startTask(rt: Runtime, projectId: string, runPolicy?: RunPolicy) {
  const item = rt.workItems.create({ projectId, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'], ...(runPolicy ? { runPolicy } : {}) }, 'u');
  await rt.orchestrator.start(item.id, 'u');
  await rt.orchestrator.waitForIdle();
  return { item, run: () => rt.orchestrator.latestRun(item.id)! };
}

const calls = (backend: ScriptedBackend) => backend.calls.map((c) => [c.agent.provider, c.model]);
/** The notices the runtime posted after the first `seen` events, by type. */
const noticesSince = (rt: Runtime, seen: number) => rt.events.readAfter({ after: 0, limit: 10_000 }).slice(seen).filter((e) => e.type === 'notice.posted').map((e) => (e.payload.notice as { type: string }).type);
const types = (rt: Runtime) => rt.events.readAfter({ after: 0, limit: 10_000 }).map((e) => e.type);
const implementation = (rt: Runtime, runId: string) => rt.orchestrator.attempts(runId).find((a) => a.phase === 'implementation')!;

describe('the engine chain of a workflow run', () => {
  it.each([true, undefined])('only falls back after a started model rejection with proof of no work (%s)', async (proof) => {
    const { rt, backend, project } = await setup(async req => req.model === 'gpt-6-astra'
      ? { ok: false, processStarted: true, errorClass: 'model_unsupported', ...(proof ? { rejectedBeforeWork: proof } : {}) }
      : writer(req), {
      team: [{ name: 'Orion', role: 'Lead developer', provider: 'codex', preferredModel: 'gpt-6-astra', fallbackModels: ['gpt-6-sol'] }],
      list: liveModels,
    });
    const { run } = await startTask(rt, project.id);

    if (proof) {
      expect(calls(backend).slice(0, 2)).toEqual([['codex', 'gpt-6-astra'], ['codex', 'gpt-6-sol']]);
      expect(run().state).toBe('waiting_approval');
    } else {
      expect(calls(backend)).toEqual([['codex', 'gpt-6-astra']]);
      expect(run().blockedDetail?.code).toBe('recovery_required');
    }
  });

  it('falls through to the next CLI when the first is out of quota', async () => {
    const { rt, backend, project, byName } = await setup(async (req) => (req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'quota_exhausted', answer: 'Health route evidence: inspect src/health.ts before changing it.', log: 'PRIVATE PROVIDER LOG', sessionId: 'PRIVATE SESSION' } : writer(req)));
    const { run } = await startTask(rt, project.id);

    expect(calls(backend)).toEqual([['claude-code', 'opus'], ['codex', 'gpt-6-astra']]);
    expect(backend.calls[1]!.prompt).toContain('Health route evidence: inspect src/health.ts before changing it.');
    expect(backend.calls[1]!.prompt).not.toMatch(/PRIVATE PROVIDER LOG|PRIVATE SESSION/);
    // Leo goes on on Codex: the phase has its artifact and waits for a person, as a phase without reviewers does.
    expect(run().state).toBe('waiting_approval');
    expect(implementation(rt, run().id)).toMatchObject({ leadAgentId: byName('Leo').id, artifactId: expect.any(String) });
    expect(types(rt)).not.toContain('execution.handoff');
    // Each execution records the CLI and the model it ran on.
    expect(rt.orchestrator.executions(run().id).map((e) => [e.provider, e.model, e.state])).toEqual([['claude-code', 'opus', 'failed'], ['codex', 'gpt-6-astra', 'succeeded']]);
  });

  it('tells the next CLI which files the one out of quota already changed, so it goes on instead of starting over', async () => {
    const { rt, backend, project } = await setup(async (req) => {
      if (req.agent.provider === 'claude-code' && req.mode === 'workspace_write') {
        writeFileSync(join(req.cwd, 'ledger-rounding.txt'), 'half done\n');
        return { ok: false, errorClass: 'quota_exhausted' };
      }
      return writer(req);
    });
    await startTask(rt, project.id);
    const next = backend.calls.find((call) => call.agent.provider === 'codex' && call.mode === 'workspace_write')!;
    expect(next.prompt).toContain('ledger-rounding.txt');
  });

  it('skips a CLI that is not installed without running it', async () => {
    const { rt, backend, project } = await setup(writer, { missing: () => ['claude-code'] });
    await startTask(rt, project.id);

    expect(calls(backend)[0]).toEqual(['codex', 'gpt-6-astra']);
    expect(backend.calls.some((c) => c.agent.provider === 'claude-code')).toBe(false);
  });

  it('falls through on a missing binary', async () => {
    const { rt, backend, project } = await setup(async (req) => (
      req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'quota_exhausted' }
        : req.agent.provider === 'codex' ? { ok: false, errorClass: 'not_installed' }
          : writer(req)
    ));
    const { run } = await startTask(rt, project.id);

    expect(calls(backend)).toEqual([['claude-code', 'opus'], ['codex', 'gpt-6-astra'], ['antigravity', 'gemini-4-argon-high']]);
    expect(run().state).toBe('waiting_approval');
    // The prompt is built for the CLI each engine runs on: only Antigravity's carries agy's tool rule.
    expect(backend.calls.map((c) => c.prompt.includes('Never call invoke_subagent'))).toEqual([false, false, true]);
    // Codex counts as not installed until a probe finds it again.
    expect(rt.engines.blockOf('codex')).toBe('not_installed');
  });

  it('waits for the earliest CLI when every engine is out', async () => {
    let n = 0;
    const { rt, backend, project } = await setup(async (req) => (++n <= 3 ? { ok: false, errorClass: 'rate_limited' } : writer(req)), { cooldownMs: 400 });
    // The server takes the runs over (main.ts): from then on a release resumes the runs waiting for it.
    rt.orchestrator.recover();
    const { run } = await startTask(rt, project.id);

    expect(run().state).toBe('blocked');
    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers' });
    const waiting = run().blockedDetail as { providers: Array<{ provider: string }> };
    expect(waiting.providers.map((p) => p.provider)).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(backend.calls).toHaveLength(3);

    await new Promise((r) => setTimeout(r, 700));
    await rt.orchestrator.waitForIdle();
    const events = rt.events.readAfter({ after: 0, limit: 10_000 });
    expect(events.find((e) => e.type === 'run.resumed')!.actor).toBe('scheduler');
    const firstReleased = events.find((e) => e.type === 'provider.released')!.payload.provider;
    expect(backend.calls[3]!.agent.provider).toBe(firstReleased);
    expect(run().state).not.toBe('blocked');
  });

  it('runs on a CLI whose hold ended while a later engine ran, instead of saying no CLI can run', async () => {
    let claudeHeld = () => true;
    const { rt, backend, project } = await setup(async (req) => {
      if (req.agent.provider !== 'codex') return writer(req);
      // Codex runs until Claude Code's hold is over, then runs out of quota itself.
      while (claudeHeld()) await new Promise((r) => setTimeout(r, 20));
      return { ok: false, errorClass: 'rate_limited' };
    }, { missing: () => ['antigravity'], cooldownMs: 1500 });
    // The hold outlasts the attempt's preparation (worktree, reuse check) whatever the machine's load.
    claudeHeld = () => !rt.monitor.isAvailable('claude-code');
    rt.monitor.recordOutcome('claude-code', { ok: false, errorClass: 'rate_limited' }, 'test');
    const { run } = await startTask(rt, project.id);

    expect(calls(backend)).toEqual([['codex', 'gpt-6-astra'], ['claude-code', 'opus']]);
    expect(run().state).toBe('waiting_approval');
    expect(rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'notice.posted')).toEqual([]);
  });

  it('leaves a waiting run waiting after a release until the server takes the runs over', async () => {
    let limited = true;
    // A runtime a one-off command builds (cli.ts): its scripted backend must never resume the person's runs.
    const { rt, backend, project } = await setup(async (req) => (req.agent.provider === 'claude-code' && limited ? { ok: false, errorClass: 'rate_limited' } : writer(req)), {
      team: [{ ...LEO, fallbackEngines: [] }],
      missing: ONLY_CLAUDE,
      cooldownMs: 200,
    });
    const { run } = await startTask(rt, project.id);
    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers' });
    limited = false;

    await new Promise((r) => setTimeout(r, 500));
    await rt.orchestrator.waitForIdle();
    expect(types(rt)).toContain('provider.released');
    expect(run().state).toBe('blocked');
    expect(backend.calls).toHaveLength(1);

    // The server takes the runs over (main.ts): the run whose CLI is back goes on.
    rt.orchestrator.recover();
    await rt.orchestrator.waitForIdle();
    expect(run().state).toBe('waiting_approval');
    expect(backend.calls).toHaveLength(2);
  });

  it('blocks with no_engine when no CLI can run', async () => {
    const { rt, backend, project } = await setup(writer, { missing: () => ['claude-code', 'codex', 'antigravity'] });
    const { run } = await startTask(rt, project.id);

    expect(run().state).toBe('blocked');
    expect(run().blockedDetail).toEqual({
      code: 'no_engine',
      agent: 'Leo',
      engines: [{ provider: 'claude-code', state: 'not_installed' }, { provider: 'codex', state: 'not_installed' }, { provider: 'antigravity', state: 'not_installed' }],
    });
    expect(run().blockedReason).toBe('No CLI can run Leo now — claude-code: not_installed; codex: not_installed; antigravity: not_installed');
    expect(backend.calls).toHaveLength(0);
  });

  it('goes on by itself once a CLI of its chain is installed, and at a server start that finds one', async () => {
    let missing: ProviderId[] = ['claude-code', 'codex', 'antigravity'];
    const { rt, backend, project } = await setup(writer, { missing: () => missing });
    const { run } = await startTask(rt, project.id);
    expect(run().blockedDetail).toMatchObject({ code: 'no_engine' });

    // The server takes the runs over while nothing is installed yet: the run stays where it is.
    rt.orchestrator.recover();
    await rt.orchestrator.waitForIdle();
    expect(run().state).toBe('blocked');

    // The person installs Codex; the setup probes it, and the run goes on there.
    missing = ['claude-code', 'antigravity'];
    await rt.providers.probeOne('codex');
    await rt.orchestrator.waitForIdle();
    expect(run().state).toBe('waiting_approval');
    expect(calls(backend)[0]).toEqual(['codex', 'gpt-6-astra']);
  });

  it('runs on the one CLI the machine has when the chain the person set names none of it', async () => {
    const { rt, backend, project, byName } = await setup(writer, { team: [{ ...LEO, fallbackEngines: [CHAIN[0]!] }], missing: () => ['claude-code', 'codex'] });
    const { run } = await startTask(rt, project.id);

    expect(run().state).toBe('waiting_approval');
    expect(new Set(backend.calls.map((c) => c.agent.provider))).toEqual(new Set(['antigravity']));
    expect(implementation(rt, run().id).leadAgentId).toBe(byName('Leo').id);
  });

  it('runs an agent whose model a person fixed on a CLI the machine lacks on the CLI it has', async () => {
    const { rt, backend, project } = await setup(writer, { team: [{ ...LEO, modelSelection: 'manual', fallbackEngines: [] }], missing: () => ['claude-code', 'antigravity'] });
    const { run } = await startTask(rt, project.id);

    expect(run().state).toBe('waiting_approval');
    expect(new Set(backend.calls.map((c) => c.agent.provider))).toEqual(new Set(['codex']));
    // The run is no longer the person's exact model: it is not recorded or checked as one.
    expect(JSON.stringify(implementation(rt, run().id).selection)).not.toContain('manual_model');
  });

  it('runs on the agent’s own chain when the engine the item chose is on a CLI the machine lacks', async () => {
    const { rt, backend, project, byName } = await setup(writer, { missing: () => ['codex'], list: liveModels });
    const { run } = await startTask(rt, project.id, { models: { [byName('Leo').id]: { provider: 'codex', model: 'gpt-6-sol', effort: null } } });

    expect(run().state).toBe('waiting_approval');
    expect(calls(backend)[0]).toEqual(['claude-code', 'opus']);
    expect(JSON.stringify(implementation(rt, run().id).selection)).not.toContain('work_item_choice');
  });

  it('keeps a model a person fixed waiting for its CLI while that CLI is on the machine', async () => {
    const { rt, backend, project } = await setup(async (req) => (req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'quota_exhausted' } : writer(req)), {
      team: [{ ...LEO, modelSelection: 'manual', fallbackEngines: [] }], list: liveModels,
    });
    const { run } = await startTask(rt, project.id);

    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers', providers: [expect.objectContaining({ provider: 'claude-code' })] });
    expect(new Set(backend.calls.map((c) => c.agent.provider))).toEqual(new Set(['claude-code']));
  });

  it('asks the probes again before it says no CLI can run the lead', async () => {
    let missing: ProviderId[] = [];
    let failed = false;
    const { rt, backend, project } = await setup(async (req) => (req.role === 'lead' && !failed ? (failed = true, { ok: false, errorClass: 'unknown' }) : writer(req)), { missing: () => missing });
    const { item, run } = await startTask(rt, project.id);
    expect(run().blockedDetail).toMatchObject({ code: 'execution_failed', agent: 'Leo' });

    // The last probe found no CLI; Claude Code was installed after it.
    missing = ['claude-code', 'codex', 'antigravity'];
    await rt.providers.get(true);
    missing = [];
    rt.orchestrator.resume(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(calls(backend)).toEqual([['claude-code', 'opus'], ['claude-code', 'opus']]);
    expect(run().state).toBe('waiting_approval');
  });

  it('runs an agent without fallback engines on another CLI that can run, never on another agent', async () => {
    const { rt, backend, project, byName } = await setup(async (req) => (req.agent.name === 'Leo' && req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'quota_exhausted' } : writer(req)), {
      team: [{ ...LEO, fallbackEngines: [] }, { name: 'Maya', role: 'Developer', provider: 'codex' }],
    });
    const { run } = await startTask(rt, project.id);

    expect(run().state).not.toBe('blocked');
    expect(calls(backend).slice(0, 2)).toEqual([['claude-code', 'opus'], ['codex', 'gpt-6-astra']]);
    expect(backend.calls.some((c) => c.role === 'lead' && c.agent.name === 'Maya')).toBe(false);
    expect(implementation(rt, run().id).leadAgentId).toBe(byName('Leo').id);
  });

  it('keeps an agent without fallback engines waiting when no other CLI can run either', async () => {
    const { rt, backend, project } = await setup(async (req) => (req.agent.name === 'Leo' ? { ok: false, errorClass: 'quota_exhausted' } : writer(req)), {
      team: [{ ...LEO, fallbackEngines: [] }, { name: 'Maya', role: 'Developer', provider: 'codex' }],
      missing: ONLY_CLAUDE,
    });
    const { run } = await startTask(rt, project.id);

    expect(run().state).toBe('blocked');
    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers', providers: [expect.objectContaining({ provider: 'claude-code' })] });
    expect(backend.calls.some((c) => c.agent.name === 'Maya')).toBe(false);
    expect(types(rt)).not.toContain('execution.handoff');
  });

  it('uses the step’s level on the engine’s own CLI', async () => {
    const { rt, backend, project } = await setup(async (req) => (
      req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'quota_exhausted' }
        : req.model === 'gpt-6-sol' ? { ok: false, errorClass: 'model_unsupported' }
          : writer(req)
    ));
    const small = rt.workflows.get('small');
    const steps = small.steps.map((s): StepSettings => (s.type === 'implementation' ? { ...s, level: 'strong' } : s));
    rt.workflows.save('small', { ...small, steps }, small.version, 'u');
    // A level that differs from Leo's own Codex model, so both are seen.
    rt.workflows.setModelLevels({ codex: { strong: 'sol' } }, 'u');
    await startTask(rt, project.id);

    // Codex's strong level first, then Leo's own Codex model.
    expect(calls(backend)).toEqual([['claude-code', 'opus'], ['codex', 'gpt-6-sol'], ['codex', 'gpt-6-astra']]);
  });

  it('keeps an engine the item pinned waiting, without falling through to the agent’s own chain', async () => {
    const { rt, backend, project, byName } = await setup(async (req) => (req.agent.provider === 'codex' ? { ok: false, errorClass: 'quota_exhausted' } : writer(req)), { list: liveModels });
    const { run } = await startTask(rt, project.id, { models: { [byName('Leo').id]: { provider: 'codex', model: 'gpt-6-sol', effort: null } } });

    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers', providers: [expect.objectContaining({ provider: 'codex' })] });
    expect((run().blockedDetail as { providers: unknown[] }).providers).toHaveLength(1);
    expect(calls(backend)).toEqual([['codex', 'gpt-6-sol']]);
  });

  it('resumes a run that waits only for a CLI whose hold ended just after another CLI’s', async () => {
    let codexRuns = 0;
    let monitorTime = Date.now();
    const { rt, backend, project, byName } = await setup(async (req) => (req.agent.provider === 'codex' && ++codexRuns === 1 ? { ok: false, errorClass: 'quota_exhausted' } : writer(req)), { cooldownMs: 300, now: () => monitorTime, list: liveModels });
    // The server takes the runs over (main.ts): releases resume them from then on.
    void rt.orchestrator.recover();
    const { run } = await startTask(rt, project.id, { models: { [byName('Leo').id]: { provider: 'codex', model: 'gpt-6-sol', effort: null } } });
    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers', providers: [expect.objectContaining({ provider: 'codex' })] });
    expect((run().blockedDetail as { providers: unknown[] }).providers).toHaveLength(1);

    // Claude Code's hold ends 10 ms before Codex's: the monitor's timer is set for Claude Code.
    const codexBack = Date.parse(rt.monitor.hold('codex')!.until);
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 100, status: 'rate_limited', resetsAt: new Date(codexBack - 10).toISOString(), source: 'test', observedAt: new Date().toISOString() }], null);
    // Freeze only the monitor clock during durable fixture writes, then cross both deadlines.
    monitorTime = codexBack + 1;
    await new Promise((r) => setTimeout(r, 400));
    await rt.orchestrator.waitForIdle();

    expect(calls(backend)).toEqual([['codex', 'gpt-6-sol'], ['codex', 'gpt-6-sol']]);
    expect(run().state).toBe('waiting_approval');
  });

  it('goes on on a CLI of the chain that is installed again, without waiting for the held ones', async () => {
    let antigravityMissing = true;
    const { rt, backend, project } = await setup(async (req) => (req.agent.provider === 'antigravity' ? writer(req) : { ok: false, errorClass: 'quota_exhausted' }), {
      missing: () => (antigravityMissing ? ['antigravity'] : []), cooldownMs: 60_000,
    });
    void rt.orchestrator.recover();
    const { run } = await startTask(rt, project.id);
    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers' });
    expect((run().blockedDetail as { providers: Array<{ provider: string }> }).providers.map((p) => p.provider)).toEqual(['claude-code', 'codex']);

    // The next check finds Antigravity: the run goes on there now, not in a minute.
    antigravityMissing = false;
    await rt.providers.get(true);
    await rt.orchestrator.waitForIdle();
    expect(backend.calls.at(-1)?.agent.provider).toBe('antigravity');
    expect(run().state).not.toBe('blocked');
  });

  it('waits for a held CLI when another CLI of the chain refused the sign-in', async () => {
    const { rt, project } = await setup(async (req) => (req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'auth' } : writer(req)), {
      team: [{ ...LEO, fallbackEngines: [CHAIN[0]!] }],
    });
    rt.monitor.recordOutcome('codex', { ok: false, errorClass: 'rate_limited' }, 'test');
    const { run } = await startTask(rt, project.id);

    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers', providers: [expect.objectContaining({ provider: 'codex' })] });
  });

  it('fails as before when a run’s output does not parse, even when that marks its only CLI degraded', async () => {
    const { rt, project } = await setup(async (req) => (req.role === 'lead' ? { ok: false, errorClass: 'invalid_output' } : writer(req)), {
      team: [{ ...LEO, fallbackEngines: [] }],
      missing: ONLY_CLAUDE,
    });
    for (let i = 0; i < 2; i++) rt.monitor.recordOutcome('claude-code', { ok: false, errorClass: 'invalid_output' }, 'test');
    const { run } = await startTask(rt, project.id);

    expect(rt.monitor.degraded('claude-code')).not.toBeNull();
    expect(run().blockedDetail).toMatchObject({ code: 'execution_failed', agent: 'Leo', error: 'invalid_output', unstarted: true });
  });

  it('hands the review to a person when no other agent could review, though a CLI of the lead’s chain is held', async () => {
    const { rt, project } = await setup(writer);
    rt.monitor.recordOutcome('codex', { ok: false, errorClass: 'rate_limited' }, 'test');
    const { run } = await startTask(rt, project.id);

    expect(run().state).toBe('waiting_approval');
    expect(rt.orchestrator.approvals(project.id, 'pending')).toHaveLength(1);
  });

  it('waits for the CLI of a reviewer it had to leave out, and only that CLI’s release resumes it', async () => {
    const { rt, project } = await setup(writer, { team: [{ ...LEO, fallbackEngines: [] }, { name: 'Maya', role: 'Code reviewer', provider: 'codex', fallbackEngines: [{ provider: 'antigravity', model: 'argon', effort: 'high' }] }], missing: () => ['antigravity'] });
    rt.monitor.recordOutcome('codex', { ok: false, errorClass: 'rate_limited' }, 'test');
    const { item, run } = await startTask(rt, project.id);

    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers', providers: [expect.objectContaining({ provider: 'codex' })] });
    expect(rt.orchestrator.resumeWaiting('claude-code')).toEqual([]);
    expect(rt.orchestrator.resumeWaiting('codex')).toEqual([item.id]);
  });

  it('goes on after a restart on a CLI of the chain that can run, while the ones it waited for are still held', async () => {
    const { rt, project } = await setup(async (req) => (req.agent.provider === 'antigravity' ? writer(req) : { ok: false, errorClass: 'quota_exhausted' }), {
      missing: () => ['antigravity'], cooldownMs: 60_000,
    });
    void rt.orchestrator.recover();
    const { item, run } = await startTask(rt, project.id);
    expect((run().blockedDetail as { providers: Array<{ provider: string }> }).providers.map((p) => p.provider)).toEqual(['claude-code', 'codex']);
    rt.close();
    runtimes.splice(runtimes.indexOf(rt), 1);

    // The runtime starts again with Antigravity installed, before the holds end: once its CLIs are checked, the run goes on there.
    const backend = new ScriptedBackend({ script: writer });
    const providers = new ProviderHealthService({ cwd: dir!, probeFn: probeWithout(() => []), listModelsFn: fakeListModels! });
    const restarted = makeRuntime(dir!, {}, { backend, providers });
    runtimes.push(restarted);
    restarted.orchestrator.recover();
    await restarted.providers.get();
    await new Promise((r) => setImmediate(r));
    await restarted.orchestrator.waitForIdle();
    expect(calls(backend).map(([provider]) => provider)).toEqual(['antigravity']);
    expect(restarted.orchestrator.latestRun(item.id)!.state).not.toBe('blocked');
  });

  it('resumes a waiting run after a restart when its CLI came back meanwhile', async () => {
    const { rt, project } = await setup(async (req) => (req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'rate_limited', answer: 'Persisted route evidence from before restart.', log: 'PRIVATE OLD LOG' } : writer(req)), {
      team: [{ ...LEO, fallbackEngines: [CHAIN[0]!] }],
      cooldownMs: 60_000,
    });
    // Codex is held for an hour; Claude Code is held for a minute after its rate limit.
    rt.monitor.recordQuota([{ provider: 'codex', window: 'five_hour', usedPercent: 100, status: 'rate_limited', resetsAt: new Date(Date.now() + 3_600_000).toISOString(), source: 'test', observedAt: new Date().toISOString() }], null);
    const { item } = await startTask(rt, project.id);
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'waiting_providers' });

    // The runtime starts again two minutes later: Claude Code's hold ended while it was down, and nothing reported a release.
    const backend = new ScriptedBackend({ script: writer });
    const restarted = makeRuntime(dir!, {}, { backend, now: () => Date.now() + 120_000 });
    runtimes.push(restarted);
    restarted.orchestrator.recover();
    await restarted.orchestrator.waitForIdle();

    expect(calls(backend)).toEqual([['claude-code', 'opus']]);
    expect(backend.calls[0]!.prompt).toContain('Persisted route evidence from before restart.');
    expect(backend.calls[0]!.prompt).not.toContain('PRIVATE OLD LOG');
    expect(restarted.orchestrator.latestRun(item.id)!.state).toBe('waiting_approval');
    // The park was told before the restart: that the run continues is told once.
    expect(noticesSince(restarted, 0)).toEqual(['parked', 'resumed']);
  });

  it('leaves a run waiting across a restart while its CLI is held, with no new attempt or notice, and tells once that it continues', async () => {
    let limited = true;
    const { rt, project } = await setup(async (req) => (req.agent.provider === 'claude-code' && limited ? { ok: false, errorClass: 'rate_limited' } : writer(req)), {
      team: [{ ...LEO, fallbackEngines: [] }],
      missing: ONLY_CLAUDE,
      cooldownMs: 1500,
    });
    const { item, run } = await startTask(rt, project.id);
    expect(run().blockedDetail).toMatchObject({ code: 'waiting_providers', providers: [expect.objectContaining({ provider: 'claude-code' })] });
    const back = Date.parse(rt.monitor.hold('claude-code')!.until);
    const runId = run().id;
    const attempts = rt.orchestrator.attempts(runId).length;
    rt.close();
    runtimes.splice(runtimes.indexOf(rt), 1);
    limited = false;

    // The runtime starts again while Claude Code is still held (the hold is kept with the quota it observed).
    const backend = new ScriptedBackend({ script: writer });
    const restarted = makeRuntime(dir!, {}, { backend });
    runtimes.push(restarted);
    const seen = restarted.events.readAfter({ after: 0, limit: 10_000 }).length;
    restarted.orchestrator.recover();
    await restarted.orchestrator.waitForIdle();

    const since = () => restarted.events.readAfter({ after: 0, limit: 10_000 }).slice(seen).map((e) => e.type);
    expect(since()).not.toEqual(expect.arrayContaining(['run.resumed']));
    expect(since()).not.toEqual(expect.arrayContaining(['run.blocked']));
    expect(restarted.orchestrator.attempts(runId)).toHaveLength(attempts);
    expect(noticesSince(restarted, seen)).toEqual([]);
    expect(backend.calls).toHaveLength(0);

    // Claude Code comes back: the run goes on, and the person hears it once.
    await new Promise((r) => setTimeout(r, back - Date.now() + 300));
    await restarted.orchestrator.waitForIdle();
    expect(restarted.orchestrator.latestRun(item.id)!.state).toBe('waiting_approval');
    expect(noticesSince(restarted, seen)).toEqual(['resumed']);
  });

  it('resumes a waiting run after a restart only once the CLIs the old runtime left running are stopped', async () => {
    const { rt, project } = await setup(async (req) => (req.agent.provider === 'claude-code' ? { ok: false, errorClass: 'rate_limited' } : writer(req)), {
      team: [{ ...LEO, fallbackEngines: [] }],
      missing: ONLY_CLAUDE,
      cooldownMs: 60_000,
    });
    const { item } = await startTask(rt, project.id);
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'waiting_providers' });
    // Another item's CLI was running when the runtime stopped, and outlives it: it takes a second to stop.
    const pgid = await new Promise<number>((resolve) => {
      void runProcess(process.execPath, ['-e', "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1000)); setInterval(() => {}, 1000)"], { cwd: dir!, timeoutMs: 30_000, onSpawn: resolve });
    });
    try {
      const other = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Interrupted' }, 'u');
      await rt.worktrees.create(other.id, { actor: 'test' });
      const at = new Date().toISOString();
      rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, budget, execution_count, created_at, updated_at)
        VALUES ('run-orphan', ?, ?, 'small', '["implementation"]', 'active', 0, '{"maxExecutions":5}', 1, ?, ?)`).run(project.id, other.id, at, at);
      rt.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, findings, selection, created_at, updated_at)
        VALUES ('attempt-orphan', 'run-orphan', 'implementation', 1, 'executing', '[]', '{}', ?, ?)`).run(at, at);
      rt.db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, started_at, pgid)
        VALUES ('exec-orphan', ?, 'run-orphan', 'attempt-orphan', ?, 'lead', 'claude-code', 'workspace_write', 'k', 'running', ?, ?)`).run(project.id, rt.agents.list()[0]!.id, at, pgid);
      rt.close();
      runtimes.splice(runtimes.indexOf(rt), 1);

      // The runtime starts again two minutes later: Claude Code's hold is over, so the waiting run goes on.
      const alive: boolean[] = [];
      const backend = new ScriptedBackend({ script: async (req) => (alive.push(groupAlive(pgid)), writer(req)) });
      const restarted = makeRuntime(dir!, {}, { backend, now: () => Date.now() + 120_000 });
      runtimes.push(restarted);
      const { orphansStopped } = restarted.orchestrator.recover();
      expect(await orphansStopped).toEqual(['exec-orphan']);
      await restarted.orchestrator.waitForIdle();

      // Nothing ran while the old CLI was still there.
      expect(alive.length).toBeGreaterThan(0);
      expect(alive).not.toContain(true);
      expect(restarted.orchestrator.latestRun(item.id)!.state).toBe('waiting_approval');
    } finally {
      if (groupAlive(pgid)) process.kill(-pgid, 'SIGKILL');
    }
  });

  it('resumes a sign-in refusal only once the CLI shows another sign-in state than at the block', () => {
    const block = (signIn?: string) => ({ code: 'no_engine' as const, agent: 'Maya', engines: [{ provider: 'codex', state: 'auth', ...(signIn ? { signIn } : {}) }] });
    // The person signed in after the block: it goes on.
    expect(signInChanged(block('logged_out'), () => 'logged_in')).toBe(true);
    // Nothing changed: the same refusal would only repeat the work.
    expect(signInChanged(block('logged_in'), () => 'logged_in', 'codex')).toBe(false);
    // An older block that recorded nothing goes on as before, and so does a CLI that was not installed.
    expect(signInChanged(block(), () => 'logged_in')).toBe(true);
    expect(signInChanged({ code: 'no_engine', agent: 'Maya', engines: [{ provider: 'codex', state: 'not_installed' }] }, () => 'logged_in')).toBe(true);
  });

  it.each(['missing_model', 'stale_catalog', 'auth'] as const)('preserves a pinned reviewer route refusal (%s) instead of inventing a failed review', async reason => {
    const { rt, backend, project, byName } = await setup(request => request.role === 'reviewer' && reason === 'auth'
      ? { ok: false, errorClass: 'auth' } : writer(request), {
      team: [{ ...LEO, fallbackEngines: [] }, {
        name: 'Documentation verifier', role: 'Code reviewer', provider: 'codex',
        preferredModel: 'gpt-99-review', fallbackEngines: [{ provider: 'antigravity', model: 'gemini-4-argon-high', effort: null }],
      }],
      list: async (adapter, cwd) => ({ ...await liveModels!(adapter, cwd),
        ...(reason === 'stale_catalog' && adapter.id === 'codex' ? { source: 'fallback' as const } : {}) }),
    });
    const reviewer = byName('Documentation verifier');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Verify the documentation export',
      acceptance: ['The exported document retains its content'],
      runPolicy: { models: { [reviewer.id]: { provider: 'codex', model: reason === 'missing_model' ? 'gpt-99-review' : 'gpt-6-astra', effort: null } } },
    }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: byName('Leo').id, reviewerAgentIds: [reviewer.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = () => rt.orchestrator.latestRun(item.id)!;

    expect(run().blockedDetail).toMatchObject({ code: 'no_engine', agent: reviewer.name,
      engines: [{ provider: 'codex', state: reason === 'auth' ? 'auth' : 'model_unsupported' }] });
    const attempt = implementation(rt, run().id);
    expect(attempt.artifactId).not.toBeNull();
    expect(rt.orchestrator.reviews(attempt.id)).toEqual([]);
    expect(backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(reason === 'auth' ? 1 : 0);
    expect(backend.calls.some(call => call.agent.provider === 'antigravity')).toBe(false);
    expect(rt.workItems.get(item.id).runPolicy.weight).not.toBe('heavy');
    const before = rt.orchestrator.attempts(run().id).length;
    await rt.orchestrator.recover().orphansStopped;
    expect(rt.orchestrator.resumeWaiting('codex')).toEqual([]);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.attempts(run().id)).toHaveLength(before);
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    expect(rt.orchestrator.reviews(attempt.id)).toEqual([]);
  });

  it('continues a reviewer on its configured fresh independent fallback without a repair round', async () => {
    const { rt, backend, project, byName } = await setup(writer, {
      team: [{ ...LEO, fallbackEngines: [] }, {
        name: 'Compliance verifier', role: 'Code reviewer', provider: 'codex',
        preferredModel: 'gpt-99-review', fallbackEngines: [{ provider: 'antigravity', model: 'gemini-4-argon-high', effort: null }],
      }], list: liveModels,
    });
    const reviewer = byName('Compliance verifier');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Verify the compliance report',
      acceptance: ['The report retains the checked result'] }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: byName('Leo').id, reviewerAgentIds: [reviewer.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('completed');
    expect(run.blockedDetail).toBeNull();
    const attempt = implementation(rt, run.id);
    expect(rt.orchestrator.reviews(attempt.id)).toMatchObject([{ reviewerAgentId: reviewer.id, provider: 'antigravity', verdict: 'approved' }]);
    expect(backend.calls.filter(call => call.role === 'reviewer').map(call => [call.agent.provider, call.model]))
      .toEqual([['antigravity', 'gemini-4-argon-high']]);
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    expect(rt.orchestrator.attempts(run.id).filter(value => value.phase === 'implementation')).toHaveLength(1);
  });

  it('keeps one completed review without calling an unavailable second seat a two-reviewer approval', async () => {
    let active: Runtime;
    let itemId = '';
    const { rt, backend, project, byName } = await setup(async request => {
      if (request.agent.name === 'Second verifier' && request.role === 'reviewer') {
        // Observe the first durable review before returning the second route's refusal.
        for (let i = 0; i < 200; i++) {
          const attempt = implementation(active, active.orchestrator.latestRun(itemId)!.id);
          if (active.orchestrator.reviews(attempt.id).length) return { ok: false, errorClass: 'auth' };
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        throw new Error('The first review was not persisted');
      }
      return writer(request);
    }, { team: [{ ...LEO, fallbackEngines: [] },
      { name: 'First verifier', role: 'Code reviewer', provider: 'codex', preferredModel: 'gpt-6-astra', fallbackEngines: [] },
      { name: 'Second verifier', role: 'Code reviewer', provider: 'antigravity', preferredModel: 'gemini-4-argon-high', fallbackEngines: [] },
    ], list: liveModels });
    active = rt;
    const second = byName('Second verifier');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Verify the inventory report',
      acceptance: ['The report is independently checked by both selected reviewers'],
      runPolicy: { models: { [second.id]: { provider: 'antigravity', model: 'gemini-4-argon-high', effort: null } } },
    }, 'test');
    itemId = item.id;
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: byName('Leo').id,
      reviewerAgentIds: [byName('First verifier').id, second.id] } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toMatchObject({ code: 'no_engine', agent: second.name,
      engines: [{ provider: 'antigravity', state: 'auth' }] });
    const attempt = implementation(rt, run.id);
    expect(attempt.reviewerAgentIds).toHaveLength(2);
    expect(rt.orchestrator.reviews(attempt.id)).toMatchObject([{ reviewerAgentId: byName('First verifier').id, verdict: 'approved' }]);
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    expect(rt.orchestrator.attempts(run.id).filter(value => value.phase === 'implementation')).toHaveLength(1);
    expect(rt.orchestrator.approvals(project.id, 'pending')).toEqual([]);
    expect(rt.workItems.get(item.id).state).toBe('blocked');
  });

  it.each([false, true])('resumes only the pending exact reviewer once when its catalog returns (restart=%s)', async restart => {
    let returned = false;
    const list: ListModels = async (adapter, cwd) => {
      const value = await liveModels!(adapter, cwd);
      return adapter.id === 'codex' && !returned
        ? { ...value, models: [], options: [] } : value;
    };
    const made = await setup(writer, { list, team: [{ ...LEO, fallbackEngines: [] }, {
      name: 'Safety verifier', role: 'Code reviewer', provider: 'codex', preferredModel: 'gpt-6-astra', fallbackEngines: [],
    }] });
    let rt = made.rt;
    const reviewer = made.byName('Safety verifier');
    const item = rt.workItems.create({ projectId: made.project.id, type: 'subtask', title: 'Verify the safety report',
      acceptance: ['Keep the verified report content'],
      runPolicy: { models: { [reviewer.id]: { provider: 'codex', model: 'gpt-6-astra', effort: null } } },
    }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: made.byName('Leo').id, reviewerAgentIds: [reviewer.id] } }, 'test');
    await rt.orchestrator.recover().orphansStopped;
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const before = rt.orchestrator.latestRun(item.id)!;
    const attempt = implementation(rt, before.id);
    expect(before.blockedDetail).toMatchObject({ code: 'no_engine' });
    expect(attempt.artifactId).not.toBeNull();
    expect(made.backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    const policy = rt.workItems.get(item.id).runPolicy;
    const backend = restart ? new ScriptedBackend({ script: writer }) : made.backend;
    if (restart) {
      rt.close();
      runtimes.splice(runtimes.indexOf(rt), 1);
      const providers = new ProviderHealthService({ cwd: dir!, probeFn: fakeProbe, listModelsFn: list });
      rt = makeRuntime(dir!, {}, { backend, providers });
      runtimes.push(rt);
      await rt.orchestrator.recover().orphansStopped;
      await rt.providers.get();
    }
    returned = true;
    await Promise.all([rt.providers.models('codex', true), rt.providers.models('codex', true)]);
    await rt.orchestrator.waitForIdle();
    const after = rt.orchestrator.latestRun(item.id)!;
    expect(after.state).toBe('completed');
    expect(after.id).toBe(before.id);
    expect(implementation(rt, after.id)).toMatchObject({ id: attempt.id, artifactId: attempt.artifactId, reviewerAgentIds: [reviewer.id] });
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(restart ? 0 : 1);
    expect(backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(1);
    expect(rt.orchestrator.reviews(attempt.id)).toMatchObject([{ reviewerAgentId: reviewer.id, verdict: 'approved' }]);
    expect(after.budget).toEqual(before.budget);
    expect(rt.workItems.get(item.id).runPolicy).toEqual(policy);
    await rt.providers.models('codex', true);
    await rt.orchestrator.recover().orphansStopped;
    await rt.orchestrator.waitForIdle();
    expect(backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(1);
  });

  it('refuses an exact pinned model when the CLI could not be listed without guessing entitlement', async () => {
    const { rt, backend, project, byName } = await setup(writer);
    const { run } = await startTask(rt, project.id, { models: { [byName('Leo').id]: { provider: 'codex', model: 'gpt-6.1-sol', effort: null } } });

    expect(calls(backend)).toEqual([]);
    expect(run().blockedDetail).toMatchObject({ code: 'no_engine', engines: [{ provider: 'codex', state: 'model_unsupported' }] });
  });

  it('passes over a model the CLI’s own list does not show', async () => {
    const live: ListModels = async (adapter, cwd) => ({ ...(await fakeListModels!(adapter, cwd)), source: 'live' });
    const { rt, backend, project } = await setup(writer, {
      team: [{ name: 'Cody', role: 'Lead developer', provider: 'codex', preferredModel: 'gpt-6.1-sol', fallbackModels: ['gpt-6-sol'] }],
      list: live,
    });
    await startTask(rt, project.id);

    expect(calls(backend)).toEqual([['codex', 'gpt-6-sol']]);
  });

  it('keeps the brief, business choice and approval gate when a retired engine gives way to configured Codex', async () => {
    const { rt, backend, project } = await setup(writer, {
      team: [{ ...LEO, role: 'Data engineer' }],
      list: async (adapter, cwd) => adapter.id === 'antigravity'
        ? { provider: adapter.id, models: [], options: [], source: 'live' }
        : liveModels!(adapter, cwd),
    });
    rt.monitor.setPaused('claude-code', true, 'person');
    rt.monitor.recordQuota([{
      provider: 'codex', window: 'primary', usedPercent: 85, source: 'test',
      observedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
    }], null);
    expect(rt.monitor.softLimited('codex')).toBe(true);
    const item = rt.workItems.create({
      projectId: project.id, type: 'subtask', title: 'Summarize warehouse stock',
      description: 'Business choice: keep the three existing products and their quantities 20, 20, 5. Produce a local CSV summary.',
      acceptance: ['Keep quantities 20, 20, 5', 'Do not publish or send the CSV'],
    }, 'person');
    await rt.orchestrator.start(item.id, 'person');
    const runId = rt.orchestrator.latestRun(item.id)!.id;
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run).toMatchObject({ id: runId, workItemId: item.id, state: 'waiting_approval', executionCount: 1 });
    expect(rt.workItems.get(item.id)).toMatchObject({ description: item.description, acceptance: item.acceptance, runPolicy: item.runPolicy });
    expect(calls(backend)).toEqual([['codex', 'gpt-6-astra']]);
    expect(backend.calls[0]!.prompt).toContain(item.description);
    expect(backend.calls[0]!.prompt).toContain('Do not publish or send the CSV');
    expect(rt.orchestrator.approvals(project.id, 'pending')).toHaveLength(1);
    expect(rt.monitor.paused('claude-code')).toBe(true);
    expect(implementation(rt, runId).artifactId).toBeTruthy();
  });
});
