import { describe, expect, it } from 'vitest';
import type { ModelOption, ProviderModels, ModelSelectionDecision, LeadAllocationResult } from '../src/client/api';
import { modelDecisionText, renderLeadAllocationResult, createModelPicker, agentModelButtonLabel, familyLabel, MODEL_SUGGESTIONS, modelText } from '../app/modelPicker';

const select = (root: HTMLElement, label: string) => root.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
const choose = (el: HTMLSelectElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('change'));
};
const click = (root: HTMLElement, label: string) => (root.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click();
const chain = (root: HTMLElement) => [...root.querySelectorAll('.model-chain__name')].map((n) => n.textContent);
const optionValues = (el: HTMLSelectElement) => [...el.options].map((o) => o.value);

function mount(initial: Parameters<typeof createModelPicker>[0], options?: Parameters<typeof createModelPicker>[1]) {
  const picker = createModelPicker(initial, options);
  const root = document.createElement('div');
  root.append(picker.preferred, picker.effort, picker.fallback, picker.note);
  return { picker, root };
}

describe('Model picker', () => {
  it('lists every family and model of the CLI, whatever is selected, plus the CLI default and a custom choice', () => {
    const { root } = mount({ provider: 'codex', preferredModel: 'gpt-5.6-luna', fallbackModels: [] });
    const preferred = select(root, 'Preferred model');
    expect(preferred.value).toBe('gpt-5.6-luna');
    expect(optionValues(preferred)).toEqual(['', 'astra', 'sol', 'luna', 'terra', 'gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra', '__custom']);
  });

  it('opens an unknown saved model as a custom name and keeps it', () => {
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'claude-opus-5-5', fallbackModels: [] });
    expect(select(root, 'Preferred model').value).toBe('__custom');
    const custom = root.querySelector('input[aria-label="Preferred model name"]') as HTMLInputElement;
    expect(custom.hidden).toBe(false);
    expect(custom.value).toBe('claude-opus-5-5');
    expect(picker.value()).toEqual({ preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: null });
  });

  it('builds an ordered fallback chain from the list, without the preferred model', () => {
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'opus', fallbackModels: [] });
    const add = select(root, 'Add a fallback model');
    expect(optionValues(add)).toEqual(['', 'haiku', 'sonnet', 'fable', '__custom']);
    choose(add, 'haiku');
    click(root, 'Add fallback');
    choose(add, 'sonnet');
    click(root, 'Add fallback');
    expect(chain(root)).toEqual(['haiku', 'sonnet']);
    expect(optionValues(add)).toEqual(['', 'fable', '__custom']);

    click(root, 'Move sonnet earlier');
    expect(chain(root)).toEqual(['sonnet', 'haiku']);
    click(root, 'Remove sonnet');
    expect(picker.value()).toEqual({ preferredModel: 'opus', fallbackModels: ['haiku'], preferredEffort: null });
  });

  it('adds a custom fallback name with Enter', () => {
    const { picker, root } = mount({ provider: 'codex', preferredModel: null, fallbackModels: [] });
    choose(select(root, 'Add a fallback model'), '__custom');
    const name = root.querySelector('input[aria-label="Fallback model name"]') as HTMLInputElement;
    expect(name.hidden).toBe(false);
    name.value = 'gpt-5.5';
    const enter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    name.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(picker.value()).toEqual({ preferredModel: null, fallbackModels: ['gpt-5.5'], preferredEffort: null });
  });

  it('drops a fallback that becomes the preferred model', () => {
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'opus', fallbackModels: ['sonnet', 'haiku'] });
    choose(select(root, 'Preferred model'), 'sonnet');
    expect(picker.value()).toEqual({ preferredModel: 'sonnet', fallbackModels: ['haiku'], preferredEffort: null });
  });

  it('puts the new CLI\'s latest default family in place of a model it does not run, never the CLI\'s own config', () => {
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'opus', fallbackModels: [] });
    picker.setProvider('codex');
    expect(picker.value()).toEqual({ preferredModel: 'astra', fallbackModels: [], preferredEffort: null });
    expect(select(root, 'Preferred model').value).toBe('astra');
    expect(picker.note.textContent).toContain('Cleared opus');
  });

  it('keeps the CLI default on a switch when the person chose it', () => {
    const { picker } = mount({ provider: 'claude-code', preferredModel: null, fallbackModels: [] });
    picker.setProvider('codex');
    expect(picker.value().preferredModel).toBeNull();
    expect(picker.note.hidden).toBe(true);
  });

  it('clears models of the old CLI on a switch, says so, and restores them on the way back', () => {
    const { picker, root } = mount({ provider: 'codex', preferredModel: 'gpt-5.6-luna', fallbackModels: ['gpt-6-sol'] });
    picker.setProvider('claude-code');
    expect(picker.value()).toEqual({ preferredModel: 'opus', fallbackModels: [], preferredEffort: null });
    expect(select(root, 'Preferred model').value).toBe('opus');
    expect(optionValues(select(root, 'Preferred model'))).toContain('sonnet');
    expect(picker.note.textContent).toContain('gpt-5.6-luna, gpt-6-sol');
    expect(picker.note.hidden).toBe(false);

    picker.setProvider('codex');
    expect(picker.value()).toEqual({ preferredModel: 'gpt-5.6-luna', fallbackModels: ['gpt-6-sol'], preferredEffort: null });
    expect(picker.note.hidden).toBe(true);
  });
});

describe('Adaptive agent model selection', () => {
  it('does not offer a live catalog when the provider is signed out', async () => {
    const lists = runtimeLists();
    const { root } = mount({ provider: 'codex', preferredModel: null, fallbackModels: [], modelSelection: 'manual' }, {
      adaptive: true, loadModels: lists.loadModels,
      loadHealth: async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_out' } }],
    });
    await lists.live('codex', ['gpt-6-sol']);
    expect(optionValues(select(root, 'Preferred model'))).toEqual(['']);
  });
  it('starts automatically and preserves the stored manual settings when switching tiers', () => {
    const { picker, root } = mount({ provider: 'codex', preferredModel: 'gpt-6-sol', fallbackModels: ['gpt-5.6-luna'], preferredEffort: 'high', modelSelection: 'auto' }, { adaptive: true });
    root.prepend(picker.selection);
    expect(picker.preferred.hidden).toBe(true);
    choose(select(root, 'Model selection'), 'strong');
    expect(picker.value()).toEqual({ modelSelection: 'strong', preferredModel: 'gpt-6-sol', fallbackModels: ['gpt-5.6-luna'], preferredEffort: 'high' });
    choose(select(root, 'Model selection'), 'manual');
    expect(picker.preferred.hidden).toBe(false);
    expect(picker.value().preferredModel).toBe('gpt-6-sol');
  });

  it('offers new exact models only from a live list and preserves an unavailable saved model', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'codex', preferredModel: 'saved-model', fallbackModels: [], modelSelection: 'manual' }, { adaptive: true, loadModels: lists.loadModels });
    root.prepend(picker.selection);
    expect(optionValues(select(root, 'Preferred model'))).toEqual(['', 'saved-model']);
    await lists.full('codex', { models: ['gpt-6-sol'], families: ['sol'] });
    expect(optionValues(select(root, 'Preferred model'))).toEqual(['', 'gpt-6-sol', 'saved-model']);
    expect(root.textContent).toContain('saved-model is not verified');
    expect(picker.value().preferredModel).toBe('saved-model');
    choose(select(root, 'Preferred model'), 'gpt-6-sol');
    expect(picker.value().preferredModel).toBe('gpt-6-sol');
  });

  it('keeps legacy settings until a person chooses a mode', () => {
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'opus', fallbackModels: ['sonnet'], modelSelection: null }, { adaptive: true });
    root.prepend(picker.selection);
    expect(select(root, 'Model selection').value).toBe('');
    expect(picker.value().modelSelection).toBeNull();
    expect(picker.value().fallbackModels).toEqual(['sonnet']);
  });
});

type Provider = ProviderModels['provider'];

/** The runtime's model lists, answered when a test says so. */
function runtimeLists() {
  const pending = new Map<Provider, { resolve: (list: ProviderModels) => void; reject: (error: Error) => void }>();
  const asked: Provider[] = [];
  const loadModels = (provider: Provider) => new Promise<ProviderModels>((resolve, reject) => {
    asked.push(provider);
    pending.set(provider, { resolve, reject });
  });
  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  return {
    asked,
    loadModels,
    async live(provider: Provider, models: string[], command = `${provider} models`) {
      pending.get(provider)!.resolve({ provider, models, source: 'live', command, checkedAt: '2026-10-17T08:00:00.000Z' });
      await settle();
    },
    /** A list with the levels each model takes, as the runtime reads it from the CLI. */
    async options(provider: Provider, options: ModelOption[]) {
      pending.get(provider)!.resolve({ provider, models: options.map((o) => o.id), options, source: 'live', command: `${provider} models`, checkedAt: '2026-10-19T08:00:00.000Z' });
      await settle();
    },
    /** A live list as the runtime answers it today: models, folded options and the "latest" families. */
    async full(provider: Provider, list: Pick<ProviderModels, 'models'> & Partial<Pick<ProviderModels, 'options' | 'families'>>) {
      pending.get(provider)!.resolve({ provider, source: 'live', command: `${provider} models`, checkedAt: '2026-10-21T08:00:00.000Z', ...list });
      await settle();
    },
    async fallback(provider: Provider, reason: string) {
      pending.get(provider)!.resolve({ provider, models: MODEL_SUGGESTIONS[provider], source: 'fallback', reason, checkedAt: '2026-10-17T08:00:00.000Z' });
      await settle();
    },
    async fail(provider: Provider) {
      pending.get(provider)!.reject(new Error('runtime unreachable'));
      await settle();
    },
  };
}

const AGY_LIVE = ['gemini-4-argon-medium', 'gemini-4-argon-low', 'gemini-3.8-flash-low', 'claude-sonnet-5-5-medium'];
const sourceHint = (root: HTMLElement) => root.querySelector('.model-source')!.textContent;

describe('Model picker with the runtime\'s live list', () => {
  it('asks the runtime once for every CLI\'s list', () => {
    const lists = runtimeLists();
    mount({ provider: 'codex', preferredModel: null, fallbackModels: [] }, { loadModels: lists.loadModels });
    expect(lists.asked.sort()).toEqual(['antigravity', 'claude-code', 'codex']);
  });

  it('starts with the built-in list and swaps in the live one when it arrives', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'antigravity', preferredModel: 'gemini-3.8-flash-low', fallbackModels: [] }, { loadModels: lists.loadModels });
    const preferred = select(root, 'Preferred model');
    expect(optionValues(preferred)).toEqual(['', 'argon', 'flash', ...MODEL_SUGGESTIONS.antigravity, '__custom']);
    expect(sourceHint(root)).toBe('Built-in model list.');

    await lists.live('antigravity', AGY_LIVE, 'agy models');
    expect(optionValues(preferred)).toEqual(['', 'argon', 'flash', ...AGY_LIVE, '__custom']);
    expect(preferred.value).toBe('gemini-3.8-flash-low');
    expect(optionValues(select(root, 'Add a fallback model'))).toEqual(['', 'gemini-4-argon-medium', 'gemini-4-argon-low', 'claude-sonnet-5-5-medium', '__custom']);
    expect(sourceHint(root)).toBe('Models listed by agy models.');
    expect(picker.value()).toEqual({ preferredModel: 'gemini-3.8-flash-low', fallbackModels: [], preferredEffort: null });
  });

  it('turns a saved custom model into a plain choice once the live list has it', async () => {
    const lists = runtimeLists();
    const { root } = mount({ provider: 'antigravity', preferredModel: 'claude-sonnet-5-5-medium', fallbackModels: [] }, { loadModels: lists.loadModels });
    expect(select(root, 'Preferred model').value).toBe('__custom');
    await lists.live('antigravity', AGY_LIVE);
    expect(select(root, 'Preferred model').value).toBe('claude-sonnet-5-5-medium');
    expect((root.querySelector('input[aria-label="Preferred model name"]') as HTMLInputElement).hidden).toBe(true);
  });

  it('keeps what the person is in the middle of choosing when the list arrives', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'antigravity', preferredModel: null, fallbackModels: [] }, { loadModels: lists.loadModels });
    document.body.append(root);
    choose(select(root, 'Preferred model'), '__custom');
    const name = root.querySelector('input[aria-label="Preferred model name"]') as HTMLInputElement;
    name.value = 'gemini-4-argon-med';
    name.dispatchEvent(new Event('input'));
    const add = select(root, 'Add a fallback model');
    choose(add, 'gemini-3.8-flash-low');

    await lists.live('antigravity', AGY_LIVE);
    expect(select(root, 'Preferred model').value).toBe('__custom');
    expect(name.hidden).toBe(false);
    expect(name.value).toBe('gemini-4-argon-med');
    expect(document.activeElement).toBe(name);
    expect(add.value).toBe('gemini-3.8-flash-low');
    click(root, 'Add fallback');
    expect(picker.value()).toEqual({ preferredModel: 'gemini-4-argon-med', fallbackModels: ['gemini-3.8-flash-low'], preferredEffort: null });
    root.remove();
  });

  it('says why it shows the built-in list, and keeps it when the runtime cannot be reached', async () => {
    const lists = runtimeLists();
    const { root } = mount({ provider: 'codex', preferredModel: null, fallbackModels: [] }, { loadModels: lists.loadModels });
    await lists.fallback('codex', 'codex not found on PATH');
    expect(sourceHint(root)).toBe('Built-in model list: codex not found on PATH.');
    expect(optionValues(select(root, 'Preferred model'))).toEqual(['', 'astra', 'sol', 'luna', 'terra', ...MODEL_SUGGESTIONS.codex, '__custom']);

    const offline = runtimeLists();
    const other = mount({ provider: 'codex', preferredModel: 'gpt-6-sol', fallbackModels: [] }, { loadModels: offline.loadModels });
    await offline.fail('codex');
    expect(optionValues(select(other.root, 'Preferred model'))).toEqual(['', 'astra', 'sol', 'luna', 'terra', ...MODEL_SUGGESTIONS.codex, '__custom']);
    expect(other.picker.value()).toEqual({ preferredModel: 'gpt-6-sol', fallbackModels: [], preferredEffort: null });
  });

  it('keeps models on a CLI switch when the new CLI\'s live list offers them', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'claude-sonnet-5-5-medium', fallbackModels: ['opus'] }, { loadModels: lists.loadModels });
    await lists.live('antigravity', AGY_LIVE);
    picker.setProvider('antigravity');
    expect(picker.value()).toEqual({ preferredModel: 'claude-sonnet-5-5-medium', fallbackModels: [], preferredEffort: null });
    expect(select(root, 'Preferred model').value).toBe('claude-sonnet-5-5-medium');
    expect(picker.note.textContent).toContain('Cleared opus');
  });
});

const CLAUDE_OPTIONS: ModelOption[] = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: ['low', 'medium'], defaultEffort: null },
];
const effortOptions = (root: HTMLElement) => [...select(root, 'Effort').options].map((o) => [o.value, o.textContent]);

describe('Effort level', () => {
  it('offers the levels the preferred model takes, after the CLI default, and keeps the choice', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: 'high' }, { loadModels: lists.loadModels });
    // Until the CLI's list arrives, the saved level stays on offer.
    expect(effortOptions(root)).toEqual([['', 'CLI default'], ['high', 'High']]);
    expect(select(root, 'Effort').value).toBe('high');

    await lists.options('claude-code', CLAUDE_OPTIONS);
    expect(effortOptions(root)).toEqual([['', 'CLI default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max']]);
    expect(picker.value()).toEqual({ preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: 'high' });
    choose(select(root, 'Effort'), 'max');
    expect(picker.value().preferredEffort).toBe('max');
    choose(select(root, 'Effort'), '');
    expect(picker.value().preferredEffort).toBeNull();
  });

  it('offers every level of the CLI for its default model', async () => {
    const lists = runtimeLists();
    const { root } = mount({ provider: 'claude-code', preferredModel: null, fallbackModels: [] }, { loadModels: lists.loadModels });
    await lists.options('claude-code', CLAUDE_OPTIONS);
    expect(effortOptions(root).map(([value]) => value)).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('drops a level the newly picked model does not take, and says so', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: 'high' }, { loadModels: lists.loadModels });
    await lists.options('claude-code', CLAUDE_OPTIONS);
    choose(select(root, 'Preferred model'), 'claude-haiku-4-5');
    expect(picker.value()).toEqual({ preferredModel: 'claude-haiku-4-5', fallbackModels: [], preferredEffort: null });
    expect(effortOptions(root).map(([value]) => value)).toEqual(['', 'low', 'medium']);
    expect(picker.note.hidden).toBe(false);
    expect(picker.note.textContent).toBe('claude-haiku-4-5 has no High level, so the effort is back on the CLI default.');
  });

  it('keeps the level where the new CLI\'s default family takes it, and brings the old one back on the way back', async () => {
    const lists = runtimeLists();
    const { picker } = mount({ provider: 'claude-code', preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: 'high' }, { loadModels: lists.loadModels });
    await lists.options('claude-code', CLAUDE_OPTIONS);
    await lists.full('antigravity', { models: ['gemini-4-argon-high'], options: [{ id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['high'], defaultEffort: 'high' }] });
    picker.setProvider('antigravity');
    // Antigravity's default family takes High: the level stays with it.
    expect(picker.effort.hidden).toBe(false);
    expect(picker.value()).toEqual({ preferredModel: 'argon', fallbackModels: [], preferredEffort: 'high' });
    picker.setProvider('claude-code');
    expect(picker.effort.hidden).toBe(false);
    expect(picker.value()).toEqual({ preferredModel: 'claude-opus-5-5', fallbackModels: [], preferredEffort: 'high' });
  });
});

/** What each CLI lists on 2026-10-21: Antigravity one model per effort, folded into options. */
const AGY_FOLDED: ModelOption[] = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', efforts: ['low', 'medium'], defaultEffort: 'medium' },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
];
const AGY_RAW = ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high'];
const labels = (el: HTMLSelectElement) => [...el.options].map((o) => o.textContent);

describe('"Latest" model families', () => {
  it('labels a family per CLI, as a product name with "(latest)"', () => {
    expect(familyLabel('claude-code', 'opus')).toBe('Opus (latest)');
    expect(familyLabel('claude-code', 'fable')).toBe('Fable (latest)');
    expect(familyLabel('codex', 'astra')).toBe('GPT Astra (latest)');
    expect(familyLabel('antigravity', 'argon')).toBe('Gemini Argon (latest)');
  });

  it('reads a model as its family label, its own id, or the CLI default', () => {
    expect(modelText('codex', 'astra')).toBe('GPT Astra (latest)');
    expect(modelText('codex', 'gpt-5.6-luna')).toBe('gpt-5.6-luna');
    expect(modelText('claude-code', null)).toBe('CLI default model');
  });

  it('lists the CLI default, then the families, then the models, then a custom choice', async () => {
    const lists = runtimeLists();
    const { root } = mount({ provider: 'codex', preferredModel: null, fallbackModels: [] }, { loadModels: lists.loadModels });
    await lists.full('codex', { models: ['gpt-5.6-luna', 'gpt-6-astra'], families: ['astra', 'sol', 'luna', 'terra'] });
    const preferred = select(root, 'Preferred model');
    expect(optionValues(preferred)).toEqual(['', 'astra', 'sol', 'luna', 'terra', 'gpt-5.6-luna', 'gpt-6-astra', '__custom']);
    expect(labels(preferred)).toEqual(['CLI default', 'GPT Astra (latest)', 'GPT Sol (latest)', 'GPT Luna (latest)', 'GPT Terra (latest)', 'gpt-5.6-luna', 'gpt-6-astra', 'Other model…']);
  });

  it('knows the families before the runtime answers, and when it cannot', async () => {
    const lists = runtimeLists();
    const { root } = mount({ provider: 'antigravity', preferredModel: null, fallbackModels: [] }, { loadModels: lists.loadModels });
    expect(labels(select(root, 'Preferred model')).slice(0, 3)).toEqual(['CLI default', 'Gemini Argon (latest)', 'Gemini Flash (latest)']);
    await lists.fail('antigravity');
    expect(labels(select(root, 'Preferred model')).slice(0, 3)).toEqual(['CLI default', 'Gemini Argon (latest)', 'Gemini Flash (latest)']);
  });

  it('selects the family option for a saved family, not "Other model…"', () => {
    const { picker, root } = mount({ provider: 'claude-code', preferredModel: 'opus', fallbackModels: [] });
    const preferred = select(root, 'Preferred model');
    expect(preferred.value).toBe('opus');
    expect(preferred.selectedOptions[0]!.textContent).toBe('Opus (latest)');
    expect((root.querySelector('input[aria-label="Preferred model name"]') as HTMLInputElement).hidden).toBe(true);
    expect(picker.value().preferredModel).toBe('opus');
    expect(optionValues(preferred).filter((value) => value === 'opus')).toHaveLength(1);
  });

  it('picks a family and keeps it as the preferred model', () => {
    const { picker, root } = mount({ provider: 'codex', preferredModel: null, fallbackModels: [] });
    choose(select(root, 'Preferred model'), 'astra');
    expect(picker.value().preferredModel).toBe('astra');
  });

  it('keeps a family across a CLI switch only where the new CLI has it', () => {
    const { picker } = mount({ provider: 'claude-code', preferredModel: 'sonnet', fallbackModels: [] });
    picker.setProvider('codex');
    expect(picker.value().preferredModel).toBe('astra');
    picker.setProvider('claude-code');
    expect(picker.value().preferredModel).toBe('sonnet');
  });

  it('offers fable among Claude Code\'s models', () => {
    expect(MODEL_SUGGESTIONS['claude-code']).toContain('fable');
  });
});

describe('Effort on Antigravity', () => {
  it('shows the levels of the family\'s newest version, and keeps the one picked', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'antigravity', preferredModel: 'argon', fallbackModels: [], preferredEffort: 'high' }, { loadModels: lists.loadModels });
    await lists.full('antigravity', { models: AGY_RAW, options: AGY_FOLDED, families: ['argon', 'flash'] });
    expect(picker.effort.hidden).toBe(false);
    expect(effortOptions(root)).toEqual([['', 'CLI default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]);
    expect(select(root, 'Effort').value).toBe('high');
    expect(picker.value()).toEqual({ preferredModel: 'argon', fallbackModels: [], preferredEffort: 'high' });
    choose(select(root, 'Effort'), 'low');
    expect(picker.value().preferredEffort).toBe('low');
  });

  it('can pick a level for a new Antigravity agent', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'antigravity', preferredModel: null, fallbackModels: [] }, { loadModels: lists.loadModels });
    await lists.full('antigravity', { models: AGY_RAW, options: AGY_FOLDED, families: ['argon', 'flash'] });
    choose(select(root, 'Preferred model'), 'argon');
    choose(select(root, 'Effort'), 'high');
    expect(picker.value()).toEqual({ preferredModel: 'argon', fallbackModels: [], preferredEffort: 'high' });
  });

  it('takes a folded model\'s own levels, and drops a level the family\'s other version does not take', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'antigravity', preferredModel: 'argon', fallbackModels: [], preferredEffort: 'high' }, { loadModels: lists.loadModels });
    await lists.full('antigravity', { models: AGY_RAW, options: AGY_FOLDED, families: ['argon', 'flash'] });
    choose(select(root, 'Preferred model'), 'flash');
    expect(effortOptions(root).map(([value]) => value)).toEqual(['', 'low', 'medium']);
    expect(picker.value()).toEqual({ preferredModel: 'flash', fallbackModels: [], preferredEffort: null });
    expect(picker.note.textContent).toBe('Gemini Flash (latest) has no High level, so the effort is back on the CLI default.');
  });

  it('has no effort for a model that carries its level in its name, or for the CLI default', async () => {
    const lists = runtimeLists();
    const { picker, root } = mount({ provider: 'antigravity', preferredModel: 'gemini-4-argon-high', fallbackModels: [] }, { loadModels: lists.loadModels });
    await lists.full('antigravity', { models: AGY_RAW, options: AGY_FOLDED, families: ['argon', 'flash'] });
    expect(picker.effort.hidden).toBe(true);
    expect(picker.value().preferredEffort).toBeNull();
    choose(select(root, 'Preferred model'), '');
    expect(picker.effort.hidden).toBe(true);
    choose(select(root, 'Preferred model'), 'argon');
    expect(picker.effort.hidden).toBe(false);
  });

  it('brings the level back on the way back from another CLI', async () => {
    const lists = runtimeLists();
    const { picker } = mount({ provider: 'antigravity', preferredModel: 'argon', fallbackModels: [], preferredEffort: 'high' }, { loadModels: lists.loadModels });
    await lists.full('antigravity', { models: AGY_RAW, options: AGY_FOLDED, families: ['argon', 'flash'] });
    await lists.full('codex', { models: ['gpt-6-astra'], options: [{ id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium'], defaultEffort: null }], families: ['astra'] });
    picker.setProvider('codex');
    // Codex's models do not take High: the level goes, and comes back with Antigravity's family.
    expect(picker.value()).toEqual({ preferredModel: 'astra', fallbackModels: [], preferredEffort: null });
    picker.setProvider('antigravity');
    expect(picker.value()).toEqual({ preferredModel: 'argon', fallbackModels: [], preferredEffort: 'high' });
  });
});

describe('Effort of a family', () => {
  it('takes the levels of the newest version, comparing versions as numbers', async () => {
    const lists = runtimeLists();
    const { root } = mount({ provider: 'codex', preferredModel: 'sol', fallbackModels: [] }, { loadModels: lists.loadModels });
    await lists.full('codex', {
      models: ['gpt-5.6-sol', 'gpt-6-sol', 'gpt-10-luna'],
      options: [
        { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', efforts: ['low', 'medium'], defaultEffort: null },
        { id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ['low', 'medium', 'high'], defaultEffort: null },
        { id: 'gpt-10-luna', label: 'GPT-10-Luna', efforts: ['minimal'], defaultEffort: null },
      ],
      families: ['sol', 'luna'],
    });
    expect(effortOptions(root).map(([value]) => value)).toEqual(['', 'low', 'medium', 'high']);
  });
});

it('maps the compact slider to supported effort levels and resets to CLI default', async () => {
  const { picker, root } = mount({ provider: 'codex', preferredModel: 'gpt-6-sol', fallbackModels: [], preferredEffort: 'low' }, {
    compact: true,
    loadModels: async provider => ({ provider, source: 'live', checkedAt: '', models: ['gpt-6-sol'], options: [{ id: 'gpt-6-sol', label: 'Sol', efforts: ['low', 'high'], defaultEffort: 'low' }] }),
  });
  await Promise.resolve();
  const range = root.querySelector<HTMLInputElement>('input[type="range"]')!;
  expect(range).not.toBeNull();
  expect(range.max).toBe('2');
  range.value = '2'; range.dispatchEvent(new Event('input'));
  expect(picker.value().preferredEffort).toBe('high');
  expect(range.getAttribute('aria-valuetext')).toBe('High');
  root.querySelector<HTMLButtonElement>('.model-effort__reset')!.click();
  expect(picker.value().preferredEffort).toBeNull();
});

describe('Compact agent model button label', () => {
  it.each([
    ['claude-code', 'opus', null, 'Opus'],
    ['claude-code', 'claude-opus-5-5', 'manual', 'Opus'],
    ['codex', 'gpt-6-astra', 'manual', 'Astra'],
    ['codex', 'gpt-6.1-terra', null, 'Terra'],
    ['codex', 'luna', null, 'Luna'],
    ['antigravity', 'gemini-3.8-flash-high', null, 'Gemini Flash'],
    ['antigravity', 'argon', null, 'Gemini Argon'],
    ['codex', 'gpt-6-astra', 'auto', 'Astra'],
    ['codex', 'gpt-6-astra', 'strong', 'Astra'],
    ['claude-code', null, null, 'Model'],
    ['codex', 'my-custom-model', 'manual', 'my-custom-model'],
  ] as const)('labels %s / %s / %s as %s', (provider, preferredModel, modelSelection, expected) => {
    expect(agentModelButtonLabel({ provider, preferredModel, modelSelection })).toBe(expected);
  });
});


it('renders the deciding lead and rationale without replacing a manual pin explanation', () => {
  const leadAllocation: ModelSelectionDecision['leadAllocation'] = { decisionId: 'd', projectId: 'p', taskId: 't', leadAgentId: 'owner', revision: 1, workVersion: 1, workFingerprint: 'f', phase: 'build', actualWorkVersion: 1, requestedEffort: 'high', dispatchedEffort: 'high', default: { provider: 'codex', model: 'alias', effort: 'high', reason: 'Persistence needs deeper reasoning.', evidence: ['Live catalog'] } };
  const decision: ModelSelectionDecision = { tier: 'strong', source: 'project_lead', reason: 'project_lead_choice', model: 'alias', provider: 'codex', escalated: false, leadAllocation };
  expect(modelDecisionText(decision, 'Orion')).toContain('Orion');
  expect(modelDecisionText(decision, 'Orion')).toContain('Persistence needs deeper reasoning.');
  expect(modelDecisionText({ ...decision, leadAllocation: { ...leadAllocation, leadAgentId: null } })).toContain('Cortex');
  expect(modelDecisionText({ ...decision, source: 'work_item', reason: 'work_item_choice' }, 'Orion')).toContain('explicit model setting');
  expect(modelDecisionText({ ...decision, source: 'work_item', reason: 'work_item_choice' }, 'Orion')).not.toContain('Persistence needs');
});
it('keeps requested, dispatched and CLI reported model identity separate, including refusal', () => {
  const result: LeadAllocationResult = { decisionId: 'd', taskId: 't', phase: 'build', outcome: 'selected', requested: { provider: 'codex', model: 'alias', effort: 'high', reason: 'Use deeper reasoning', evidence: ['Local history'] }, dispatched: { provider: 'codex', model: 'alias', effort: 'high' }, reportedModel: null, workVersion: 1 };
  const shown = renderLeadAllocationResult(result, 'Lyra').textContent!;
  expect(shown).toContain('Requested: codex · alias · high');
  expect(shown).toContain('Dispatched: codex · alias · high');
  expect(shown).toContain('CLI-reported model: Unknown');
  expect(renderLeadAllocationResult({ ...result, reportedModel: 'resolved-id' }, 'Lyra').textContent).toContain('CLI-reported model: resolved-id');
  const refused = renderLeadAllocationResult({ ...result, outcome: 'candidate_rejected', dispatched: null }, 'Lyra').textContent!;
  expect(refused).toContain('Candidate rejected'); expect(refused).toContain('Dispatched: None');
});
