/**
 * The CLIs an agent continues on when its own is missing, signed out or out of quota: an ordered
 * list of engines, each a CLI with a model (a "latest" family or a model id) and an effort level.
 * The agent's own CLI and model stay in the model picker; this is what follows them.
 */
import { m } from '@orqestria/i18n';
import type { Engine, ProviderModels } from '../src/client/api';
import { h, icon } from '../src/dom';
import { CUSTOM_MODEL, DEFAULT_FAMILY, effortLabel, effortLevels, fillModelSelect, modelChoices, PROVIDER_LABEL } from './modelPicker';

type Provider = Engine['provider'];

const PROVIDERS: Provider[] = ['claude-code', 'codex', 'antigravity'];

/**
 * What a CLI runs when an agent names nothing else for it: the runtime's DEFAULT_ENGINE
 * (packages/server/src/engines.ts), whose order is also the order of the default fallbacks.
 */
export const DEFAULT_ENGINE: Record<Provider, Engine> = {
  'claude-code': { provider: 'claude-code', model: DEFAULT_FAMILY['claude-code'], effort: 'high' },
  codex: { provider: 'codex', model: DEFAULT_FAMILY.codex, effort: 'high' },
  antigravity: { provider: 'antigravity', model: DEFAULT_FAMILY.antigravity, effort: 'high' },
};

/** The fallbacks a new agent gets from the runtime: the default engine of every other CLI. */
export function defaultFallbackEngines(primary: Provider): Engine[] {
  return PROVIDERS.filter((provider) => provider !== primary).map((provider) => ({ ...DEFAULT_ENGINE[provider] }));
}

const sameEngine = (a: Engine, b: Engine) => a.provider === b.provider && a.model === b.model && a.effort === b.effort;

export interface EngineChainPicker {
  /** The Fallback CLIs field: one row per engine, and the button that adds one. */
  element: HTMLElement;
  /**
   * The agent's own CLI changed. A chain that is still the default one of the previous CLI (the
   * person has not touched it) becomes the default one of the new CLI; any other chain stays as it
   * is, rows on the new CLI included (the person may want them). The new CLI is not offered as the
   * next fallback.
   */
  setPrimary(provider: Provider): void;
  value(): Engine[];
}

export interface EngineChainOptions {
  /** The models a CLI offers, read from the CLI by the runtime (`client.providerModels`). */
  loadModels: (provider: Provider) => Promise<ProviderModels>;
}

/** A row of the chain: its engine, and whether the person is typing a model of their own into it. */
interface Row {
  engine: Engine;
  typing: boolean;
}

export function createEngineChain(initial: { primary: Provider; engines: Engine[] }, options: EngineChainOptions): EngineChainPicker {
  let primary = initial.primary;
  const rows: Row[] = initial.engines.map((engine) => ({ engine: { ...engine }, typing: false }));
  /** Lists loaded from the runtime; a CLI without one uses the built-in lists of the model picker. */
  const loaded = new Map<Provider, ProviderModels>();
  /** Brings the fields of every row up to date with the lists loaded since. */
  let refreshers: Array<() => void> = [];

  const list = h('ol', { class: 'engine-chain' });
  const addButton = h('button', { type: 'button', class: 'cai-button cai-button--small engine-chain__add' }, icon('bx-plus'), m.team_engine_add());
  const element = h('div', { class: 'engine-chain-field' }, list, addButton);

  const levelsOf = (engine: Engine) => effortLevels(engine.provider, engine.model ?? '', loaded.get(engine.provider));
  /** The first CLI that is not the agent's own and not in the chain yet. */
  const nextCli = () => PROVIDERS.find((provider) => provider !== primary && !rows.some((row) => row.engine.provider === provider));
  const updateAddButton = () => {
    addButton.disabled = nextCli() === undefined;
  };

  const moveLabel = (provider: Provider, way: 'earlier' | 'later') => (way === 'earlier' ? m.team_engine_move_earlier({ cli: PROVIDER_LABEL[provider] }) : m.team_engine_move_later({ cli: PROVIDER_LABEL[provider] }));

  const buildRow = (row: Row, index: number): HTMLElement => {
    const cliSelect = h('select', { 'aria-label': m.team_engine_cli() }, ...PROVIDERS.map((provider) => h('option', { value: provider }, PROVIDER_LABEL[provider])));
    const modelSelect = h('select', { 'aria-label': m.team_engine_model() });
    const modelName = h('input', { 'aria-label': m.team_model_fallback_name(), maxlength: 120, autocomplete: 'off', spellcheck: 'false', hidden: true });
    const effortSelect = h('select', { 'aria-label': m.team_effort() });

    /** `fit` puts a level the model does not take back on the CLI default. */
    const renderEffort = (fit: boolean) => {
      const { engine } = row;
      const offered = levelsOf(engine);
      if (fit && engine.effort && offered && !offered.includes(engine.effort)) engine.effort = null;
      // Until the CLI's list arrives, a saved level stays on offer.
      const shown = offered ?? (engine.effort ? [engine.effort] : []);
      effortSelect.replaceChildren(
        h('option', { value: '' }, m.team_model_cli_default()),
        ...shown.map((level) => h('option', { value: level }, effortLabel(level))),
      );
      effortSelect.value = engine.effort ?? '';
    };
    const renderModel = () => {
      const { engine } = row;
      const models = loaded.get(engine.provider);
      const custom = fillModelSelect(modelSelect, engine.provider, models, engine.model ?? '', row.typing);
      modelName.hidden = !custom;
      // A name still being typed is left alone: setting it again would move the cursor.
      const name = custom ? engine.model ?? '' : '';
      if (modelName.value.trim() !== name) modelName.value = name;
      const choices = modelChoices(engine.provider, models);
      modelName.placeholder = m.team_model_id_placeholder({ example: choices.models[0] ?? choices.families[0] ?? '' });
    };
    const refresh = () => {
      cliSelect.value = row.engine.provider;
      renderModel();
      renderEffort(true);
    };
    refreshers.push(refresh);

    cliSelect.addEventListener('change', () => {
      // Another CLI takes none of the old model: it starts on its own default engine.
      row.engine = { ...DEFAULT_ENGINE[cliSelect.value as Provider] };
      row.typing = false;
      renderRows(index);
    });
    modelSelect.addEventListener('change', () => {
      row.typing = modelSelect.value === CUSTOM_MODEL;
      row.engine.model = row.typing ? modelName.value.trim() || null : modelSelect.value || null;
      refresh();
      if (row.typing) modelName.focus();
    });
    modelName.addEventListener('input', () => {
      row.engine.model = modelName.value.trim() || null;
      // A name still being typed matches no model yet: the levels follow it, the saved level stays.
      renderEffort(false);
    });
    effortSelect.addEventListener('change', () => {
      row.engine.effort = effortSelect.value || null;
    });

    const moveButton = (way: 'earlier' | 'later') => {
      const to = way === 'earlier' ? index - 1 : index + 1;
      const button = h('button', { type: 'button', class: 'model-chain__action', 'aria-label': moveLabel(row.engine.provider, way), disabled: to < 0 || to >= rows.length },
        icon(way === 'earlier' ? 'bx-chevron-up' : 'bx-chevron-down'));
      button.addEventListener('click', () => {
        rows.splice(index, 1);
        rows.splice(to, 0, row);
        renderRows(to, way);
      });
      return button;
    };
    const removeButton = h('button', { type: 'button', class: 'model-chain__action', 'aria-label': m.team_engine_remove({ cli: PROVIDER_LABEL[row.engine.provider] }) }, icon('bx-x'));
    removeButton.addEventListener('click', () => {
      rows.splice(index, 1);
      // The keyboard stays in the list, on the row that took its place.
      renderRows(rows.length ? Math.min(index, rows.length - 1) : undefined);
      if (!rows.length) addButton.focus();
    });

    refresh();
    return h('li', { class: 'engine-chain__row' },
      h('span', { class: 'model-chain__pos', 'aria-hidden': 'true' }, String(index + 1)),
      h('div', { class: 'engine-chain__fields' },
        cliSelect,
        h('span', { class: 'engine-chain__model' }, modelSelect, modelName),
        effortSelect),
      moveButton('earlier'), moveButton('later'), removeButton);
  };

  /**
   * Rebuilds the rows. `focus` keeps the keyboard where it was: on a moved row's button (the
   * rebuild replaces it), or on the first field of a new or changed row.
   */
  const renderRows = (focus?: number, moved?: 'earlier' | 'later') => {
    refreshers = [];
    list.replaceChildren(...rows.map((row, index) => buildRow(row, index)));
    list.hidden = rows.length === 0;
    updateAddButton();
    const row = focus === undefined ? undefined : list.children[focus];
    if (!row) return;
    if (!moved) {
      row.querySelector('select')?.focus();
      return;
    }
    const buttons = [...row.querySelectorAll('button')];
    const label = (way: 'earlier' | 'later') => moveLabel(rows[focus!]!.engine.provider, way);
    const same = buttons.find((b) => b.getAttribute('aria-label') === label(moved));
    (same && !same.disabled ? same : buttons.find((b) => b.getAttribute('aria-label') === label(moved === 'earlier' ? 'later' : 'earlier')))?.focus();
  };

  addButton.addEventListener('click', () => {
    const provider = nextCli();
    if (!provider) return;
    rows.push({ engine: { ...DEFAULT_ENGINE[provider] }, typing: false });
    renderRows(rows.length - 1);
  });

  renderRows();
  // Every CLI's list, so a row shows the models and levels its CLI really offers.
  for (const provider of PROVIDERS) {
    options.loadModels(provider).then((models) => {
      loaded.set(provider, models);
      for (const refresh of refreshers) refresh();
    }, () => {
      // Keep the built-in lists: the picker works without the runtime's.
    });
  }

  return {
    element,
    setPrimary(next) {
      const defaults = defaultFallbackEngines(primary);
      const untouched = rows.length === defaults.length && rows.every(({ engine }, i) => sameEngine(engine, defaults[i]!));
      primary = next;
      if (!untouched) {
        updateAddButton();
        return;
      }
      rows.splice(0, rows.length, ...defaultFallbackEngines(next).map((engine) => ({ engine, typing: false })));
      renderRows();
    },
    value: () => rows.map(({ engine }) => {
      // A level its model does not take (a name still being typed, say) is not sent.
      const offered = levelsOf(engine);
      return { ...engine, effort: engine.effort && (!offered || offered.includes(engine.effort)) ? engine.effort : null };
    }),
  };
}
