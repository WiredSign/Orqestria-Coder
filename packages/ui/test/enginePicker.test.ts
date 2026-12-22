import { describe, expect, it } from 'vitest';
import { createEngineChain, DEFAULT_ENGINE, defaultFallbackEngines } from '../app/enginePicker';
import type { Engine, ModelOption, ProviderModels } from '../src/client/api';

type Provider = Engine['provider'];

const OPUS = DEFAULT_ENGINE['claude-code'];
const ASTRA = DEFAULT_ENGINE.codex;
const ARGON = DEFAULT_ENGINE.antigravity;

const button = (root: HTMLElement, label: string) => root.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
const rows = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('.engine-chain__row')];
const row = (root: HTMLElement, index: number) => rows(root)[index]!;
const field = (li: HTMLElement, label: string) => li.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
const choose = (el: HTMLSelectElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
const labels = (el: HTMLSelectElement) => [...el.options].map((o) => o.textContent);

/** The runtime's model lists, answered when a test says so. */
function runtimeLists() {
  const pending = new Map<Provider, (list: ProviderModels) => void>();
  return {
    loadModels: (provider: Provider) => new Promise<ProviderModels>((resolve) => pending.set(provider, resolve)),
    async answer(provider: Provider, list: Partial<ProviderModels> & Pick<ProviderModels, 'models'>) {
      pending.get(provider)!({ provider, source: 'live', checkedAt: '2026-10-21T08:00:00.000Z', ...list });
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

function mount(initial: { primary: Provider; engines: Engine[] }, lists = runtimeLists()) {
  const picker = createEngineChain(initial, { loadModels: lists.loadModels });
  const root = document.createElement('div');
  root.append(picker.element);
  return { picker, root, lists };
}

describe('default fallback CLIs', () => {
  it('mirrors the runtime: the other CLIs\' strongest families at high effort, Claude Code, Codex, Antigravity', () => {
    expect(defaultFallbackEngines('claude-code')).toEqual([ASTRA, ARGON]);
    expect(defaultFallbackEngines('codex')).toEqual([OPUS, ARGON]);
    expect(defaultFallbackEngines('antigravity')).toEqual([OPUS, ASTRA]);
    expect(ASTRA).toEqual({ provider: 'codex', model: 'astra', effort: 'high' });
  });
});

describe('Fallback CLI chain', () => {
  it('shows one row per engine with its CLI, model and effort', () => {
    const { root } = mount({ primary: 'claude-code', engines: [ASTRA, ARGON] });
    expect(rows(root)).toHaveLength(2);
    expect(field(row(root, 0), 'CLI').value).toBe('codex');
    expect(labels(field(row(root, 0), 'CLI'))).toEqual(['Claude Code', 'Codex CLI', 'Antigravity']);
    expect(field(row(root, 0), 'Model').value).toBe('astra');
    expect(field(row(root, 0), 'Model').selectedOptions[0]!.textContent).toBe('GPT Astra (latest)');
    expect(field(row(root, 0), 'Effort').value).toBe('high');
    expect(field(row(root, 1), 'CLI').value).toBe('antigravity');
    expect(field(row(root, 1), 'Model').selectedOptions[0]!.textContent).toBe('Gemini Argon (latest)');
  });

  it('moves a row earlier and later, and keeps the keyboard on the button', () => {
    const { picker, root } = mount({ primary: 'claude-code', engines: [ASTRA, ARGON] });
    document.body.append(root);
    button(root, 'Move Antigravity earlier').click();
    expect(picker.value()).toEqual([ARGON, ASTRA]);
    expect(rows(root).map((li) => field(li, 'CLI').value)).toEqual(['antigravity', 'codex']);
    // It is first now and cannot move earlier: the keyboard goes to the other move button.
    expect(document.activeElement).toBe(button(root, 'Move Antigravity later'));
    button(root, 'Move Antigravity later').click();
    expect(picker.value()).toEqual([ASTRA, ARGON]);
    root.remove();
  });

  it('cannot move the first row earlier or the last row later', () => {
    const { root } = mount({ primary: 'claude-code', engines: [ASTRA, ARGON] });
    expect(button(root, 'Move Codex CLI earlier').disabled).toBe(true);
    expect(button(root, 'Move Antigravity later').disabled).toBe(true);
    expect(button(root, 'Move Codex CLI later').disabled).toBe(false);
  });

  it('removes a row, and keeps the keyboard in the list, then on the add button', () => {
    const { picker, root } = mount({ primary: 'claude-code', engines: [ASTRA, ARGON] });
    document.body.append(root);
    button(root, 'Remove Codex CLI').click();
    expect(picker.value()).toEqual([ARGON]);
    expect(rows(root)).toHaveLength(1);
    expect(document.activeElement).toBe(field(row(root, 0), 'CLI'));
    button(root, 'Remove Antigravity').click();
    expect(picker.value()).toEqual([]);
    expect(document.activeElement).toBe(root.querySelector('button.engine-chain__add'));
    root.remove();
  });

  it('adds the first CLI that is neither the primary nor in the chain, with that CLI\'s default engine', () => {
    const { picker, root } = mount({ primary: 'claude-code', engines: [ASTRA] });
    const add = root.querySelector('button.engine-chain__add') as HTMLButtonElement;
    expect(add.textContent).toBe('Add a fallback CLI');
    expect(add.disabled).toBe(false);
    add.click();
    expect(picker.value()).toEqual([ASTRA, ARGON]);
    expect(add.disabled).toBe(true);
    button(root, 'Remove Codex CLI').click();
    expect(add.disabled).toBe(false);
    add.click();
    expect(picker.value()).toEqual([ARGON, ASTRA]);
  });

  it('starts an empty chain with the first other CLI in the default order', () => {
    const { picker, root } = mount({ primary: 'codex', engines: [] });
    expect(rows(root)).toHaveLength(0);
    (root.querySelector('button.engine-chain__add') as HTMLButtonElement).click();
    expect(picker.value()).toEqual([OPUS]);
  });

  it('follows the primary to its own default chain while the chain is the previous primary\'s untouched default', () => {
    const { picker, root } = mount({ primary: 'claude-code', engines: [ASTRA, ARGON] });
    picker.setPrimary('codex');
    expect(picker.value()).toEqual([OPUS, ARGON]);
    expect(rows(root).map((li) => field(li, 'CLI').value)).toEqual(['claude-code', 'antigravity']);
    picker.setPrimary('antigravity');
    expect(picker.value()).toEqual([OPUS, ASTRA]);
    expect(rows(root).map((li) => field(li, 'CLI').value)).toEqual(['claude-code', 'codex']);
    picker.setPrimary('claude-code');
    expect(picker.value()).toEqual([ASTRA, ARGON]);
  });

  it('keeps a chain the person changed in any way, rows on the new primary\'s CLI included, and skips the primary when adding', () => {
    const edits: Array<[string, (root: HTMLElement) => void]> = [
      ['moved', (root) => button(root, 'Move Antigravity earlier').click()],
      ['effort', (root) => choose(field(row(root, 0), 'Effort'), '')],
      ['model', (root) => choose(field(row(root, 0), 'Model'), 'sol')],
      ['removed', (root) => button(root, 'Remove Antigravity').click()],
    ];
    for (const [, edit] of edits) {
      const { picker, root } = mount({ primary: 'claude-code', engines: [ASTRA, ARGON] });
      edit(root);
      const edited = picker.value();
      picker.setPrimary('codex');
      expect(picker.value()).toEqual(edited);
    }

    const { picker, root } = mount({ primary: 'claude-code', engines: [ASTRA, ARGON] });
    choose(field(row(root, 0), 'Effort'), '');
    picker.setPrimary('codex');
    button(root, 'Remove Antigravity').click();
    (root.querySelector('button.engine-chain__add') as HTMLButtonElement).click();
    expect(picker.value()).toEqual([{ ...ASTRA, effort: null }, OPUS]);
  });

  it('starts an agent whose chain is empty or custom unchanged, whatever its CLI does', () => {
    const empty = mount({ primary: 'claude-code', engines: [] });
    empty.picker.setPrimary('codex');
    expect(empty.picker.value()).toEqual([]);
    const custom = mount({ primary: 'claude-code', engines: [ARGON] });
    custom.picker.setPrimary('antigravity');
    expect(custom.picker.value()).toEqual([ARGON]);
  });

  it('puts a CLI\'s default engine in a row when the CLI changes', () => {
    const { picker, root } = mount({ primary: 'claude-code', engines: [{ provider: 'codex', model: 'sol', effort: 'low' }] });
    choose(field(row(root, 0), 'CLI'), 'antigravity');
    expect(picker.value()).toEqual([ARGON]);
    expect(field(row(root, 0), 'Model').value).toBe('argon');
  });

  it('changes the model and the effort of a row', async () => {
    const { picker, root, lists } = mount({ primary: 'claude-code', engines: [ASTRA] });
    const options: ModelOption[] = [
      { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: null },
      { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', efforts: ['low', 'medium'], defaultEffort: null },
    ];
    await lists.answer('codex', { models: ['gpt-6-astra', 'gpt-5.6-luna'], options, families: ['astra', 'luna'] });
    expect(labels(field(row(root, 0), 'Model'))).toEqual(['CLI default', 'GPT Astra (latest)', 'GPT Luna (latest)', 'gpt-6-astra', 'gpt-5.6-luna', 'Other model…']);
    expect([...field(row(root, 0), 'Effort').options].map((o) => o.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh']);

    choose(field(row(root, 0), 'Effort'), 'xhigh');
    expect(picker.value()).toEqual([{ provider: 'codex', model: 'astra', effort: 'xhigh' }]);
    // The model that takes no such level puts the effort back on the CLI default.
    choose(field(row(root, 0), 'Model'), 'gpt-5.6-luna');
    expect(picker.value()).toEqual([{ provider: 'codex', model: 'gpt-5.6-luna', effort: null }]);
    choose(field(row(root, 0), 'Model'), '');
    expect(picker.value()).toEqual([{ provider: 'codex', model: null, effort: null }]);
  });

  it('puts a level the CLI\'s list says the model does not take back on the CLI default', async () => {
    const { picker, root, lists } = mount({ primary: 'claude-code', engines: [{ provider: 'codex', model: 'gpt-5.6-luna', effort: 'xhigh' }] });
    // Until the list arrives, the saved level stays on offer.
    expect(field(row(root, 0), 'Effort').value).toBe('xhigh');
    await lists.answer('codex', { models: ['gpt-5.6-luna'], options: [{ id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', efforts: ['low', 'medium'], defaultEffort: null }] });
    expect(field(row(root, 0), 'Effort').value).toBe('');
    expect(picker.value()).toEqual([{ provider: 'codex', model: 'gpt-5.6-luna', effort: null }]);
  });

  it('shows a family the runtime lists that the built-in list does not know', async () => {
    const { root, lists } = mount({ primary: 'claude-code', engines: [{ provider: 'codex', model: 'ember', effort: null }] });
    expect(field(row(root, 0), 'Model').value).toBe('__custom');
    await lists.answer('codex', { models: ['gpt-7-ember'], families: ['astra', 'ember'] });
    expect(field(row(root, 0), 'Model').selectedOptions[0]!.textContent).toBe('GPT Ember (latest)');
  });

  it('takes a model of the person\'s own, and keeps it when the list arrives', async () => {
    const { picker, root, lists } = mount({ primary: 'claude-code', engines: [ASTRA] });
    document.body.append(root);
    choose(field(row(root, 0), 'Model'), '__custom');
    const name = row(root, 0).querySelector('input[aria-label="Fallback model name"]') as HTMLInputElement;
    expect(name.hidden).toBe(false);
    name.value = 'gpt-5.5';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    expect(picker.value()).toEqual([{ provider: 'codex', model: 'gpt-5.5', effort: 'high' }]);

    await lists.answer('codex', { models: ['gpt-6-astra'], families: ['astra'] });
    expect(field(row(root, 0), 'Model').value).toBe('__custom');
    expect(name.value).toBe('gpt-5.5');
    expect(picker.value()[0]!.model).toBe('gpt-5.5');
    root.remove();
  });

  it('opens a saved model the list does not know as a name of the person\'s own', () => {
    const { picker, root } = mount({ primary: 'claude-code', engines: [{ provider: 'codex', model: 'gpt-5.5', effort: null }] });
    expect(field(row(root, 0), 'Model').value).toBe('__custom');
    expect((row(root, 0).querySelector('input[aria-label="Fallback model name"]') as HTMLInputElement).value).toBe('gpt-5.5');
    expect(picker.value()).toEqual([{ provider: 'codex', model: 'gpt-5.5', effort: null }]);
  });

  it('gives back copies, so a caller cannot change the chain', () => {
    const initial = [{ ...ASTRA }];
    const { picker } = mount({ primary: 'claude-code', engines: initial });
    picker.value()[0]!.model = 'changed';
    initial[0]!.effort = 'low';
    expect(picker.value()).toEqual([ASTRA]);
  });
});
