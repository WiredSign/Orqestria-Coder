/**
 * Preferred model, effort level and fallback chain of an agent. Every model of the chosen CLI is a
 * plain choice: a datalist only offers entries that match what the field already holds, so a
 * filled-in model hid all the others. The "latest" families (Opus, GPT Astra, Gemini Argon) come
 * first: they follow new versions by themselves. Custom names stay possible for models the list
 * does not know yet. The effort offers the levels the preferred model or family takes; Antigravity
 * takes the level beside a family or a version, and none for a model that has it in its name.
 */
import { m } from '@orqestria/i18n';
import type { AgentInput, ModelOption, ModelSelection, ModelSelectionDecision, LeadAllocationResult, ProviderHealth, ProviderModels } from '../src/client/api';
import { h, icon } from '../src/dom';

type Provider = AgentInput['provider'];

export function modelSelectionLabel(mode: ModelSelection | null | undefined): string {
  switch (mode) {
    case 'auto': return m.model_selection_auto();
    case 'light': return m.model_selection_light();
    case 'balanced': return m.model_selection_balanced();
    case 'strong': return m.model_selection_strong();
    case 'manual': return m.model_selection_manual();
    default: return m.model_selection_legacy();
  }
}

export function modelDecisionText(decision: ModelSelectionDecision, leadName?: string): string {
  const reasons = {
    project_lead_choice: m.model_selection_reason_project_lead_choice,
    simple_task: m.model_selection_reason_simple_task,
    development_task: m.model_selection_reason_development_task,
    critical_task: m.model_selection_reason_critical_task,
    complex_context: m.model_selection_reason_complex_context,
    verified_failure: m.model_selection_reason_verified_failure,
    replanning: m.model_selection_reason_replanning,
    manual_tier: m.model_selection_reason_manual_tier,
    manual_model: m.model_selection_reason_manual_model,
    workflow_choice: m.model_selection_reason_workflow_choice,
    work_item_choice: m.model_selection_reason_work_item_choice,
    frugal_plan: m.model_selection_reason_frugal_plan,
  };
  if (decision.source === 'project_lead' && decision.leadAllocation) {
    const allocation = decision.leadAllocation;
    const choice = allocation.phases?.[allocation.phase] ?? allocation.default;
    return m.model_selection_lead_decision({ lead: leadName ?? allocation.leadAgentId ?? 'Cortex', model: decision.model ?? m.team_cli_default_model(), reason: choice?.reason ?? reasons[decision.reason]() }); // i18n-ignore: Cortex is the product agent name
  }
  return m.model_selection_decision({ tier: modelSelectionLabel(decision.tier ?? 'manual'), model: decision.model ?? m.team_cli_default_model(), reason: reasons[decision.reason]() });
}

/** Dispatch arguments and provider-reported identity are separate evidence. */
export function renderLeadAllocationResult(result: LeadAllocationResult, agent: string): HTMLElement {
  const outcomes = {
    selected: m.model_selection_allocation_selected, not_eligible: m.model_selection_allocation_not_eligible,
    stale_mandate_or_work: m.model_selection_allocation_stale, verified_quality_escalation: m.model_selection_allocation_quality,
    provider_not_in_engine_chain: m.model_selection_allocation_provider, provider_fallback: m.model_selection_allocation_fallback,
    candidate_rejected: m.model_selection_allocation_rejected,
  };
  const choice = (value: {provider: string; model: string | null; effort: string | null}) => [value.provider, value.model ?? m.team_cli_default_model(), value.effort].filter(Boolean).join(' · ');
  return h('details', { class: 'attempt__outcome' },
    h('summary', {}, m.model_selection_allocation_summary({ agent, outcome: outcomes[result.outcome]() })),
    h('p', {}, result.requested.reason),
    h('p', {}, m.model_selection_allocation_requested({ value: choice(result.requested) })),
    h('p', {}, m.model_selection_allocation_dispatched({ value: result.dispatched ? choice(result.dispatched) : m.model_selection_allocation_none() })),
    h('p', {}, m.model_selection_allocation_reported({ value: result.reportedModel ?? m.project_lead_unknown() })),
    h('p', {}, m.model_selection_allocation_evidence({ value: result.requested.evidence.join('; ') })));
}

/** The value of the "Other model…" choice of a model select. */
export const CUSTOM_MODEL = '__custom';

/**
 * Models seen in each CLI's own catalog on 2026-10-16 (`codex debug models`, `agy models`): shown
 * until the runtime's live list arrives, and when it cannot be loaded.
 */
export const MODEL_SUGGESTIONS: Record<Provider, string[]> = {
  'claude-code': ['haiku', 'sonnet', 'opus', 'fable'],
  codex: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra'],
  antigravity: ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high', 'gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high'],
};

/**
 * The "latest" families each CLI offered on 2026-10-21, shown until the runtime's list arrives and
 * when it cannot be loaded. A family is a model name without a version: the CLI (Claude Code) or
 * the runtime (Codex, Antigravity) takes the newest version of it when a run starts.
 */
const FAMILY_SUGGESTIONS: Record<Provider, string[]> = {
  'claude-code': ['fable', 'opus', 'sonnet', 'haiku'],
  codex: ['astra', 'sol', 'luna', 'terra'],
  antigravity: ['argon', 'flash'],
};

/**
 * The family each CLI runs by default, the model of the runtime's DEFAULT_ENGINE
 * (packages/server/src/engines.ts). A CLI switch puts it in place of a model the new CLI does not
 * run: the CLI's own config may name a model the account cannot use.
 */
export const DEFAULT_FAMILY: Record<Provider, string> = { 'claude-code': 'opus', codex: 'astra', antigravity: 'argon' };

export const PROVIDER_LABEL: Record<Provider, string> = { 'claude-code': 'Claude Code', codex: 'Codex CLI', antigravity: 'Antigravity' };

/** What a family's name follows in the product's name: GPT Astra, Gemini Argon. */
const FAMILY_PREFIX: Record<Provider, string> = { 'claude-code': '', codex: 'GPT ', antigravity: 'Gemini ' }; // i18n-ignore: product names

/** "Opus (latest)", "GPT Astra (latest)", "Gemini Argon (latest)": the family as people pick it. */
export function familyLabel(provider: Provider, family: string): string {
  return m.team_model_latest({ name: familyName(provider, family) });
}

/** The family's product name alone: GPT Astra. */
function familyName(provider: Provider, family: string): string {
  return `${FAMILY_PREFIX[provider]}${family.charAt(0).toUpperCase()}${family.slice(1)}`;
}

/** A family is one lowercase word (`opus`, `astra`); a model id carries a version or a dash. */
const isFamily = (model: string) => /^[a-z]+$/.test(model);

/** A model or family by its name, without saying it is the latest one: for one the CLI does not offer. */
export function modelName(provider: Provider, model: string): string {
  return isFamily(model) ? familyName(provider, model) : model;
}

/** A model as people read it: a family by its label, a model id as it is, no model as the CLI's own choice. */
export function modelText(provider: Provider, model: string | null): string {
  if (!model) return m.team_cli_default_model();
  if (isFamily(model)) return familyLabel(provider, model);
  // Antigravity's family with its level (`flash-high`): the newest version at that level.
  const leveled = provider === 'antigravity' ? /^([a-z]+)-([a-z]+)$/.exec(model) : null;
  return leveled && EFFORT_LABEL[leveled[2]!] ? `${familyLabel(provider, leveled[1]!)} · ${effortLabel(leveled[2]!)}` : model;
}

/** Compact name of the configured model, independent of its selection mode. */
export function agentModelButtonLabel(agent: { provider: string; preferredModel?: string | null; modelSelection?: ModelSelection | null }): string {
  const model = agent.preferredModel;
  if (!model) return m.hub_model_title();
  const provider = agent.provider as Provider;
  const family = isFamily(model) ? model : familyOf(provider, model)?.family.replace(/-(?:minimal|low|medium|high|xhigh|max|ultra)$/, '');
  if (!family || !FAMILY_SUGGESTIONS[provider]?.includes(family)) return model;
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  return provider === 'antigravity' ? `Gemini ${name}` : name; // i18n-ignore: product names
}

/** The families of a CLI and its other models, from the runtime's list or the built-in one. */
export function modelChoices(provider: Provider, list?: Pick<ProviderModels, 'models' | 'families'>): { families: string[]; models: string[] } {
  const families = list?.families ?? FAMILY_SUGGESTIONS[provider];
  const models = list?.models.length ? list.models : MODEL_SUGGESTIONS[provider];
  // Claude Code's aliases are both: a family name is listed once, as the family.
  return { families, models: models.filter((id) => !families.includes(id)) };
}

/**
 * Fills a model select: the CLI default, the families, the models and "Other model…", and selects
 * `selected`. True when that is none of them (or `custom` says the person is typing one in), so
 * the caller shows its name field.
 */
export function fillModelSelect(select: HTMLSelectElement, provider: Provider, list: Pick<ProviderModels, 'models' | 'families'> | undefined, selected: string, custom = false): boolean {
  const { families, models } = modelChoices(provider, list);
  select.replaceChildren(
    h('option', { value: '' }, m.team_model_cli_default()),
    ...families.map((family) => h('option', { value: family }, familyLabel(provider, family))),
    ...models.map((id) => h('option', { value: id }, id)),
    h('option', { value: CUSTOM_MODEL }, m.team_model_other()),
  );
  const own = custom || (selected !== '' && !families.includes(selected) && !models.includes(selected));
  select.value = own ? CUSTOM_MODEL : selected;
  return own;
}

/** A model id as its family and version: `gpt-6-astra` is astra 6, `gemini-3.8-flash` flash 3.8, `claude-opus-5-5` opus 5.5. */
function familyOf(provider: Provider, id: string): { family: string; version: string } | null {
  if (provider === 'claude-code') {
    const found = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(id);
    return found ? { family: found[1]!, version: found[2]!.replace(/-/g, '.') } : null;
  }
  const found = (provider === 'codex' ? /^gpt-(\d+(?:\.\d+)*)-(.+)$/ : /^gemini-(\d+(?:\.\d+)*)-(.+)$/).exec(id);
  return found ? { family: found[2]!, version: found[1]! } : null;
}

/** Dotted versions compare by their numbers: 10 is above 9.5, 6 above 5.6. */
function isNewer(version: string, than: string): boolean {
  const left = version.split('.').map(Number);
  const right = than.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff > 0;
  }
  return false;
}

/** The newest listed version of a family; undefined when the list has none. */
function newestOfFamily(provider: Provider, family: string, options: ModelOption[]): ModelOption | undefined {
  let best: { option: ModelOption; version: string } | undefined;
  for (const option of options) {
    const parsed = familyOf(provider, option.id);
    if (parsed?.family === family && (!best || isNewer(parsed.version, best.version))) best = { option, version: parsed.version };
  }
  return best?.option;
}

/**
 * The effort levels a model takes, from its CLI's list: the model's own, a family's newest
 * version's, or for a model the list does not show (the CLI default among them) every level the
 * CLI's models take. Antigravity puts the level into the model name, so a model it lists with the
 * level in its name, and the CLI default, take none. Null until the list says, or when it has no
 * levels to say.
 */
export function effortLevels(provider: Provider, model: string, list: Pick<ProviderModels, 'options'> | undefined): string[] | null {
  const options = list?.options;
  if (!options?.length) return null;
  const option = options.find((o) => o.id === model) ?? (model ? newestOfFamily(provider, model, options) : undefined);
  if (option) return option.efforts;
  return provider === 'antigravity' ? [] : [...new Set(options.flatMap((o) => o.efforts))];
}

const EFFORT_LABEL: Record<string, () => string> = {
  minimal: m.hub_effort_minimal, low: m.hub_effort_low, medium: m.hub_effort_medium, high: m.hub_effort_high, xhigh: m.hub_effort_xhigh, max: m.hub_effort_max, ultra: m.hub_effort_ultra,
};
/** An effort level as people read it; a level Orqestria does not know yet shows as the CLI names it. */
export function effortLabel(level: string): string {
  return EFFORT_LABEL[level]?.() ?? level.charAt(0).toUpperCase() + level.slice(1);
}

export interface ModelPicker {
  selection: HTMLElement;
  /** The Preferred model field. */
  preferred: HTMLElement;
  /** The Effort field: the levels the preferred model or family takes; hidden for a model that takes none. */
  effort: HTMLElement;
  /** The Fallback models field: an ordered chain. */
  fallback: HTMLElement;
  /** Says which models (and effort level) a CLI or model switch cleared; belongs under the CLI select. */
  note: HTMLElement;
  setProvider(provider: Provider): void;
  value(): { preferredModel: string | null; fallbackModels: string[]; preferredEffort: string | null; modelSelection?: ModelSelection | null };
  problem(): string | null;
}

export interface ModelPickerOptions {
  adaptive?: boolean;
  compact?: boolean;
  loadHealth?: () => Promise<ProviderHealth[]>;
  /** The models a CLI offers, read from the CLI by the runtime (`client.providerModels`). */
  loadModels?: (provider: Provider) => Promise<ProviderModels>;
}

export function createModelPicker(
  initial: { provider: Provider; preferredModel: string | null; fallbackModels: string[]; preferredEffort?: string | null; modelSelection?: ModelSelection | null },
  options: ModelPickerOptions = {},
): ModelPicker {
  let provider = initial.provider;
  let preferred = initial.preferredModel ?? '';
  let fallbacks = initial.fallbackModels.filter((model) => model !== preferred);
  /** '' is the CLI's default level. */
  let effort = initial.preferredEffort ?? '';
  let selection = initial.modelSelection ?? null;
  /** Choices made for another CLI in this dialog, restored when the person switches back. */
  const remembered = new Map<Provider, { preferred: string; fallbacks: string[]; effort: string }>();
  /** Lists loaded from the runtime; a CLI without one uses MODEL_SUGGESTIONS. */
  const loaded = new Map<Provider, ProviderModels>();
  let health: ProviderHealth[] = [];
  const listFor = (p: Provider) => {
    const list = loaded.get(p);
    return list?.models.length ? list.models : MODEL_SUGGESTIONS[p];
  };
  const known = () => listFor(provider);
  /** Whether a CLI offers the model, as a family or as a model of its list. */
  const offers = (p: Provider, model: string) => listFor(p).includes(model) || modelChoices(p, loaded.get(p)).families.includes(model);

  const preferredSelect = h('select', { 'aria-label': m.team_model_preferred() });
  const preferredName = h('input', { 'aria-label': m.team_model_preferred_name(), maxlength: 120, autocomplete: 'off', spellcheck: 'false' });
  const source = h('span', { class: 'cai-field__hint model-source' });
  const preferredHint = h('span', { class: 'cai-field__hint' }, m.team_model_preferred_hint());
  const preferredField = h('label', { class: 'cai-field' }, m.team_model_preferred(),
    h('span', { class: 'model-pick' }, preferredSelect, preferredName),
    preferredHint,
    source);
  const selectionSelect = h('select', { 'aria-label': m.model_selection_label() },
    ...(selection === null ? [h('option', { value: '' }, m.model_selection_legacy())] : []),
    ...(['auto', 'light', 'balanced', 'strong', 'manual'] as const).map(mode => h('option', { value: mode }, modelSelectionLabel(mode))));
  selectionSelect.value = selection ?? '';
  const selectionHint = h('span', { class: 'cai-field__hint' });
  const selectionField = h('label', { class: 'cai-field model-selection', hidden: !options.adaptive }, m.model_selection_label(), selectionSelect, selectionHint);
  const strict = () => Boolean(options.adaptive && selection !== null);

  const chainList = h('ol', { class: 'model-chain' });
  const addSelect = h('select', { 'aria-label': m.team_model_add_fallback_label() });
  const addName = h('input', { 'aria-label': m.team_model_fallback_name(), maxlength: 120, autocomplete: 'off', spellcheck: 'false', hidden: true });
  const addButton = h('button', { type: 'button', class: 'cai-button cai-button--small', 'aria-label': m.team_model_add_fallback() }, icon('bx-plus'), m.common_add());
  const headingId = `fallback-${Math.random().toString(36).slice(2)}`;
  const fallbackField = h('div', { class: 'cai-field model-fallback', role: 'group', 'aria-labelledby': headingId },
    h('span', { id: headingId }, m.team_model_fallbacks()),
    chainList,
    h('span', { class: 'model-pick' }, addSelect, addName, addButton),
    h('span', { class: 'cai-field__hint' }, m.team_model_fallbacks_hint()));

  const effortSelect = h('select', { 'aria-label': m.team_effort() });
  const effortField = h('div', { class: 'cai-field model-effort' }, m.team_effort(),
    effortSelect,
    h('span', { class: 'cai-field__hint' }, m.team_effort_hint()));

  const effortValue = h('output', { class: 'model-effort__value', 'aria-live': 'polite' });
  const effortRange = h('input', { type: 'range', min: '0', step: '1', 'aria-label': m.team_effort(), class: 'model-effort__range' });
  const effortReset = h('button', { type: 'button', class: 'model-effort__reset', 'aria-label': m.team_effort_reset(), title: m.team_effort_reset() }, icon('bx-reset'));
  const effortDots = h('div', { class: 'model-effort__dots', 'aria-hidden': 'true' });
  if (options.compact) {
    effortField.classList.add('model-effort--compact');
    effortField.replaceChildren(h('div', { class: 'model-effort__head' }, effortValue, effortReset),
      h('div', { class: 'model-effort__track' }, effortRange, effortDots));
    const details = h('details', { class: 'model-details' }, h('summary', {}, m.team_model_details()), preferredHint, source);
    preferredField.append(details);
  }

  const note = h('p', { class: 'cai-field__hint model-note', role: 'status', hidden: true });
  /** Adds a sentence to what the note already says. */
  const tell = (text: string) => {
    note.textContent = note.hidden ? text : `${note.textContent} ${text}`;
    note.hidden = false;
  };

  const levels = () => effortLevels(provider, preferred, loaded.get(provider));

  const renderEffort = () => {
    const offered = levels();
    effortField.hidden = offered?.length === 0;
    // Until the CLI's list arrives, a saved level stays on offer.
    const shown = offered ?? (effort ? [effort] : []);
    effortSelect.replaceChildren(
      h('option', { value: '' }, m.team_model_cli_default()),
      ...shown.map((level) => h('option', { value: level }, effortLabel(level))),
    );
    effortSelect.value = effort;
    const steps = ['', ...shown];
    const position = Math.max(0, steps.indexOf(effort));
    effortRange.max = String(steps.length - 1);
    effortRange.value = String(position);
    effortRange.disabled = steps.length < 2;
    const label = effort ? effortLabel(effort) : m.team_model_cli_default();
    effortRange.setAttribute('aria-valuetext', label);
    effortValue.textContent = label;
    effortRange.style.setProperty('--effort-position', `${steps.length > 1 ? position / (steps.length - 1) * 100 : 0}%`);
    effortDots.replaceChildren(...steps.map(() => h('span')));
    effortReset.disabled = !effort;
    if (options.adaptive && selection !== null && selection !== 'manual') effortField.hidden = true;
  };

  /** Drops a level the preferred model does not take, and says so. */
  const fitEffort = () => {
    const offered = levels();
    if (!effort || !offered || offered.includes(effort)) return;
    tell(m.team_effort_cleared({ model: preferred ? modelText(provider, preferred) : PROVIDER_LABEL[provider], effort: effortLabel(effort) }));
    effort = '';
  };

  /** `keepTyping` leaves an "Other model…" name alone while the person is still filling it in. */
  const renderPreferred = (keepTyping = false) => {
    preferredHint.hidden = strict();
    if (strict()) {
      const list = loaded.get(provider);
      const connected = !options.loadHealth || health.some(entry => entry.provider === provider && entry.installed && entry.auth.state === 'logged_in');
      const verified = list?.source === 'live' && connected ? list.models : [];
      preferredSelect.replaceChildren(h('option', { value: '' }, m.model_selection_choose()),
        ...[...new Set([...verified, ...(preferred ? [preferred] : [])])].map(id => h('option', { value: id }, id)));
      preferredSelect.value = preferred;
      preferredName.hidden = true;
      source.textContent = preferred && !verified.includes(preferred)
        ? [m.model_selection_unverified({ model: preferred }), provider === 'claude-code' && list?.source !== 'live' ? m.model_selection_claude_catalog() : null].filter(Boolean).join(' ')
        : list?.source === 'live' && connected ? m.team_model_source_live_cli() : provider === 'claude-code' ? m.model_selection_claude_catalog() : m.model_selection_catalog_unavailable();
      return;
    }
    const typing = keepTyping && !preferredName.hidden && (preferred === '' || document.activeElement === preferredName);
    const custom = fillModelSelect(preferredSelect, provider, loaded.get(provider), preferred, typing);
    preferredName.hidden = !custom;
    preferredName.value = custom ? preferred : '';
    preferredName.placeholder = m.team_model_id_placeholder({ example: known()[0] ?? '' });
    const list = loaded.get(provider);
    source.textContent = list?.source === 'live' && list.models.length
      ? (list.command != null ? m.team_model_source_live({ command: list.command }) : m.team_model_source_live_cli())
      : provider === 'claude-code' ? m.team_model_claude_builtin() : (list?.reason ? m.team_model_source_builtin_reason({ reason: list.reason }) : m.team_model_source_builtin());
  };

  const updateAddButton = () => {
    addButton.disabled = addSelect.value === CUSTOM_MODEL ? !addName.value.trim() : !addSelect.value;
  };

  const moveLabel = (model: string, way: 'earlier' | 'later') => (way === 'earlier' ? m.team_model_move_earlier({ model }) : m.team_model_move_later({ model }));

  /** `moved` keeps the keyboard on a moved row's button, which the rebuild replaces. */
  const renderChain = (moved?: { model: string; way: 'earlier' | 'later' }) => {
    const rows = fallbacks.map((model, i) => {
      const move = (way: 'earlier' | 'later') => {
        const to = way === 'earlier' ? i - 1 : i + 1;
        const b = h('button', { type: 'button', class: 'model-chain__action', 'aria-label': moveLabel(model, way), disabled: to < 0 || to >= fallbacks.length },
          icon(way === 'earlier' ? 'bx-chevron-up' : 'bx-chevron-down'));
        b.addEventListener('click', () => {
          const next = [...fallbacks];
          next.splice(i, 1);
          next.splice(to, 0, model);
          fallbacks = next;
          renderChain({ model, way });
        });
        return b;
      };
      const remove = h('button', { type: 'button', class: 'model-chain__action', 'aria-label': m.team_model_remove({ model }) }, icon('bx-x'));
      remove.addEventListener('click', () => {
        fallbacks = fallbacks.filter((other) => other !== model);
        renderChain();
        addSelect.focus();
      });
      return h('li', { class: 'model-chain__row' },
        h('span', { class: 'model-chain__pos', 'aria-hidden': 'true' }, String(i + 1)),
        h('span', { class: 'model-chain__name' }, model),
        move('earlier'), move('later'), remove);
    });
    chainList.replaceChildren(...(rows.length ? rows : [h('li', { class: 'model-chain__empty' }, m.team_model_chain_empty())]));
    if (moved) {
      const button = (way: 'earlier' | 'later') => [...chainList.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === moveLabel(moved.model, way));
      const same = button(moved.way);
      (same && !same.disabled ? same : button(moved.way === 'earlier' ? 'later' : 'earlier'))?.focus();
    }

    renderAddChoices();
  };

  /** `keep` holds on to a model already picked in the add list, if the new list still has it. */
  const renderAddChoices = (keep = false) => {
    const picked = addSelect.value;
    const choices = known().filter((model) => model !== preferred && !fallbacks.includes(model));
    addSelect.replaceChildren(
      h('option', { value: '' }, m.team_model_choose()),
      ...choices.map((model) => h('option', { value: model }, model)),
      h('option', { value: CUSTOM_MODEL }, m.team_model_other()),
    );
    addSelect.value = keep && (picked === CUSTOM_MODEL || choices.includes(picked)) ? picked : '';
    if (addSelect.value !== CUSTOM_MODEL) {
      addName.hidden = true;
      addName.value = '';
    }
    addName.placeholder = m.team_model_id_placeholder({ example: known()[0] ?? '' });
    updateAddButton();
  };

  const load = (p: Provider) => {
    options.loadModels?.(p).then((list) => {
      loaded.set(p, list);
      if (p !== provider) return;
      renderPreferred(true);
      renderAddChoices(true);
      if (!options.adaptive || selection === null) fitEffort();
      renderEffort();
    }, () => {
      // Keep MODEL_SUGGESTIONS: the picker works without the runtime's list.
    });
  };

  const add = () => {
    const model = (addSelect.value === CUSTOM_MODEL ? addName.value : addSelect.value).trim();
    if (!model) return;
    if (model !== preferred && !fallbacks.includes(model)) fallbacks = [...fallbacks, model];
    renderChain();
    addSelect.focus();
  };

  preferredSelect.addEventListener('change', () => {
    if (preferredSelect.value === CUSTOM_MODEL) {
      preferredName.hidden = false;
      preferred = preferredName.value.trim();
      preferredName.focus();
    } else {
      preferredName.hidden = true;
      preferred = preferredSelect.value;
    }
    fallbacks = fallbacks.filter((model) => model !== preferred);
    note.hidden = true;
    fitEffort();
    renderEffort();
    renderChain();
  });
  preferredName.addEventListener('input', () => {
    preferred = preferredName.value.trim();
    // A name still being typed matches no model yet: the CLI's levels stay on offer.
    renderEffort();
  });
  effortRange.addEventListener('input', () => {
    effort = ['', ...(levels() ?? (effort ? [effort] : []))][Number(effortRange.value)] ?? '';
    renderEffort();
  });
  effortReset.addEventListener('click', () => { effort = ''; renderEffort(); });
  effortSelect.addEventListener('change', () => {
    effort = effortSelect.value;
  });
  addSelect.addEventListener('change', () => {
    addName.hidden = addSelect.value !== CUSTOM_MODEL;
    if (!addName.hidden) addName.focus();
    updateAddButton();
  });
  addName.addEventListener('input', updateAddButton);
  addName.addEventListener('keydown', (event) => {
    // Enter would submit the whole agent form.
    if (event.key !== 'Enter') return;
    event.preventDefault();
    add();
  });
  addButton.addEventListener('click', add);

  const renderSelection = () => {
    if (!options.adaptive) return;
    preferredField.hidden = selection !== null && selection !== 'manual';
    fallbackField.hidden = selection !== null;
    selectionHint.textContent = selection === 'auto' ? m.model_selection_hint_auto()
      : selection === 'manual' ? m.model_selection_hint_manual()
      : selection === null ? m.model_selection_hint_legacy() : m.model_selection_hint_tier();
    renderPreferred();
    renderEffort();
  };
  selectionSelect.addEventListener('change', () => {
    selection = (selectionSelect.value || null) as ModelSelection | null;
    renderSelection();
  });

  renderPreferred();
  renderEffort();
  renderChain();
  renderSelection();
  // Every CLI's list, so a CLI switch keeps the models the new CLI really offers.
  for (const p of Object.keys(MODEL_SUGGESTIONS) as Provider[]) load(p);
  if (options.loadHealth) void Promise.resolve().then(options.loadHealth).then(result => { health = result; renderPreferred(); }, () => { health = []; renderPreferred(); });

  return {
    selection: selectionField,
    preferred: preferredField,
    effort: effortField,
    fallback: fallbackField,
    note,
    problem: () => selection === 'manual' && !preferred ? m.model_selection_choose_required() : null,
    setProvider(next) {
      if (next === provider) return;
      const previous = provider;
      remembered.set(previous, { preferred, fallbacks: [...fallbacks], effort });
      provider = next;
      const restored = remembered.get(next);
      if (restored) {
        ({ preferred, fallbacks, effort } = restored);
        note.hidden = true;
      } else {
        const fits = (model: string) => offers(next, model);
        const dropped = [preferred, ...fallbacks].filter((model) => model && !fits(model));
        if (preferred && !fits(preferred)) preferred = [DEFAULT_FAMILY[next], ...modelChoices(next, loaded.get(next)).families].find(fits) ?? '';
        fallbacks = fallbacks.filter(fits);
        note.textContent = dropped.length ? m.team_model_cleared({ models: dropped.join(', '), cli: PROVIDER_LABEL[next], previous: PROVIDER_LABEL[previous] }) : '';
        note.hidden = !dropped.length;
        // The level stays where the new CLI's model takes it.
        fitEffort();
      }
      renderPreferred();
      renderEffort();
      renderChain();
    },
    value: () => {
      // A level the model does not take (a name still being typed, say) is not sent.
      const offered = levels();
      return {
        ...(options.adaptive ? { modelSelection: selection } : {}),
        preferredModel: preferred || null,
        fallbackModels: fallbacks.filter((model) => model !== preferred),
        preferredEffort: options.adaptive && selection !== null && selection !== 'manual' ? effort || null : effort && (!offered || offered.includes(effort)) ? effort : null,
      };
    },
  };
}
