/** Adaptive candidates use the existing engine walk; no CLI, database or paid work is started. */
import { adapters, resolveModelSelection, type ModelList, type ProviderId } from '@orqestria/providers';
import { describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { DEFAULT_ENGINE, EngineGate, exactModelMismatch, walkEngines, type WalkDeps } from '../src/engines.ts';
import { MODEL_LEVEL_DEFAULTS } from '../src/workflow/steps.ts';

const agent = { id: 'agent', name: 'Same agent', provider: 'codex', preferredModel: 'gpt-6-astra', preferredEffort: 'high', fallbackModels: ['gpt-6-sol'], fallbackEngines: [] } as unknown as Agent;
const mapped = { 'claude-code': 'haiku', codex: 'gpt-6-luna', antigravity: 'gemini-3.8-flash-low' };
const listing = (provider: ProviderId, models: string[], source: ModelList['source'] = 'live'): ModelList => ({
  provider, models, source, options: adapters[provider].modelOptions(models),
});
function dependencies(lists: Partial<Record<ProviderId, ModelList>> = {}): WalkDeps {
  return {
    gate: new EngineGate({ providers: { cached: () => null }, monitor: { hold: () => null, degraded: () => null } }),
    providers: {
      get: async () => [],
      models: async (provider: string) => ({ ...lists[provider as ProviderId] ?? listing(provider as ProviderId, [...adapters[provider as ProviderId].knownModels], 'fallback'), checkedAt: '2026-10-31T00:00:00.000Z' }),
    },
  };
}

describe('explicit adaptive tiers on the existing engine walk', () => {
  it('accepts a documented alias resolving within its family but detects another family', () => {
    expect(exactModelMismatch('claude-code', 'opus', 'claude-opus-5-5')).toBe(false);
    expect(exactModelMismatch('claude-code', 'opus', 'claude-sonnet-5-5')).toBe(true);
    expect(exactModelMismatch('codex', 'astra', 'gpt-6-astra')).toBe(false);
    expect(exactModelMismatch('codex', 'gpt-5.6-luna', 'gpt-6-luna')).toBe(true);
  });

  it('uses a live mapped model and tier effort, not the same agent\'s strongest default', async () => {
    const calls: unknown[] = [];
    const result = await walkEngines(dependencies({ codex: listing('codex', ['gpt-6-luna', 'gpt-6-astra']) }), agent, [DEFAULT_ENGINE.codex], {
      selection: { level: 'light', models: mapped },
      prepare: async () => async (model, effort) => { calls.push({ model, effort }); return { ok: true }; },
    });
    expect(calls).toEqual([{ model: 'gpt-6-luna', effort: 'low' }]);
    expect(result.selection).toMatchObject({ provider: 'codex', requestedModel: 'gpt-6-luna', model: 'gpt-6-luna', level: 'light', source: 'live' });
  });

  it('does not silently fall back to the agent model when the selected tier is unsupported', async () => {
    let runs = 0;
    const result = await walkEngines(dependencies({ codex: listing('codex', ['gpt-6-astra']) }), agent, [DEFAULT_ENGINE.codex], {
      selection: { level: 'light', models: mapped },
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, errorClass: 'model_unsupported', selectionFailure: 'model_unsupported' });
  });

  it('uses the same tier on the next available provider and bounds unsupported model retries', async () => {
    const calls: unknown[] = [];
    const result = await walkEngines(dependencies({ codex: listing('codex', ['gpt-6-luna']) }), agent, [DEFAULT_ENGINE.codex, DEFAULT_ENGINE['claude-code']], {
      selection: { level: 'light', models: mapped },
      prepare: async (runsAs) => async (model) => { calls.push({ provider: runsAs.provider, model }); return runsAs.provider === 'codex' ? { ok: false, errorClass: 'model_unsupported' } : { ok: true }; },
    });
    expect(calls).toEqual([{ provider: 'codex', model: 'gpt-6-luna' }, { provider: 'claude-code', model: 'haiku' }]);
    expect(result.selection).toMatchObject({ source: 'documented_alias', model: 'haiku' });
  });

  it('refuses static fallback catalogs as entitlement for automatic concrete models', async () => {
    let runs = 0;
    const result = await walkEngines(dependencies(), agent, [DEFAULT_ENGINE.codex], {
      selection: { level: 'light', models: mapped },
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, selectionFailure: 'catalog_unavailable' });
  });

  it('refreshes an unavailable catalog once before giving up an eligible configured model', async () => {
    const deps = dependencies();
    const reads: boolean[] = [];
    deps.providers!.models = async (provider, force = false) => {
      reads.push(force);
      return { ...listing(provider as ProviderId, ['gpt-6-luna'], force ? 'live' : 'fallback'), checkedAt: '2026-12-06T00:00:00Z' };
    };
    const calls: string[] = [];
    const result = await walkEngines(deps, agent, [DEFAULT_ENGINE.codex], {
      selection: { level: 'light', models: mapped },
      prepare: async () => async model => { calls.push(model!); return { ok: true }; },
    });
    expect(reads).toEqual([false, true]);
    expect(calls).toEqual(['gpt-6-luna']);
    expect(result).toMatchObject({ ok: true, selection: { source: 'live', model: 'gpt-6-luna' } });
  });

  it('bounds a repeated catalog failure without starting paid work or reporting success', async () => {
    const deps = dependencies();
    const reads: boolean[] = [];
    deps.providers!.models = async (provider, force = false) => {
      reads.push(force);
      return { ...listing(provider as ProviderId, ['gpt-6-luna'], 'fallback'), checkedAt: '2026-12-06T00:00:00Z' };
    };
    let runs = 0;
    const result = await walkEngines(deps, agent, [DEFAULT_ENGINE.codex], {
      selection: { level: 'light', models: mapped },
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(reads).toEqual([false, true]);
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, selectionFailure: 'catalog_unavailable' });
  });

  it('does not replace a pinned model when a refreshed catalog offers only another model', async () => {
    const deps = dependencies();
    const reads: boolean[] = [];
    deps.providers!.models = async (provider, force = false) => {
      reads.push(force);
      return { ...listing(provider as ProviderId, ['gpt-6-luna'], force ? 'live' : 'fallback'), checkedAt: '2026-12-06T00:00:00Z' };
    };
    let runs = 0;
    const result = await walkEngines(deps, agent, [DEFAULT_ENGINE.codex, DEFAULT_ENGINE['claude-code']], {
      pinned: true,
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(reads).toEqual([false, true]);
    expect(runs).toBe(0);
    expect(result.ok).toBe(false);
  });

  it('shares one failed refresh across multiple engines from the same provider', async () => {
    const deps = dependencies();
    const reads: boolean[] = [];
    deps.providers!.models = async (_provider, force = false) => {
      reads.push(force);
      throw new Error('Temporary catalog transport failure');
    };
    let runs = 0;
    const result = await walkEngines(deps, agent, [DEFAULT_ENGINE.codex, { ...DEFAULT_ENGINE.codex, model: 'gpt-6-sol' }], {
      selection: { level: 'light', models: mapped },
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(reads).toEqual([false, true]);
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, selectionFailure: 'catalog_unavailable' });
  });

  it('still checks image capability after a successful catalog refresh', async () => {
    const deps = dependencies();
    deps.providers!.models = async (provider, force = false) => {
      const list = listing(provider as ProviderId, ['gpt-6-luna'], force ? 'live' : 'fallback');
      Object.assign(list.options![0]!, { inputModalities: ['text'] });
      return { ...list, checkedAt: '2026-12-06T00:00:00Z' };
    };
    let runs = 0;
    const result = await walkEngines(deps, agent, [DEFAULT_ENGINE.codex], {
      selection: { level: 'light', models: mapped, requirements: { images: true } },
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(runs).toBe(0);
    expect(result.ok).toBe(false);
  });

  it('pins an exact choice even when the caller supplied additional engines and a step model', async () => {
    const calls: string[] = [];
    const result = await walkEngines(dependencies({ codex: listing('codex', ['gpt-6-astra', 'gpt-6-luna']) }), agent, [DEFAULT_ENGINE.codex, DEFAULT_ENGINE['claude-code']], {
      pinned: true,
      first: () => 'gpt-6-luna',
      prepare: async () => async (model) => { calls.push(model!); return { ok: false, errorClass: 'model_unsupported' }; },
    });
    expect(calls).toEqual(['gpt-6-astra']);
    expect(result.ok).toBe(false);
  });

  it('does not guess a pinned exact model from a stale fallback catalog', async () => {
    let runs = 0;
    const result = await walkEngines(dependencies(), agent, [{ provider: 'codex', model: 'gpt-99-model', effort: null }], {
      pinned: true,
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, errorClass: 'model_unsupported' });
  });

  it('refuses a stale manual effort instead of silently dropping the user choice', async () => {
    let runs = 0;
    const list = listing('codex', ['gpt-6-luna']);
    list.options![0]!.efforts = ['low'];
    const result = await walkEngines(dependencies({ codex: list }), agent, [{ provider: 'codex', model: 'gpt-6-luna', effort: 'high' }], {
      pinned: true,
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, errorClass: 'model_unsupported' });
  });

  it('refuses a pinned Antigravity variant that conflicts with the selected effort', async () => {
    let runs = 0;
    const result = await walkEngines(dependencies({ antigravity: listing('antigravity', ['gemini-3.8-flash-low', 'gemini-3.8-flash-high']) }), agent,
      [{ provider: 'antigravity', model: 'gemini-3.8-flash-high', effort: 'low' }], {
        pinned: true,
        prepare: async () => async () => { runs++; return { ok: true }; },
      });
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, errorClass: 'model_unsupported' });
  });

  it('requires a connected account for a newly configured concrete manual model', async () => {
    let runs = 0;
    const result = await walkEngines(dependencies({ codex: listing('codex', ['gpt-6-luna']) }), { ...agent, modelSelection: 'manual' }, [{ provider: 'codex', model: 'gpt-6-luna', effort: null }], {
      pinned: true,
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, skipped: [{ provider: 'codex', state: 'check_failed' }] });
  });

  it('reports a provider substitution of an exact manual model instead of accepting it silently', async () => {
    let runs = 0;
    const result = await walkEngines(dependencies({ codex: listing('codex', ['gpt-6-luna', 'gpt-6-astra']) }), agent, [{ provider: 'codex', model: 'gpt-6-luna', effort: null }], {
      pinned: true,
      prepare: async () => async () => { runs++; return { ok: true, model: 'gpt-6-astra', answer: 'Preserve this partial work.' }; },
    });
    expect(runs).toBe(1);
    expect(result).toMatchObject({ ok: false, errorClass: 'model_unsupported', result: { ok: false, model: 'gpt-6-astra', answer: 'Preserve this partial work.' } });
  });

  it('preserves the runtime uncertain-effect fence when a different model was reported', async () => {
    const result = await walkEngines(dependencies({ codex: listing('codex', ['gpt-6-luna']) }), agent, [{ provider: 'codex', model: 'gpt-6-luna', effort: null }], {
      pinned: true,
      prepare: async () => async () => ({ ok: false, model: 'gpt-6-astra', errorClass: 'unknown' }),
    });
    expect(result).toMatchObject({ ok: false, errorClass: 'unknown' });
  });

  it('checks required context and images using advertised metadata instead of the model name', async () => {
    for (const [capabilities, expectedRuns] of [
      [{ contextWindow: 1000, inputModalities: ['text', 'image'] }, 0],
      [{ contextWindow: 10000, inputModalities: ['text'] }, 0],
      [{}, 0],
      [{ contextWindow: 10000, inputModalities: ['text', 'image'] }, 1],
    ] as const) {
      const list = listing('codex', ['gpt-6-luna']);
      Object.assign(list.options![0]!, capabilities);
      let runs = 0;
      await walkEngines(dependencies({ codex: list }), agent, [DEFAULT_ENGINE.codex], {
        selection: { level: 'light', models: mapped, requirements: { contextTokens: 2000, images: true } },
        prepare: async () => async () => { runs++; return { ok: true }; },
      });
      expect(runs).toBe(expectedRuns);
    }
  });

  it('checks estimated context only where a live catalog reports capacity and exposes selection provenance', async () => {
    for (const [capacity, expectedRuns] of [[1000, 0], [10000, 1], [undefined, 1]] as const) {
      const list = listing('codex', ['gpt-6-luna']);
      if (capacity) Object.assign(list.options![0]!, { contextWindow: capacity });
      let runs = 0;
      await walkEngines(dependencies({ codex: list }), agent, [DEFAULT_ENGINE.codex], {
        selection: { level: 'light', models: mapped, requirements: { estimatedContextTokens: 2000 } },
        prepare: async (_runsAs, _previous, selected) => {
          expect(selected).toMatchObject({ source: 'live', model: 'gpt-6-luna' });
          return async () => { runs++; return { ok: true }; };
        },
      });
      expect(runs).toBe(expectedRuns);
    }
  });

  it('refuses image requirements on an incapable pinned model without trying another', async () => {
    const list = listing('codex', ['gpt-6-luna']);
    Object.assign(list.options![0]!, { inputModalities: ['text'] });
    let runs = 0;
    const result = await walkEngines(dependencies({ codex: list }), agent, [{ provider: 'codex', model: 'gpt-6-luna', effort: null }], {
      pinned: true, requirements: { images: true },
      prepare: async () => async () => { runs++; return { ok: true }; },
    });
    expect(runs).toBe(0);
    expect(result).toMatchObject({ ok: false, selectionFailure: 'images_unsupported' });
  });
});

describe('seeded model levels follow new versions', () => {
  it('resolves every seeded level to the newest listed version of its family on all three CLIs', () => {
    const lists = {
      codex: listing('codex', ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-6-sol', 'gpt-6.1-luna', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-astra']),
      antigravity: listing('antigravity', ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high', 'gemini-4-carbon-high', 'gemini-4.1-hydrogen-low', 'gemini-4.1-hydrogen-medium', 'gemini-4.1-hydrogen-high', 'gemini-4.1-carbon-high']),
    };
    const resolved = (provider: 'codex' | 'antigravity', level: 'light' | 'balanced' | 'strong') => {
      const result = resolveModelSelection(provider, level, MODEL_LEVEL_DEFAULTS[provider][level], lists[provider]);
      return result.ok ? result.decision.model : result.reason;
    };
    expect(['light', 'balanced', 'strong'].map(level => resolved('codex', level as 'light'))).toEqual(['gpt-6.1-luna', 'gpt-6.1-sol', 'gpt-6.1-astra']);
    expect(['light', 'balanced', 'strong'].map(level => resolved('antigravity', level as 'light'))).toEqual(['gemini-4.1-hydrogen-low', 'gemini-4.1-hydrogen-high', 'gemini-4.1-carbon-high']);
    expect(Object.values(MODEL_LEVEL_DEFAULTS['claude-code'])).toEqual(['haiku', 'sonnet', 'opus']);
  });

  it('never names to a CLI a level whose family its list stopped showing: a step falls back to the CLI\'s default, a chosen tier to the next CLI', async () => {
    // A listing with names no CLI has had; the seeded Antigravity levels and the default engine name earlier families.
    const renamed = { antigravity: listing('antigravity', ['gemini-5-quartz-high', 'gemini-5-quartz-low', 'gemini-5-basalt-low']), codex: listing('codex', ['gpt-6-luna', 'gpt-6-astra']) };
    const onAgy = { ...agent, provider: 'antigravity', preferredModel: DEFAULT_ENGINE.antigravity.model, fallbackModels: [] } as unknown as Agent;
    const calls: Array<{ provider: string; model: string | null }> = [];
    const prepare = async (runsAs: Agent) => async (model: string | null) => { calls.push({ provider: runsAs.provider, model }); return { ok: true }; };

    // A workflow step's level: the step's model, then the agent's own, are not listed, so no model is named.
    const step = await walkEngines(dependencies(renamed), onAgy, [DEFAULT_ENGINE.antigravity], { first: () => MODEL_LEVEL_DEFAULTS.antigravity.light, prepare });
    expect(step.ok).toBe(true);
    expect(calls).toEqual([{ provider: 'antigravity', model: null }]);

    // A tier a person or a workflow chose must not change silently: Antigravity is passed over with its reason.
    calls.length = 0;
    const tier = await walkEngines(dependencies(renamed), onAgy, [DEFAULT_ENGINE.antigravity, DEFAULT_ENGINE.codex], {
      selection: { level: 'light', models: { 'claude-code': 'haiku', codex: 'luna', antigravity: MODEL_LEVEL_DEFAULTS.antigravity.light } }, prepare,
    });
    expect(tier.ok).toBe(true);
    expect(calls).toEqual([{ provider: 'codex', model: 'gpt-6-luna' }]);
    expect(tier.skipped).toEqual([{ provider: 'antigravity', state: 'model_unsupported' }]);
  });

  it('escalates strong-tier effort to xhigh on boost across Claude Code, Codex and Antigravity, falling back to high when xhigh is unavailable', () => {
    const claudeBoost = resolveModelSelection('claude-code', 'strong', 'opus', listing('claude-code', [], 'fallback'), { boost: true });
    expect(claudeBoost).toMatchObject({ ok: true, decision: { model: 'opus', effort: 'xhigh' } });

    const codexXhigh = resolveModelSelection('codex', 'strong', 'gpt-6-sol', listing('codex', ['gpt-6-sol']), { boost: true });
    expect(codexXhigh).toMatchObject({ ok: true, decision: { model: 'gpt-6-sol', effort: 'xhigh' } });

    const codexCappedList = listing('codex', ['gpt-6-sol']);
    codexCappedList.options![0]!.efforts = ['low', 'medium', 'high'];
    const codexFallback = resolveModelSelection('codex', 'strong', 'gpt-6-sol', codexCappedList, { boost: true });
    expect(codexFallback).toMatchObject({ ok: true, decision: { model: 'gpt-6-sol', effort: 'high' } });

    const agyFallback = resolveModelSelection('antigravity', 'strong', 'gemini-4-argon-high',
      listing('antigravity', ['gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high']), { boost: true });
    expect(agyFallback).toMatchObject({ ok: true, decision: { model: 'gemini-4-argon-high', effort: null } });

    const agyXhigh = resolveModelSelection('antigravity', 'strong', 'gemini-4-argon-high',
      listing('antigravity', ['gemini-4-argon-low', 'gemini-4-argon-high', 'gemini-4-argon-xhigh']), { boost: true });
    expect(agyXhigh).toMatchObject({ ok: true, decision: { model: 'gemini-4-argon-xhigh', effort: null } });
  });
});
