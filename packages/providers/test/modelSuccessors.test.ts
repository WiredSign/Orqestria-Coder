import { describe, expect, it } from 'vitest';
import { resolveEngineModel, resolveModelSelection } from '../src/index.ts';

const option = (id: string) => ({ id, label: id, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' });
const list = { models: ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low'], options: [option('gemini-4-neon')],
  source: 'live' as const, successors: { argon: 'neon' } };

describe('a list that names the successor of a retired family', () => {
  it('runs the successor at the asked level, on any CLI', () => {
    expect(resolveEngineModel('antigravity', 'argon', 'high', list)?.model).toBe('gemini-4-neon-high');
    expect(resolveEngineModel('antigravity', 'argon-low', null, list)?.model).toBe('gemini-4-neon-low');
    expect(resolveModelSelection('antigravity', 'strong', 'argon', list)).toMatchObject({ ok: true, decision: { model: 'gemini-4-neon-high' } });
    const codex = { models: ['gpt-7-vega'], options: [option('gpt-7-vega')], successors: { astra: 'vega' } };
    expect(resolveEngineModel('codex', 'astra', 'high', codex)).toEqual({ model: 'gpt-7-vega', effort: 'high' });
  });

  it('keeps the family while the CLI lists it, and an exact version always', () => {
    expect(resolveEngineModel('antigravity', 'argon', 'high', { ...list, models: [...list.models, 'gemini-4-argon-high'], options: [...list.options, option('gemini-4-argon')] })?.model).toBe('gemini-4-argon-high');
    expect(resolveEngineModel('antigravity', 'gemini-4-argon-high', null, list)).toBeNull();
    expect(resolveEngineModel('antigravity', 'argon', 'high', { ...list, successors: undefined })).toBeNull();
  });
});
