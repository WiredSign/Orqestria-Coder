import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderId, QuotaObservation } from '@orqestria/providers';
import { QuotaPoller } from '../src/quotaPoller.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const pollers: QuotaPoller[] = [];
afterEach(() => {
  for (const p of pollers.splice(0)) p.stop();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function setup(models?: (provider: ProviderId) => Promise<readonly string[]>) {
  dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const calls: Array<[ProviderId, string[]]> = [];
  const answers: Partial<Record<ProviderId, QuotaObservation[]>> = {};
  const poller = new QuotaPoller({
    monitor: rt.monitor,
    agents: rt.agents,
    cwd: dir,
    afterRunMs: 0,
    ...(models ? { models } : {}),
    probe: async (provider, models) => {
      calls.push([provider, models]);
      return answers[provider] ?? [];
    },
  });
  pollers.push(poller);
  return { rt, poller, calls, answers };
}

const obs = (provider: ProviderId, window: string, usedPercent: number, observedAt: string): QuotaObservation => ({
  provider, window, usedPercent, resetsAt: '2099-01-01T00:00:00.000Z', source: 'test', observedAt,
});

describe('QuotaPoller', () => {
  it('asks only Codex and Antigravity, only with an active agent, with the models the agents use', async () => {
    const { rt, poller, calls } = setup();
    rt.agents.create({ name: 'Leo', role: 'dev', provider: 'claude-code', preferredModel: 'sonnet' }, 't');
    rt.agents.create({ name: 'Nova', role: 'qa', provider: 'antigravity', preferredModel: null, fallbackModels: ['gemini-4-argon-low'] }, 't');
    rt.agents.create({ name: 'Iris', role: 'qa', provider: 'antigravity', preferredModel: 'claude-sonnet-4-6', active: false }, 't');
    await poller.poll();
    expect(calls).toEqual([['antigravity', ['gemini-3.8-flash-low', 'gemini-4-argon-low']]]);
  });

  it('asks a CLI about the models of the engines the agents fall back to on it, a family as its newest version', async () => {
    const { rt, poller, calls } = setup();
    rt.agents.create({
      name: 'Leo', role: 'dev', provider: 'claude-code', preferredModel: 'opus',
      fallbackEngines: [{ provider: 'codex', model: 'astra', effort: 'high' }, { provider: 'antigravity', model: 'argon', effort: 'high' }],
    }, 't');
    rt.agents.create({ name: 'Nova', role: 'qa', provider: 'antigravity', preferredModel: 'gemini-3.8-flash-low' }, 't');
    await poller.poll();
    expect(calls).toEqual([['codex', ['gpt-6-astra']], ['antigravity', ['gemini-4-argon', 'gemini-3.8-flash-low']]]);
  });

  it('takes a family, and the model of an engine that names none, from the list the CLI gives now', async () => {
    // Names no CLI has had: neither the adapter's dated list nor any pinned id knows them.
    const { rt, poller, calls } = setup(async (provider) => (provider === 'antigravity' ? ['gemini-5-quartz-high', 'gemini-5-quartz-low', 'gemini-4.5-basalt-low', 'gemini-5-basalt-low'] : []));
    rt.agents.create({ name: 'Nova', role: 'qa', provider: 'antigravity', preferredModel: null }, 't');
    rt.agents.create({ name: 'Iris', role: 'qa', provider: 'antigravity', preferredModel: 'basalt' }, 't');
    await poller.poll();
    expect(calls).toEqual([['antigravity', ['gemini-5-basalt', 'gemini-5-quartz-high']]]);
    calls.length = 0;
    await poller.refresh('antigravity');
    expect(calls).toEqual([['antigravity', ['gemini-5-basalt', 'gemini-5-quartz-high']]]);
  });

  it('stores what the probe reports so the scheduler and the dashboard see it', async () => {
    const { rt, poller, answers } = setup();
    rt.agents.create({ name: 'Maya', role: 'review', provider: 'codex', preferredModel: 'gpt-5.6-luna' }, 't');
    answers.codex = [obs('codex', 'primary (10080 min)', 97, '2026-10-17T05:11:01.900Z')];
    await poller.poll();
    expect(rt.monitor.latestQuota('codex')).toEqual([expect.objectContaining({ window: 'primary (10080 min)', usedPercent: 97 })]);
    expect(rt.monitor.hold('codex')).toMatchObject({ reason: expect.stringContaining('97%') });
  });

  it('asks a CLI again right after one of its runs', async () => {
    const { rt, poller, calls } = setup();
    rt.agents.create({ name: 'Maya', role: 'review', provider: 'codex' }, 't');
    poller.start();
    calls.length = 0;
    rt.monitor.recordOutcome('codex', { ok: true }, 't');
    rt.monitor.recordOutcome('claude-code', { ok: true }, 't');
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.map(([p]) => p)).toEqual(['codex']);
  });

  it('pings Claude Code once after a reported window expires, and refreshes any CLI on demand', async () => {
    const { rt, poller, calls, answers } = setup();
    rt.agents.create({ name: 'Leo', role: 'dev', provider: 'claude-code', preferredModel: 'sonnet' }, 't');
    rt.monitor.recordQuota([{
      provider: 'claude-code',
      window: 'five_hour',
      usedPercent: 55,
      resetsAt: '2026-10-18T10:00:00.000Z',
      source: 'claude stream-json rate_limit_event',
      observedAt: '2026-10-18T06:00:00.000Z',
    }], null);

    await poller.poll();
    expect(calls).toEqual([['claude-code', ['sonnet']]]);

    // Even if the probe returned nothing, the same expired reset is not pinged again on the next tick.
    calls.length = 0;
    await poller.poll();
    expect(calls).toEqual([]);

    // On-demand refresh probes right away and returns the fresh window.
    answers['claude-code'] = [obs('claude-code', 'five_hour', 2, '2026-10-21T00:00:00.000Z')];
    const rows = await poller.refresh('claude-code');
    expect(calls).toEqual([['claude-code', ['sonnet']]]);
    expect(rows).toEqual([expect.objectContaining({ window: 'five_hour', usedPercent: 2 })]);
  });
});

describe('ProviderMonitor.recordProbe', () => {
  const count = (rt: Runtime) => (rt.db.prepare('SELECT count(*) AS n FROM provider_quota_observations').get() as { n: number }).n;

  it('refreshes the time of an unchanged value instead of adding a row, and ignores older reports', () => {
    const { rt } = setup();
    rt.monitor.recordProbe([obs('antigravity', 'Gemini 5h', 1.8, '2026-10-17T05:25:00.000Z')]);
    rt.monitor.recordProbe([obs('antigravity', 'Gemini 5h', 1.8, '2026-10-17T05:30:00.000Z')]);
    expect(count(rt)).toBe(1);
    expect(rt.monitor.latestQuota('antigravity')[0]).toMatchObject({ observedAt: '2026-10-17T05:30:00.000Z' });

    rt.monitor.recordProbe([obs('antigravity', 'Gemini 5h', 1.5, '2026-10-17T05:20:00.000Z')]);
    expect(count(rt)).toBe(1);

    rt.monitor.recordProbe([obs('antigravity', 'Gemini 5h', 4.2, '2026-10-17T05:35:00.000Z')]);
    expect(count(rt)).toBe(2);
    expect(rt.monitor.latestQuota('antigravity')[0]).toMatchObject({ usedPercent: 4.2 });
  });
});
