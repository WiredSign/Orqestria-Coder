import { codex, type ModelList } from '@orqestria/providers';
import { describe, expect, it, afterEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { scratchDir, fakeProbe } from './helpers.ts';
import { ModelCandidateService } from '../src/modelCandidates.ts';
import type { Agent } from '../src/agents.ts';
import { EngineGate, lightLevelModel, walkEngines } from '../src/engines.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';

const auto = { id: 'dev', provider: 'codex', preferredModel: 'old', preferredEffort: 'low', fallbackModels: [], modelSelection: 'auto' } as unknown as Agent;
const models = { 'claude-code': 'sonnet', codex: 'old', antigravity: 'old' };
const catalog = (ids: string[]): ModelList => {
  const stdout = JSON.stringify({ models: ids.map(slug => ({ slug, description: 'Observed catalog description', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] })) });
  return { provider: 'codex', source: 'live', models: codex.parseModels(stdout), options: codex.modelOptions(ids, stdout) };
};
const gate = new EngineGate({ providers: { cached: () => null }, monitor: { hold: () => null, degraded: () => null } });

describe('automatic catalog candidate routing', () => {
  it.each([true, false])('uses the configured engine when an obsolete tier mapping is automatic=%s', async automatic => {
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => catalog(['available-engine']) });
    let ran: string | null = null;
    const result = await walkEngines({ gate, providers }, auto, [{ provider: 'codex', model: 'available-engine', effort: 'high' }], {
      selection: { level: 'balanced', models, automatic },
      prepare: async () => async model => { ran = model; return { ok: true }; },
    });
    expect(ran).toBe(automatic ? 'available-engine' : null);
    expect(result.ok).toBe(automatic);
  });
  // The Codex branch picked the first current catalog entry here; main (4ac61dba, ac7a959b) runs the CLI's own default
  // instead of inferring a model from the catalog's order.
  it.each(['codex', 'antigravity'] as const)('runs an obsolete automatic tier and engine on %s on the CLI default', async provider => {
    const list: ModelList = provider === 'codex' ? catalog(['current-choice', 'later-choice']) : {
      provider, source: 'live', models: ['current-choice-high', 'current-choice-medium', 'later-choice-medium'],
      options: [{ id: 'current-choice', label: 'Current', efforts: ['medium', 'high'], defaultEffort: 'medium' },
        { id: 'later-choice', label: 'Later', efforts: ['medium'], defaultEffort: 'medium' }],
    };
    const providers = new ProviderHealthService({ cwd: process.cwd(), probeFn: fakeProbe, listModelsFn: async () => list });
    const result = await walkEngines({ gate, providers }, auto, [{ provider, model: 'retired-engine', effort: 'high' }], {
      selection: { level: 'balanced', models, automatic: true },
      prepare: async () => async (model, effort) => ({ ok: true, model, answer: effort ?? '' }),
    });
    expect(result).toMatchObject({ ok: true, result: { model: null } });
    expect(result.selection).toBeUndefined();
  });

  it.each(['manual', 'workflow', 'recommendation', 'unverified', 'capabilities'] as const)('never substitutes the catalog for %s constraints', async constraint => {
    const list = catalog(['current-choice']);
    if (constraint === 'unverified') list.source = 'fallback';
    const providers = new ProviderHealthService({ cwd: process.cwd(), probeFn: fakeProbe, listModelsFn: async () => list });
    const prepare = vi.fn(async () => async () => ({ ok: true }));
    const result = await walkEngines({ gate, providers }, constraint === 'manual' ? { ...auto, modelSelection: 'manual' } : auto,
      [{ provider: 'codex', model: 'retired-engine', effort: 'high' }], {
        pinned: constraint === 'manual', selection: { level: 'balanced', models, automatic: constraint !== 'workflow' },
        ...(constraint === 'recommendation' ? { selectCandidate: async () => ({ model: 'explicit-but-missing' }) } : {}),
        ...(constraint === 'capabilities' ? { requirements: { images: true } } : {}), prepare,
      });
    expect(result.ok).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('can route an unpinned auto agent beyond its old configured example', async () => {
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => catalog(['old', 'unseen-new']) });
    let ran: string | null = null;
    const result = await walkEngines({ gate, providers }, auto, [{ provider: 'codex', model: 'old', effort: 'low' }], {
      selection: { level: 'balanced', models, automatic: true },
      selectCandidate: async () => ({ model: 'unseen-new', effort: 'high' }),
      prepare: async () => async (model, effort) => { ran = model; return { ok: true, model, answer: effort ?? '' }; },
    });
    expect(ran).toBe('unseen-new');
    expect(result).toMatchObject({ ok: true, result: { answer: 'high' }, selection: { requestedModel: 'unseen-new', model: 'unseen-new', source: 'live' } });
  });

  it.each(['null', 'omitted'] as const)('uses a supported Codex CLI effort when the recommendation effort is %s', async missing => {
    const stdout = JSON.stringify({ models: [{ slug: 'future-model', default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'high' }] }] });
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => ({
      provider: 'codex', source: 'live', models: codex.parseModels(stdout), options: codex.modelOptions(codex.parseModels(stdout), stdout),
    }) });
    let args: string[] = [];
    const result = await walkEngines({ gate, providers }, auto, [{ provider: 'codex', model: 'old', effort: 'low' }], {
      selection: { level: 'balanced', models, automatic: true },
      selectCandidate: async () => missing === 'null' ? { model: 'future-model', effort: null } : { model: 'future-model' },
      prepare: async () => async (model, effort) => {
        args = codex.taskArgs('Implement the task', { cwd: '/repo', mode: 'read_only', model: model ?? undefined, effort: effort ?? undefined });
        return { ok: true };
      },
    });
    expect(args).toContain('model_reasoning_effort="high"');
    expect(args).not.toContain('model_reasoning_effort="low"');
    expect(result).toMatchObject({ ok: true, selection: { model: 'future-model', effort: 'high' } });
  });

  it.each([['missing', 'null'], ['missing', 'omitted'], ['empty', 'null'], ['empty', 'omitted']] as const)('refuses automatic Codex dispatch with %s effort metadata and %s recommendation effort', async (metadata, missing) => {
    const stdout = JSON.stringify({ models: [{ slug: 'future-model', ...(metadata === 'empty' ? { supported_reasoning_levels: [] } : {}) }] });
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => ({
      provider: 'codex', source: 'live', models: codex.parseModels(stdout), options: codex.modelOptions(codex.parseModels(stdout), stdout),
    }) });
    let args: string[] = [];
    const result = await walkEngines({ gate, providers }, auto, [{ provider: 'codex', model: 'old', effort: 'low' }], {
      selection: { level: 'balanced', models, automatic: true },
      selectCandidate: async () => missing === 'null' ? { model: 'future-model', effort: null } : { model: 'future-model' },
      prepare: async () => async (model, effort) => {
        args = codex.taskArgs('Implement the task', { cwd: '/repo', mode: 'read_only', model: model ?? undefined, effort: effort ?? undefined });
        return { ok: true };
      },
    });
    expect(args).toEqual([]);
    expect(result).toMatchObject({ ok: false, selectionFailure: 'model_unsupported' });
  });

  it('preserves manual agent tiers and fixed workflow choices even with an automatic callback', async () => {
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => catalog(['old', 'unseen-new']) });
    for (const [agent, automatic] of [[{ ...auto, modelSelection: 'light' }, true], [auto, false]] as const) {
      let ran: string | null = null;
      const result = await walkEngines({ gate, providers }, agent, [{ provider: 'codex', model: 'old', effort: 'low' }], {
        selection: { level: 'light', models, automatic },
        selectCandidate: async () => ({ model: 'unseen-new' }),
        prepare: async () => async model => { ran = model; return { ok: true }; },
      });
      expect(ran).toBe('old');
      expect(result.ok).toBe(true);
    }
  });

  it('retains a human pin and does not promote a newer-looking name without a recommendation', async () => {
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => catalog(['old', 'gpt-999-new']) });
    for (const pinned of [true, false]) {
      let ran: string | null = null;
      const result = await walkEngines({ gate, providers }, auto, [{ provider: 'codex', model: 'old', effort: 'low' }], {
        pinned, selection: { level: 'balanced', models, automatic: true },
        selectCandidate: async () => pinned ? { model: 'gpt-999-new' } : null,
        prepare: async () => async model => { ran = model; return { ok: true }; },
      });
      expect(ran).toBe('old');
      expect(result.ok).toBe(true);
    }
  });

  it('rejects an effort that contradicts an Antigravity exact variant', async () => {
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => ({
      provider: 'antigravity', source: 'live', models: ['future-low', 'future-high'],
      options: [{ id: 'future', label: 'Future', efforts: ['low', 'high'], defaultEffort: 'low' }],
    }) });
    let ran = false;
    const result = await walkEngines({ gate, providers }, auto, [{ provider: 'antigravity', model: 'future-low', effort: null }], {
      selection: { level: 'balanced', models, automatic: true },
      selectCandidate: async () => ({ model: 'future-high', effort: 'low' }),
      prepare: async () => async () => { ran = true; return { ok: true }; },
    });
    expect(ran).toBe(false);
    expect(result.selectionFailure).toBe('model_unsupported');
  });

  it('validates automatic recommendations against the execution catalog and capability requirements', async () => {
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => catalog(['old', 'unseen-new']) });
    for (const [choice, requirements, reason] of [
      [{ model: 'not-listed' }, {}, 'model_unsupported'],
      [{ model: 'unseen-new', effort: 'ultra' }, {}, 'model_unsupported'],
      [{ model: 'unseen-new' }, { images: true }, 'images_unknown'],
    ] as const) {
      let ran = false;
      const result = await walkEngines({ gate, providers }, auto, [{ provider: 'codex', model: 'old', effort: 'low' }], {
        selection: { level: 'balanced', models, automatic: true }, requirements,
        selectCandidate: async () => choice,
        prepare: async () => async () => { ran = true; return { ok: true }; },
      });
      expect(ran).toBe(false);
      expect(result.selectionFailure).toBe(reason);
    }
  });
});

describe('a review with picture sheets', () => {
  // The reviewers of a change with images get contact sheets; Claude Code and Antigravity open them from files.
  it('runs on a CLI whose listing does not say whether its models take pictures, instead of refusing it', async () => {
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async (adapter): Promise<ModelList> => adapter.id === 'antigravity'
      ? { provider: 'antigravity', source: 'live', models: ['gemini-4-carbon-medium'], options: [{ id: 'gemini-4-carbon', label: 'Carbon', efforts: ['medium'], defaultEffort: 'medium' }] }
      : { provider: adapter.id, source: 'fallback', models: [], options: [] } });
    const reviewer = { ...auto, provider: 'claude-code', preferredModel: 'sonnet', preferredEffort: null } as unknown as Agent;
    for (const engine of [{ provider: 'claude-code', model: 'sonnet', effort: null }, { provider: 'antigravity', model: 'gemini-4-carbon-medium', effort: null }] as const) {
      let ran: string | null | undefined;
      const result = await walkEngines({ gate, providers }, { ...reviewer, provider: engine.provider, preferredModel: engine.model }, [engine], {
        requirements: { images: true },
        prepare: async () => async model => { ran = model; return { ok: true }; },
      });
      expect(ran, engine.provider).toBe(engine.model);
      expect(result.ok, engine.provider).toBe(true);
    }
  });
});

const databases: DatabaseSync[] = [];
afterEach(() => { vi.useRealTimers(); for (const db of databases.splice(0)) db.close(); });
describe('catalog model candidates', () => {
  it('refreshes unseen IDs, keeps CLI order rather than version ranking, and has no eight-entry cap', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-03T09:00:00Z') });
    let ids = ['old'];
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => catalog(ids) });
    const service = new ModelCandidateService({ providers });
    expect((await service.modelCandidates('codex')).map(c => c.model)).toEqual(['old']);
    ids = ['old', ...Array.from({ length: 9 }, (_, n) => `unknown-${n}`), 'gpt-999-new'];
    vi.advanceTimersByTime(10 * 60_000 + 1);
    const candidates = await service.modelCandidates('codex');
    expect(candidates.map(c => c.model)).toEqual(ids);
    expect(candidates[10]).toMatchObject({ model: 'gpt-999-new', description: 'Observed catalog description',
      catalog: { source: 'live', observedAt: '2026-11-03T09:10:00.001Z' },
      localEvidence: { sampleCount: 0, reportedCostUsd: null, durationMs: null, verifiedQuality: null } });
  });

  it('rejects unknown and unsupported required capabilities without reading capabilities from names', async () => {
    const stdout = JSON.stringify({ models: [
      { slug: 'text', context_window: 2000, input_modalities: ['text'] },
      { slug: 'image', context_window: 4000, input_modalities: ['text', 'image'] },
      { slug: 'vision-999' },
    ] });
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => ({ provider: 'codex', source: 'live', models: codex.parseModels(stdout), options: codex.modelOptions(codex.parseModels(stdout), stdout) }) });
    const service = new ModelCandidateService({ providers });
    expect((await service.modelCandidates('codex', { images: true, contextTokens: 3000 })).map(c => c.model)).toEqual(['image']);
    expect((await service.modelCandidates('codex')).map(c => c.model)).toEqual(['text', 'image', 'vision-999']);
  });

  it('exposes documented Claude aliases without claiming a live account catalog or capabilities', async () => {
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => ({ provider: 'claude-code', source: 'fallback', models: ['claude-opus-5-5'] }) });
    const service = new ModelCandidateService({ providers });
    const candidates = await service.modelCandidates('claude-code');
    expect(candidates.map(c => c.model)).toContain('opus');
    expect(candidates.every(c => c.catalog.source === 'documented_alias' && c.catalog.observedAt === null)).toBe(true);
    // Claude Code's agent opens pictures from their files: an unknown capability does not hide its models.
    expect((await service.modelCandidates('claude-code', { images: true })).map(c => c.model)).toEqual(candidates.map(c => c.model));
    expect(await service.modelCandidates('codex')).toEqual([]);
  });

  it('reports only matching project/model/workload execution evidence and never promotes runtime success to quality', async () => {
    const db = new DatabaseSync(join(scratchDir(), 'model-evidence.sqlite'));
    databases.push(db);
    db.exec(`CREATE TABLE executions (id TEXT, project_id TEXT, provider TEXT, model TEXT, attempt_id TEXT, state TEXT, usage TEXT, started_at TEXT, finished_at TEXT);
      CREATE TABLE phase_attempts (id TEXT, phase TEXT);
      INSERT INTO phase_attempts VALUES ('coding','implementation'), ('docs','documentation');`);
    const insert = db.prepare('INSERT INTO executions VALUES (?,?,?,?,?,?,?,?,?)');
    insert.run('one', 'project', 'codex', 'old', 'coding', 'succeeded', '{"costUsd":0.12}', '2026-11-03T00:00:00Z', '2026-11-03T00:00:02Z');
    insert.run('two', 'project', 'codex', 'old', 'coding', 'failed', '{}', '2026-11-03T00:00:00Z', '2026-11-03T00:00:04Z');
    insert.run('other-work', 'project', 'codex', 'old', 'docs', 'succeeded', '{"costUsd":99}', '2026-11-03T00:00:00Z', '2026-11-03T00:00:09Z');
    insert.run('other-project', 'elsewhere', 'codex', 'old', 'coding', 'succeeded', '{"costUsd":99}', '2026-11-03T00:00:00Z', '2026-11-03T00:00:09Z');
    const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => catalog(['old', 'gpt-999-new']) });
    const candidates = await new ModelCandidateService({ providers, db, projectId: 'project' }).modelCandidates('codex', {}, 'implementation');
    expect(candidates[0]?.localEvidence).toMatchObject({ source: 'local_executions', taskClass: 'implementation', sampleCount: 2, runtimeSucceeded: 1, runtimeFailed: 1,
      reportedCostUsd: { min: 0.12, max: 0.12 }, costSampleCount: 1, durationMs: { min: 2000, max: 4000 }, verifiedQuality: null,
      observedFrom: '2026-11-03T00:00:02Z', observedTo: '2026-11-03T00:00:04Z' });
    expect(candidates[1]?.localEvidence).toMatchObject({ sampleCount: 0, reportedCostUsd: null, verifiedQuality: null });
  });
});


// The Codex branch picked a small job's model from the live catalog itself; main's ac7a959b names the Light level as the
// CLI lists it now, and none (the CLI's default) when the list does not show it.
it('resolves lightweight background work to the Light level the live catalog lists, or none', async () => {
  const providers = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => catalog(['available-summary-model', 'other-model']) });
  expect(await lightLevelModel({ providers, levels: () => ({ codex: { light: 'available-summary-model' } }) as never }, 'codex')).toBe('available-summary-model');
  expect(await lightLevelModel({ providers, levels: () => ({ codex: { light: 'retired-model' } }) as never }, 'codex')).toBeNull();
});
