import { getLocale, m } from '@orqestria/i18n';
import type { AllowanceId, Autonomy, OrqestriaClient, ProjectAgent, ProjectLeadInput, ProjectLeadView, ServerAgent } from '../src/client/api';
import { h } from '../src/dom';
import { phaseTitle } from '../src/phaseNames';
import { createAgentPicker } from '../src/agentPicker';
import { renderProjectRun } from './projectRun';

interface LeadSelector {
  element: HTMLElement;
  value(): ProjectLeadInput | undefined;
  prepare(): Promise<void>;
  exclude(ids: string[]): void;
  suggest(input: { agentId: string; instructions: string }): Promise<boolean>;
}
interface SelectorOptions {
  client?: OrqestriaClient;
  loadAgents?: () => Promise<ServerAgent[]>;
  agents?: ServerAgent[];
  initial?: ProjectLeadInput;
  /** Uses of the allowances in the last 7 days, shown under Full autonomy. */
  allowanceUses?: Partial<Record<AllowanceId, number>>;
  onChange?: () => void;
}

let nextPickerId = 0;

const AUTONOMY: Record<Autonomy, () => string> = {
  autonomous: () => m.hub_autonomy_autonomous_label(),
  auto: () => m.hub_autonomy_auto_label(),
  approval: () => m.hub_autonomy_approval_label(),
};

/** The owner's allowances (server workflow/allowances.ts), in the catalog's order: Full autonomy grants them all. */
export const ALLOWANCE_IDS: readonly AllowanceId[] = ['lead_swap_in_team', 'direction_decisions', 'worktree_cleanup', 'test_environment_access'];
const ALLOWANCE_LABEL: Record<AllowanceId, () => string> = {
  lead_swap_in_team: () => m.project_lead_allowance_lead_swap_in_team(),
  direction_decisions: () => m.project_lead_allowance_direction_decisions(),
  worktree_cleanup: () => m.project_lead_allowance_worktree_cleanup(),
  test_environment_access: () => m.project_lead_allowance_test_environment_access(),
};
/** The kind of step an allowance let through, as the hub note names it. */
export function allowanceLabel(id: AllowanceId): string { return ALLOWANCE_LABEL[id](); }

/** The dropdown's levels: Full autonomy is the Autonomous default with every allowance; the other levels grant none. */
type Level = Autonomy | 'full';
const LEVELS: readonly Level[] = ['full', 'autonomous', 'auto', 'approval'];
const LEVEL: Record<Level, () => string> = { full: () => m.project_lead_autonomy_full(), ...AUTONOMY };
/** What each level still asks the person (lead-decides-by-level design §3). */
const LEVEL_NOTE: Record<Level, () => string> = {
  full: () => m.project_lead_level_note_full(),
  autonomous: () => m.project_lead_level_note_autonomous(),
  auto: () => m.project_lead_level_note_auto(),
  approval: () => m.project_lead_level_note_approval(),
};
const levelOf = (input: Pick<ProjectLeadInput, 'autonomy' | 'allowances'>): Level =>
  input.autonomy === 'autonomous' && ALLOWANCE_IDS.every((id) => input.allowances?.includes(id)) ? 'full' : input.autonomy;

/** Reuses the task picker: one searchable lead, with explicit chip removal. */
export function createProjectLeadSelector(options: SelectorOptions): LeadSelector {
  let agents = options.agents ?? [];
  let ready = Boolean(options.initial || options.agents);
  let changed = false;
  let excluded: string[] = [];
  let loadError: unknown = null;
  let loading: Promise<void> = Promise.resolve();
  let value: ProjectLeadInput = options.initial ? { agentId: options.initial.agentId, autonomy: options.initial.autonomy, instructions: options.initial.instructions, allowances: levelOf(options.initial) === 'full' ? [...ALLOWANCE_IDS] : [] } : { agentId: null, autonomy: 'autonomous', instructions: m.srv_project_lead_default_instructions(), allowances: [] };
  const element = h('div', { class: 'project-lead__selector' });
  const pickerId = `project-lead-picker-${++nextPickerId}`;
  const signal = () => { changed = true; ready = true; options.onChange?.(); };
  const draw = () => {
    const autonomy = h('select', { 'data-lead-autonomy': '', 'aria-label': m.project_lead_autonomy() },
      ...LEVELS.map((level) => h('option', { value: level }, LEVEL[level]())));
    autonomy.value = levelOf(value);
    autonomy.disabled = !value.agentId;
    // Under every level one line: what it still asks the person; under Full also how often the allowances were used.
    const uses = Object.values(options.allowanceUses ?? {}).reduce((sum: number, count) => sum + (count ?? 0), 0);
    const levelNote = h('p', { class: 'project-lead__level-note' });
    const describe = (level: Level) => { levelNote.textContent = LEVEL_NOTE[level]() + (level === 'full' && uses ? ` ${m.project_lead_allowance_uses({ count: uses })}` : ''); };
    describe(autonomy.value as Level);
    autonomy.addEventListener('change', () => {
      const level = autonomy.value as Level;
      value.autonomy = level === 'full' ? 'autonomous' : level;
      value.allowances = level === 'full' ? [...ALLOWANCE_IDS] : [];
      describe(level);
      signal();
    });
    const choices = agents.filter((agent) => !excluded.includes(agent.id) && (agent.active !== false || agent.id === value.agentId));
    if (value.agentId && !choices.some((agent) => agent.id === value.agentId)) choices.push({
      id: value.agentId, name: m.project_lead_unavailable_agent(), role: m.project_lead_unavailable(),
      avatarUrl: null, provider: '', persona: {}, preferredModel: null, fallbackModels: [], active: false,
    });
    const picker = createAgentPicker({
      agents: choices, selected: value.agentId ? [value.agentId] : [], multiple: false, id: pickerId,
      emptyText: ready ? m.project_lead_off() : m.project_lead_loading(), addLabel: m.project_lead_choose(),
      unavailable: Object.fromEntries(choices.filter((agent) => agent.active === false).map((agent) => [agent.id, m.project_lead_unavailable()])),
      onChange: (ids) => {
        value.agentId = ids[0] ?? null;
        autonomy.disabled = !value.agentId;
        signal();
        queueMicrotask(() => picker.el.querySelector<HTMLButtonElement>('.skill-add-button')?.focus());
      },
    });
    picker.el.dataset.leadAgent = '';
    const trigger = picker.el.querySelector<HTMLButtonElement>('.skill-add-button')!;
    picker.el.querySelector<HTMLButtonElement>('.skill-picker__footer button')?.addEventListener('click', () => trigger.focus()); // i18n-ignore: CSS selector
    picker.el.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || trigger.getAttribute('aria-expanded') !== 'true') return;
      event.preventDefault();
      event.stopPropagation();
      picker.setOpen(false);
      trigger.focus();
    });
    element.replaceChildren(
      h('div', { class: 'project-lead__identity', role: 'group', 'aria-label': m.project_lead_agent() }, h('span', { class: 'project-lead__label' }, m.project_lead_agent()), picker.el),
      h('label', { class: 'cai-field project-lead__autonomy' }, m.project_lead_autonomy(), autonomy),
      levelNote);
  };
  draw();
  const loadAgents = options.loadAgents ?? (typeof options.client?.team === 'function' ? () => options.client!.team() : undefined);
  if (!options.initial && !options.agents && loadAgents) {
    loading = loadAgents().then((team) => {
      agents = team.filter((agent) => agent.active !== false);
      if (!changed) value.agentId = agents.find((agent) => agent.name === 'Orion' && !excluded.includes(agent.id))?.id ?? null; // i18n-ignore: existing agent name
      ready = true;
      draw();
    }).catch((error: unknown) => {
      loadError = error;
      element.append(h('p', { class: 'cai-error', role: 'alert' }, m.project_lead_load_failed({ error: error instanceof Error ? error.message : String(error) })));
    });
  }
  return { element, exclude: ids => { excluded = ids; if (value.agentId && ids.includes(value.agentId)) value.agentId = null; draw(); }, suggest: async input => { await loading; if (!changed && agents.some(a => a.id === input.agentId && a.active !== false && !excluded.includes(a.id))) { value = { ...value, agentId: input.agentId, instructions: input.instructions }; ready = true; draw(); return true; } return false; }, value: () => ready ? { ...value } : undefined, prepare: async () => { await loading; if (loadError) throw loadError; } };
}

/** Reused by onboarding and Add Project. Values are submitted only when the project is created. */
export function createProjectLeadCreation(client: OrqestriaClient, initialSetup = false): LeadSelector {
  const selector = createProjectLeadSelector({ client, ...(initialSetup && typeof client.setupPrepareTeam === 'function' ? { loadAgents: () => client.setupPrepareTeam() } : {}) });
  return {
    element: h('section', { class: 'project-lead project-lead--creation', 'aria-label': m.project_lead_title() },
      h('h3', {}, m.project_lead_title()), h('p', { class: 'project-lead__hint' }, m.project_lead_creation_hint()), selector.element),
    value: selector.value,
    prepare: selector.prepare,
    suggest: selector.suggest,
    exclude: selector.exclude,
  };
}

/** Resource facts stay attached to their originating task, never pooled. */
function operatingTasks(state: ProjectLeadView): HTMLElement | null {
  if (!state.operating?.tasks.length) return null;
  const format = new Intl.NumberFormat(getLocale());
  const number = (value: number | null) => value === null ? m.project_lead_unknown() : format.format(value);
  const date = (value: string | null) => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : m.project_lead_unknown();
  const cost = (value: number | null) => value === null ? m.project_lead_unknown() : new Intl.NumberFormat(getLocale(), { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(value);
  const range = (value: { min: number; max: number } | null) => value ? `${number(value.min)} – ${number(value.max)}` : m.project_lead_unknown();
  const freshness = { measured: m.project_lead_quota_measured, stale: m.project_lead_quota_stale, unknown: m.project_lead_quota_unknown };
  return h('div', { class: 'project-lead__resources' }, h('h3', {}, m.project_lead_operating()),
    ...state.operating.tasks.map(task => {
      const resource = task.resources, budget = resource.executionAllowance, usage = resource.observedUsage;
      return h('details', { 'data-lead-task': task.id, class: 'project-lead__notice' }, h('summary', {}, task.title),
        h('p', {}, budget ? m.project_lead_allowance({ original: number(budget.original), granted: number(budget.granted), spent: number(budget.spent), remaining: number(budget.remaining), reserved: number(budget.completionReserved) }) : m.project_lead_legacy_allowance()),
        task.blocker ? h('p', {}, m.project_lead_blocker({ value: task.blocker })) : null,
        h('p', {}, [m.project_lead_input_tokens({ value: number(usage.inputTokens) }), m.project_lead_output_tokens({ value: number(usage.outputTokens) }), m.project_lead_cli_cost({ value: cost(usage.reportedCostUsd) }), m.project_lead_billed_cost({ value: cost(usage.billedCostUsd) })].join(' · ')),
        h('p', {}, m.project_lead_usage_source({ reported: number(usage.reported), count: number(usage.sampleCount), pending: number(resource.activeReservations.length), date: date(resource.observedAt) })),
        ...resource.advisoryQuota.map(provider => h('p', {}, m.project_lead_quota_detail({ provider: provider.provider, freshness: freshness[provider.advisoryQuota.freshness](), source: provider.advisoryQuota.source ?? m.project_lead_unknown(), date: date(provider.advisoryQuota.observedAt), count: number(provider.advisoryQuota.effectiveConcurrency) }))),
        h('p', {}, m.project_lead_estimate_limit({ count: number(resource.estimate.minimumSamples) })),
        ...resource.estimate.groups.map(group => h('p', {}, m.project_lead_sample_group({ provider: group.provider, model: group.model, phase: phaseTitle(group.phase), count: number(group.sampleCount), confidence: group.confidence === 'low' ? m.project_lead_confidence_low() : m.project_lead_confidence_observed(), from: date(group.observedFrom), to: date(group.observedTo) }), ' · ', m.project_lead_input_tokens({ value: range(group.inputTokens) }), ' · ', m.project_lead_output_tokens({ value: range(group.outputTokens) }), ' · ', m.project_lead_cli_cost({ value: group.reportedCostUsd ? `${cost(group.reportedCostUsd.min)} – ${cost(group.reportedCostUsd.max)}` : m.project_lead_unknown() }))));
    }), state.operating.total > state.operating.tasks.length ? h('p', { class: 'project-lead__hint' }, m.project_lead_more_tasks({ shown: number(state.operating.tasks.length), total: number(state.operating.total) })) : null);
}

export async function renderProjectLeadPanel(root: HTMLElement, options: {
  client: OrqestriaClient; projectId: string; mandate?: boolean;
}): Promise<void> {
  const { client, projectId } = options;
  if (typeof client.projectLead !== 'function') return;
  root.classList.add('project-lead');
  let state: ProjectLeadView;
  let agents: ProjectAgent[];
  try { [state, agents] = await Promise.all([client.projectLead(projectId), client.projectAgents(projectId)]); }
  catch (error) {
    root.replaceChildren(h('p', { class: 'cai-error', role: 'alert' }, m.project_lead_load_failed({ error: error instanceof Error ? error.message : String(error) })));
    return;
  }
  const draw = (saved = false) => {
    const feedback = h('p', { class: 'project-lead__feedback', role: 'status', 'aria-live': 'polite' }, saved ? m.project_lead_saved() : '');
    const error = h('p', { class: 'cai-error', role: 'alert' });
    const save = h('button', { type: 'button', class: 'cai-button cai-button--dark cai-button--small', 'data-action': 'save-lead', disabled: true }, m.project_lead_save());
    const markDirty = () => { root.dataset.editing = 'true'; save.disabled = false; feedback.textContent = m.project_lead_unsaved(); };
    const selector = createProjectLeadSelector({
      agents: agents.filter((agent) => agent.activeInProject),
      initial: state.policy,
      allowanceUses: state.allowanceUses,
      onChange: markDirty,
    });
    const area = h('textarea', { 'data-lead-instructions': '', rows: '8', maxlength: '16000', 'aria-label': m.project_lead_mandate(), spellcheck: 'true' });
    area.value = state.policy.instructions || (!state.configured ? state.defaultInstructions : '');
    area.addEventListener('input', markDirty);
    const reload = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.project_lead_reload());
    reload.addEventListener('click', () => { delete root.dataset.editing; void renderProjectLeadPanel(root, options); });
    save.addEventListener('click', async () => {
      const value = selector.value();
      if (!value) return;
      save.disabled = true;
      error.textContent = '';
      const controls = [...root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>('input, select, textarea, button')]; // i18n-ignore: CSS selector
      const disabled = controls.map((control) => control.disabled);
      controls.forEach((control) => { control.disabled = true; });
      try {
        state = { ...state, ...await client.updateProjectLead(projectId, { ...value, instructions: options.mandate ? area.value : (state.configured ? state.policy.instructions : state.defaultInstructions), expectedRevision: state.policy.revision }) };
        delete root.dataset.editing;
        draw(true);
      } catch (reason) {
        controls.forEach((control, index) => { control.disabled = disabled[index] ?? false; });
        error.textContent = reason instanceof Error ? reason.message : String(reason); save.disabled = false;
      }
    });
    const note = !state.configured ? m.project_lead_legacy() : state.policy.agentId && !state.available ? m.project_lead_unavailable() : !state.policy.agentId ? m.project_lead_off_hint() : null;
    const run = h('section', { class: 'project-run' });
    void renderProjectRun(run, { client, projectId, lead: state });
    const body = [h('p', { class: 'project-lead__hint' }, m.project_lead_hint()),
      selector.element,
      operatingTasks(state),
      run,
      note ? h('p', { class: 'project-lead__notice' }, note) : null,
      options.mandate ? h('label', { class: 'cai-field project-lead__mandate' }, m.project_lead_mandate(), h('span', { class: 'project-lead__hint' }, m.project_lead_mandate_hint()), area)
        : h('a', { href: '#/roadmap', class: 'project-lead__link' }, m.project_lead_edit_roadmap()),
      error,
      h('div', { class: 'project-lead__actions' }, save, reload, feedback)].filter((node): node is HTMLElement => node !== null);
    if (!options.mandate) {
      root.replaceChildren(h('div', { class: 'project-lead__head' }, h('h2', {}, m.project_lead_title())), ...body);
      return;
    }
    // On the Roadmap the panel folds to one line; it opens by itself only when there is no working lead.
    const lead = state.policy.agentId ? agents.find((agent) => agent.id === state.policy.agentId) : undefined;
    const summary = lead && state.available ? `${lead.name} · ${LEVEL[levelOf(state.policy)]()}` : note ? m.project_lead_off() : '';
    const wasOpen = root.querySelector<HTMLDetailsElement>(':scope > .project-lead__fold')?.open; // i18n-ignore: CSS selector
    const fold = h('details', { class: 'project-lead__fold' },
      h('summary', { class: 'project-lead__head' }, h('h2', {}, m.project_lead_title()), h('span', { class: 'project-lead__summary' }, summary)),
      ...body) as HTMLDetailsElement;
    fold.open = wasOpen ?? Boolean(note);
    root.replaceChildren(fold);
  };
  delete root.dataset.editing;
  draw();
}
