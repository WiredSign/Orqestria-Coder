/** Frugal mode (docs/superpowers/specs/2026-12-12-frugal-mode-design.md): no CLI or paid work is started. */
import { adapters, type ModelList, type ProviderId, type QuotaObservation } from '@orqestria/providers';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { DEFAULT_ENGINE, EngineGate, walkEngines } from '../src/engines.ts';
import { frugalRecord, frugalSelection, frugalTier, modelsAtLevel, selectTaskModel } from '../src/modelSelection.ts';
import { ProviderMonitor } from '../src/providerMonitor.ts';
import type { Runtime } from '../src/runtime.ts';
import { MODEL_LEVEL_DEFAULTS } from '../src/workflow/steps.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

let dir: string | undefined;
const runtimes: Runtime[] = [];
const monitors: ProviderMonitor[] = [];
afterEach(() => {
  for (const monitor of monitors.splice(0)) monitor.stop();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function monitor(): ProviderMonitor {
  dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const made = new ProviderMonitor({ db: rt.db, events: rt.events, settings: rt.settings, now: () => NOW });
  monitors.push(made);
  return made;
}

/** A window `used` % used that resets `left` ms from now. */
const window = (provider: ProviderId, name: string, used: number, left: number, plan?: string): QuotaObservation => ({
  provider, window: name, usedPercent: used, resetsAt: iso(NOW + left), source: 'test', observedAt: iso(NOW - 60_000), ...(plan ? { plan } : {}),
});

describe('which CLI is frugal', () => {
  it('a small plan the CLI reports', () => {
    const m = monitor();
    expect(m.frugal('claude-code', 'pro')).toEqual({ reason: 'small_plan', plan: 'pro' });
    expect(m.frugal('claude-code', 'max')).toBeNull();
    m.recordQuota([window('codex', 'primary (10080 min)', 5, 6 * 24 * HOUR, 'plus')], null);
    expect(m.plan('codex')).toBe('plus');
    expect(m.frugal('codex')).toEqual({ reason: 'small_plan', plan: 'plus' });
  });

  it('a big plan burning a window faster than it refills', () => {
    const m = monitor();
    // Seven-day window, two days gone (29 %), 60 % used: it would run out before the reset.
    m.recordQuota([window('claude-code', 'seven_day', 60, 5 * 24 * HOUR)], null);
    expect(m.frugal('claude-code', 'max')).toEqual({ reason: 'fast_burn', plan: 'max' });
  });

  it('not a big plan on pace, nor early, light or stale readings', () => {
    const m = monitor();
    m.recordQuota([window('claude-code', 'seven_day', 60, 1 * 24 * HOUR)], null); // six days gone
    expect(m.frugal('claude-code', 'max')).toBeNull();
    m.recordQuota([window('codex', 'primary (10080 min)', 20, 5 * 24 * HOUR)], null); // under 25 %
    expect(m.frugal('codex')).toBeNull();
    m.recordQuota([window('antigravity', 'Gemini 5h', 40, 4.8 * HOUR)], null); // 4 % of the window gone
    expect(m.frugal('antigravity')).toBeNull();
  });

  it('reads the window length from each CLI\'s names and ignores ones it does not know', () => {
    const m = monitor();
    m.recordQuota([window('antigravity', 'Gemini weekly', 50, 5 * 24 * HOUR)], null);
    expect(m.frugal('antigravity')).toEqual({ reason: 'fast_burn', plan: null });
    const n = monitor();
    n.recordQuota([window('codex', 'secondary (300 min)', 80, 2 * HOUR)], null);
    expect(n.frugal('codex')).toEqual({ reason: 'fast_burn', plan: null });
    n.recordQuota([window('claude-code', 'mystery', 99, 2 * HOUR)], null);
    expect(n.frugal('claude-code', 'max')).toBeNull();
  });

  it('ignores a window whose reset has passed', () => {
    const m = monitor();
    m.recordQuota([window('claude-code', 'five_hour', 90, -HOUR)], null);
    expect(m.frugal('claude-code', 'max')).toBeNull();
  });
});

describe('which strong choices a frugal CLI lowers', () => {
  const auto = (task: Parameters<typeof selectTaskModel>[1]) => selectTaskModel('auto', task)!;

  it('lowers strong coding and context-heavy work to balanced', () => {
    expect(frugalTier(auto({ phase: 'implementation', weight: 'heavy' }), { phase: 'implementation', weight: 'heavy' })).toBe('balanced');
    expect(frugalTier(auto({ contextChars: 100_000 }), { contextChars: 100_000 })).toBe('balanced');
    expect(frugalTier(auto({ phase: 'design', weight: 'normal' }), { phase: 'design', weight: 'normal' })).toBe('balanced');
  });

  it('keeps big planning, replanning, a verified failure and a person\'s choice', () => {
    expect(frugalTier(auto({ phase: 'design', weight: 'heavy' }), { phase: 'design', weight: 'heavy' })).toBeNull();
    expect(frugalTier(auto({ phase: 'investigation', type: 'epic' }), { phase: 'investigation', type: 'epic' })).toBeNull();
    expect(frugalTier(auto({ replanning: true }), { replanning: true })).toBeNull();
    const failed = { phase: 'implementation', previousTier: 'balanced' as const, verifiedFailure: true };
    expect(frugalTier(auto(failed), failed)).toBeNull();
    expect(frugalTier(selectTaskModel('strong', {})!, {})).toBeNull();
    expect(frugalTier(selectTaskModel('auto', {}, 'strong')!, {})).toBeNull();
  });

  it('offers the balanced models only where the choice may drop, and records the drop', () => {
    const plan = auto({ phase: 'implementation', weight: 'heavy' });
    expect(frugalSelection(plan, { phase: 'implementation', weight: 'heavy' }, MODEL_LEVEL_DEFAULTS)).toEqual({ frugal: { level: 'balanced', models: modelsAtLevel('balanced', MODEL_LEVEL_DEFAULTS) } });
    expect(frugalSelection(auto({ replanning: true }), { replanning: true }, MODEL_LEVEL_DEFAULTS)).toEqual({});
    expect(frugalRecord(plan, { level: 'balanced' })).toEqual({ tier: 'balanced', reason: 'frugal_plan' });
    expect(frugalRecord(plan, { level: 'strong' })).toEqual({});
    expect(frugalRecord(plan, undefined)).toEqual({});
  });

  it('leaves balanced and light alone', () => {
    expect(frugalTier(auto({ phase: 'implementation' }), { phase: 'implementation' })).toBeNull();
    expect(frugalTier(auto({ phase: 'documentation' }), { phase: 'documentation' })).toBeNull();
  });
});

describe('the engine walk on a frugal CLI', () => {
  const agent = { id: 'a', name: 'A', provider: 'claude-code', preferredModel: 'opus', preferredEffort: 'high', fallbackModels: [], fallbackEngines: [], modelSelection: 'auto' } as unknown as Agent;
  const listing = (provider: ProviderId): ModelList => ({ provider, models: [...adapters[provider].knownModels], source: 'live', options: adapters[provider].modelOptions([...adapters[provider].knownModels]) });
  const deps = (frugal: readonly ProviderId[]) => ({
    gate: new EngineGate({
      providers: { cached: (provider: ProviderId) => ({ installed: true, auth: { state: 'logged_in', plan: frugal.includes(provider) ? 'pro' : 'max' } }) as never },
      monitor: { hold: () => null, degraded: () => null, frugal: (provider: string, plan?: string | null) => (plan === 'pro' ? { reason: 'small_plan' as const, plan } : null) },
    }),
    providers: { get: async () => [], models: async (provider: string) => ({ ...listing(provider as ProviderId), checkedAt: iso(NOW) }) },
  });
  const selection = {
    level: 'strong' as const, models: modelsAtLevel('strong', MODEL_LEVEL_DEFAULTS), automatic: true,
    frugal: { level: 'balanced' as const, models: modelsAtLevel('balanced', MODEL_LEVEL_DEFAULTS) },
  };

  it('runs the balanced model and effort on the frugal CLI', async () => {
    const calls: unknown[] = [];
    const result = await walkEngines(deps(['claude-code']), agent, [DEFAULT_ENGINE['claude-code']], {
      selection, prepare: async () => async (model, effort) => { calls.push({ model, effort }); return { ok: true }; },
    });
    expect(calls).toEqual([{ model: 'sonnet', effort: 'medium' }]);
    expect(result.selection).toMatchObject({ level: 'balanced', model: 'sonnet' });
  });

  it('keeps strong on a CLI that is not frugal, the next one in the chain included', async () => {
    const calls: unknown[] = [];
    await walkEngines(deps(['claude-code']), agent, [DEFAULT_ENGINE['claude-code'], DEFAULT_ENGINE.codex], {
      selection, prepare: async (runsAs) => async (model, effort) => { calls.push({ provider: runsAs.provider, model, effort }); return runsAs.provider === 'claude-code' ? { ok: false, errorClass: 'rate_limited' } : { ok: true }; },
    });
    expect(calls).toEqual([{ provider: 'claude-code', model: 'sonnet', effort: 'medium' }, { provider: 'codex', model: expect.stringContaining('astra'), effort: 'high' }]);
  });

  it('keeps strong without a frugal fallback (a person\'s or workflow choice)', async () => {
    const calls: unknown[] = [];
    await walkEngines(deps(['claude-code']), agent, [DEFAULT_ENGINE['claude-code']], {
      selection: { level: 'strong', models: modelsAtLevel('strong', MODEL_LEVEL_DEFAULTS) },
      prepare: async () => async (model) => { calls.push(model); return { ok: true }; },
    });
    expect(calls).toEqual(['opus']);
  });
});
