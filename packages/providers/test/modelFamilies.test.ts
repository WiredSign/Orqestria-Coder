/**
 * "Latest" model families against the real listings captured on 2026-10-17 (codex 0.155.0, agy 1.4.0):
 * an agent that names a family (`astra`, `argon`) runs the newest version the installed CLI lists.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { adapters, antigravity, claudeCode, codex, compareVersions, familiesOf, lightModel, modelRequirementsFailure, resolveEngineModel, resolveFamily, type ModelOption } from '../src/index.ts';

const fixture = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name), 'utf8');

const codexStdout = fixture('codex-0.155.0-debug-models.json');
const codexIds = codex.parseModels(codexStdout);
const agyIds = antigravity.parseModels(fixture('antigravity-1.4.0-models.txt'));
const codexList = { models: codexIds, options: codex.modelOptions(codexIds, codexStdout) };
const agyList = { models: agyIds, options: antigravity.modelOptions(agyIds) };
const claudeModels = [...claudeCode.knownModels];
const claudeList = { models: claudeModels, options: claudeCode.modelOptions(claudeModels) };

describe('model families', () => {
  it('compares dotted versions as numbers', () => {
    expect(compareVersions('10', '9.5')).toBeGreaterThan(0);
    expect(compareVersions('6', '5.6')).toBeGreaterThan(0);
    expect(compareVersions('3.8', '4')).toBeLessThan(0);
    expect(compareVersions('5.6', '5.6.0')).toBe(0);
  });

  it('lists the families each CLI offers', () => {
    expect(familiesOf('claude-code', [])).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
    expect(familiesOf('codex', codexIds)).toEqual(['astra', 'sol', 'luna', 'terra']);
    expect(familiesOf('antigravity', agyIds)).toEqual(['argon', 'flash']);
  });

  it('resolves a family to its newest version', () => {
    expect(resolveFamily('codex', 'astra', codexIds)).toBe('gpt-6-astra');
    expect(resolveFamily('codex', 'sol', codexIds)).toBe('gpt-6-sol');
    expect(resolveFamily('antigravity', 'argon', agyIds)).toBe('gemini-4-argon');
    expect(resolveFamily('codex', 'astra', ['gpt-6-astra', 'gpt-10-astra', 'gpt-9.5-astra'])).toBe('gpt-10-astra');
    expect(resolveFamily('codex', 'nova', codexIds)).toBeNull();
    expect(resolveFamily('claude-code', 'opus', [])).toBe('opus');
    expect(resolveFamily('claude-code', 'nova', [])).toBeNull();
  });

  it('turns an engine into what the CLI takes', () => {
    expect(resolveEngineModel('codex', 'astra', 'high', codexList)).toEqual({ model: 'gpt-6-astra', effort: 'high' });
    expect(resolveEngineModel('antigravity', 'argon', 'high', agyList)).toEqual({ model: 'gemini-4-argon-high', effort: null });
    expect(resolveEngineModel('antigravity', 'flash', null, agyList)).toEqual({ model: 'gemini-3.8-flash-medium', effort: null });
    expect(resolveEngineModel('antigravity', 'gemini-4-argon-medium', 'high', agyList)).toEqual({ model: 'gemini-4-argon-medium', effort: null });
    expect(resolveEngineModel('claude-code', 'opus', 'high', claudeList)).toEqual({ model: 'opus', effort: 'high' });
    expect(resolveEngineModel('codex', 'nova', 'high', codexList)).toBeNull();
  });

  it('keeps the effort written beside an Antigravity family over the one asked for, on its newest version', () => {
    expect(resolveEngineModel('antigravity', 'argon-high', 'low', agyList)).toEqual({ model: 'gemini-4-argon-high', effort: null });
    expect(resolveEngineModel('antigravity', 'flash-low', 'high', agyList)).toEqual({ model: 'gemini-3.8-flash-low', effort: null });
    const newer = { models: [...agyList.models, 'gemini-4.1-flash-high'], options: [...(agyList.options ?? []), { id: 'gemini-4.1-flash', label: 'Gemini 4.1 Flash', efforts: ['low', 'high'], defaultEffort: 'low' }] };
    expect(resolveEngineModel('antigravity', 'flash-high', null, newer)).toEqual({ model: 'gemini-4.1-flash-high', effort: null });
    expect(resolveEngineModel('antigravity', 'nova-high', null, agyList)).toBeNull();
  });

  it('leaves the model to the CLI when none is named, and the effort only where the CLI takes one', () => {
    expect(resolveEngineModel('codex', null, 'high', codexList)).toEqual({ model: null, effort: 'high' });
    expect(resolveEngineModel('claude-code', null, 'low', claudeList)).toEqual({ model: null, effort: 'low' });
    expect(resolveEngineModel('antigravity', null, 'high', agyList)).toEqual({ model: null, effort: null });
  });

  it('keeps a listed Codex id as it is and drops an effort its model does not take', () => {
    expect(resolveEngineModel('codex', 'gpt-5.6-sol', 'low', codexList)).toEqual({ model: 'gpt-5.6-sol', effort: 'low' });
    expect(resolveEngineModel('codex', 'astra', 'turbo', codexList)).toEqual({ model: 'gpt-6-astra', effort: null });
    expect(resolveEngineModel('codex', 'astra', 'high', { models: codexIds })).toEqual({ model: 'gpt-6-astra', effort: 'high' });
  });

  it('falls back to the default level when Antigravity\'s model does not take the one asked for', () => {
    expect(resolveEngineModel('antigravity', 'flash', 'max', agyList)).toEqual({ model: 'gemini-3.8-flash-medium', effort: null });
    expect(resolveEngineModel('antigravity', 'gemini-4-argon', 'low', agyList)).toEqual({ model: 'gemini-4-argon-low', effort: null });
    expect(resolveEngineModel('antigravity', 'nova', 'high', agyList)).toBeNull();
  });
});

/**
 * A small job's model comes from what the CLI lists now. The listings here use names neither CLI has
 * had, so what is tested is the rule and not one renaming.
 */
describe('the model of a small job', () => {
  const live = (adapter: typeof antigravity, models: string[]) => ({ models, options: adapter.modelOptions(models), source: 'live' as const });
  const agy = live(antigravity, ['gemini-5-quartz-high', 'gemini-5-quartz-low', 'gemini-4.5-quartz-low', 'gemini-5-basalt-medium', 'gemini-5-basalt-low', 'gemini-pro-conductor']);
  const cdx = live(codex, ['gpt-7-pebble', 'gpt-8-pebble', 'gpt-8-summit']);

  it('is the named family as the CLI lists it now, at its lowest level', () => {
    expect(lightModel('antigravity', 'quartz-low', agy)).toBe('gemini-5-quartz-low');
    expect(lightModel('antigravity', 'basalt', agy)).toBe('gemini-5-basalt-low');
    expect(lightModel('codex', 'pebble', cdx)).toBe('gpt-8-pebble');
    expect(lightModel('claude-code', 'haiku', { models: [], source: 'fallback' })).toBe('haiku');
  });

  it('is never a model the list does not show: the CLI then runs its own default', () => {
    // The families of an earlier listing, and a pinned id of one.
    for (const named of ['flash-low', 'flash', 'argon-high', 'gemini-3.8-flash-low']) expect(lightModel('antigravity', named, agy)).toBeNull();
    expect(lightModel('codex', 'luna', cdx)).toBeNull();
    expect(lightModel('codex', 'gpt-5.6-luna', cdx)).toBeNull();
    expect(lightModel('antigravity', null, agy)).toBeNull();
  });

  it('is not taken from a list the CLI did not give', () => {
    const known = { models: [...antigravity.knownModels], options: antigravity.modelOptions([...antigravity.knownModels]), source: 'fallback' as const };
    expect(lightModel('antigravity', 'flash-low', known)).toBeNull();
  });

  it('no adapter pins a version as its small model', () => {
    for (const adapter of Object.values(adapters)) expect(adapter.cheapModel ?? '').not.toMatch(/\d/);
  });
});

describe('modelRequirementsFailure: pictures', () => {
  const live = (options: Array<Partial<ModelOption>>) => ({ source: 'live' as const, options: options as ModelOption[] });

  it('refuses a model on a CLI that takes pictures with the prompt only when its listing shows them', () => {
    expect(modelRequirementsFailure('codex', 'gpt-x', live([{ id: 'gpt-x', efforts: [] }]), { images: true })).toBe('images_unknown');
    expect(modelRequirementsFailure('codex', 'gpt-x', live([{ id: 'gpt-x', efforts: [], inputModalities: ['text'] }]), { images: true })).toBe('images_unsupported');
    expect(modelRequirementsFailure('codex', 'gpt-x', live([{ id: 'gpt-x', efforts: [], inputModalities: ['text', 'image'] }]), { images: true })).toBeNull();
  });

  it('lets a CLI whose agent opens the pictures from their files run when its listing does not say', () => {
    expect(modelRequirementsFailure('claude-code', 'opus', { source: 'fallback', options: [] }, { images: true })).toBeNull();
    expect(modelRequirementsFailure('antigravity', 'gemini-4-carbon-medium', live([{ id: 'gemini-4-carbon', efforts: ['medium'] }]), { images: true })).toBeNull();
    expect(modelRequirementsFailure('antigravity', null, live([]), { images: true })).toBeNull();
    // A listing that says the model takes no pictures still refuses it, so the walk moves on to another engine.
    expect(modelRequirementsFailure('antigravity', 'gemini-4-carbon-medium', live([{ id: 'gemini-4-carbon', efforts: ['medium'], inputModalities: ['text'] }]), { images: true })).toBe('images_unsupported');
  });
});
