/**
 * Model listings against real CLI output captured on 2026-10-17. The codex fixture keeps only
 * the catalog fields that matter here (the real output carries ~470 KB of model instructions);
 * the agy fixture is its stdout verbatim. Re-capture with `codex debug models` / `agy models`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { antigravity, claudeCode, codex, listModels } from '../src/index.ts';
import type { ProviderAdapter } from '../src/types.ts';

const fixture = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name), 'utf8');

describe('codex debug models (0.155.0)', () => {
  it('lists the visible catalog entries in the CLI order, without the hidden ones', () => {
    expect(codex.parseModels(fixture('codex-0.155.0-debug-models.json'))).toEqual([
      'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
    ]);
  });

  it('reads nothing from output that is not the catalog', () => {
    expect(codex.parseModels('')).toEqual([]);
    expect(codex.parseModels('Error: not logged in')).toEqual([]);
    expect(codex.parseModels('{"data":[]}')).toEqual([]);
  });
});

describe('agy models (1.4.0)', () => {
  it('lists every model id, in the CLI order', () => {
    const models = antigravity.parseModels(fixture('antigravity-1.4.0-models.txt'));
    expect(models).toHaveLength(13);
    expect(models.slice(0, 3)).toEqual(['gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low']);
    expect(models).toContain('claude-sonnet-5-5-medium');
    expect(models.at(-1)).toBe('gpt-oss-120b-medium');
  });

  it('ignores lines that are not model rows', () => {
    expect(antigravity.parseModels('Fetching available models...\nPlease sign in first.\n')).toEqual([]);
  });
});

describe('listModels', () => {
  const cwd = process.cwd();
  /** Runs node in place of the CLI, so each case controls the "CLI" output and exit. */
  const fake = (script: string): ProviderAdapter => ({ ...codex, binary: 'node', modelArgs: () => ['-e', script] });

  it('returns the live list when the CLI lists models', async () => {
    const catalog = fixture('codex-0.155.0-debug-models.json');
    const list = await listModels(fake(`process.stdout.write(${JSON.stringify(catalog)})`), cwd);
    expect(list).toMatchObject({ provider: 'codex', source: 'live', models: ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'] });
    expect(list.reason).toBeUndefined();
    expect(list.families).toEqual(['astra', 'sol', 'luna', 'terra']);
  });

  it('falls back to the known models when the CLI fails, and says why', async () => {
    const list = await listModels(fake('console.error("Not logged in. Run codex login."); process.exit(1)'), cwd);
    expect(list).toMatchObject({ source: 'fallback', models: codex.knownModels });
    expect(list.reason).toMatch(/exited with 1: Not logged in/);
  });

  it('falls back when the CLI times out', async () => {
    const list = await listModels(fake('setInterval(() => {}, 1000)'), cwd, { timeoutMs: 300 });
    expect(list.source).toBe('fallback');
    expect(list.reason).toMatch(/timed out/);
  });

  it('falls back when the CLI lists nothing it can read', async () => {
    const list = await listModels(fake('console.log("maintenance")'), cwd);
    expect(list).toMatchObject({ source: 'fallback', reason: expect.stringMatching(/listed no models/) });
  });

  it('falls back when the CLI is not installed', async () => {
    const list = await listModels({ ...codex, binary: 'orqestria-no-such-cli' }, cwd);
    expect(list).toMatchObject({ provider: 'codex', source: 'fallback', models: codex.knownModels, reason: 'orqestria-no-such-cli not found on PATH' });
    // Without the catalog, every known model offers the usual levels, low (the task default) first picked.
    expect(list.options?.[0]).toEqual({ id: 'gpt-5.6-luna', label: 'gpt-5.6-luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'low' });
  });

  it('offers the Claude Code versions this account accepts, each with --effort: the CLI has no listing', async () => {
    const list = await listModels(claudeCode, cwd);
    expect(list).toMatchObject({ provider: 'claude-code', source: 'fallback', models: ['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'], reason: 'Claude Code has no model listing command' });
    expect(list.families).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect(list.options?.map((o) => o.label)).toEqual(['Fable 5.1', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
    expect(list.options?.[1]).toEqual({ id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null });
  });
});

describe('model versions and effort levels', () => {
  it('preserves only explicit valid context and input capabilities from the live catalog', () => {
    const catalog = JSON.stringify({ models: [
      { slug: 'capable', context_window: 272000, input_modalities: ['text', 'image'] },
      { slug: 'invalid', context_window: -1, input_modalities: 'image' },
      { slug: 'unknown' },
    ] });
    const options = codex.modelOptions(['capable', 'invalid', 'unknown'], catalog);
    expect(options[0]).toMatchObject({ contextWindow: 272000, inputModalities: ['text', 'image'] });
    expect(options[1]).not.toHaveProperty('contextWindow');
    expect(options[1]).not.toHaveProperty('inputModalities');
    expect(options[2]).not.toHaveProperty('contextWindow');
    expect(codex.modelOptions(['capable'])[0]).not.toHaveProperty('inputModalities');
  });

  it('reads each Codex model\'s own levels and keeps low as the default', () => {
    const catalog = JSON.stringify({ models: [
      { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'ultra' }, { effort: 'low' }, { effort: 'max' }, { effort: 'medium' }] },
      { slug: 'gpt-mini', display_name: 'GPT Mini', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] },
    ] });
    expect(codex.modelOptions(['gpt-6-astra', 'gpt-mini'], catalog)).toEqual([
      { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium', 'max', 'ultra'], defaultEffort: 'low' },
      { id: 'gpt-mini', label: 'GPT Mini', efforts: ['medium', 'high'], defaultEffort: 'medium' },
    ]);
  });

  it('folds Antigravity\'s per-effort models into one version and picks the variant', () => {
    const options = antigravity.modelOptions(['claude-opus-5-5-high', 'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'gemini-3.8-flash-low', 'gpt-oss-120b-medium', 'plain-model']);
    expect(options).toEqual([
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', efforts: ['low'], defaultEffort: 'low' },
      { id: 'gpt-oss-120b', label: 'GPT OSS 120B', efforts: ['medium'], defaultEffort: 'medium' },
      { id: 'plain-model', label: 'Plain Model', efforts: [], defaultEffort: null },
    ]);
    expect(antigravity.resolveModel(options[0]!, 'low')).toEqual({ model: 'claude-opus-5-5-low', effort: null });
    expect(antigravity.resolveModel(options[0]!, null)).toEqual({ model: 'claude-opus-5-5-medium', effort: null });
    expect(antigravity.resolveModel(options[3]!, null)).toEqual({ model: 'plain-model', effort: null });
  });

  it('passes the effort to each CLI in its own form', () => {
    const base = { cwd: '/repo', mode: 'read_only' as const, model: 'm', effort: 'high' };
    const claudeArgs = claudeCode.taskArgs('hi', base);
    expect(claudeArgs[claudeArgs.indexOf('--effort') + 1]).toBe('high');
    expect(codex.taskArgs('hi', base)).toContain('model_reasoning_effort="high"');
    expect(codex.taskArgs('hi', { ...base, effort: 'x"; rm' })).toContain('model_reasoning_effort="low"');
    expect(codex.taskArgs('hi', { cwd: '/repo', mode: 'read_only' })).toContain('model_reasoning_effort="low"');
    expect(claudeCode.taskArgs('hi', { cwd: '/repo', mode: 'read_only' })).not.toContain('--effort');
  });
});

// Synthetic unknown names deliberately exercise metadata parsing independently of family heuristics.
describe('fresh catalog descriptions', () => {
  it('keeps bounded observed descriptions without inventing missing metadata', () => {
    const stdout = JSON.stringify({ models: [
      { slug: 'unseen-next', description: '  Fast at repository navigation.  ', supported_reasoning_levels: [{ effort: 'medium' }] },
      { slug: 'unseen-long', description: 'x'.repeat(3000) },
      { slug: 'unknown', description: 42 },
    ] });
    const options = codex.modelOptions(codex.parseModels(stdout), stdout);
    expect(options[0]).toMatchObject({ description: 'Fast at repository navigation.', efforts: ['medium'] });
    expect(options[1]?.description).toHaveLength(2000);
    expect(options[2]).not.toHaveProperty('description');
    expect(options[2]).toMatchObject({ effortsSource: 'fallback' });
  });
});
