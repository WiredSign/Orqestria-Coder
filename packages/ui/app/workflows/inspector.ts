/**
 * The step inspector of the Workflows page (docs/superpowers/specs/2026-10-19-workflows-design.md
 * "Step settings", "Model levels", "Settings that live on the work item"): the selected step's
 * settings in the "Step settings" tab, and the workflow's own (name, default work types, budget) on
 * Start. Every control reports a patch through `onChange`; the page lays it over the draft and draws
 * the inspector again from the new draft.
 *
 * Drawing again keeps what the person is doing: a field being typed in is never replaced (only the
 * texts change in place), and when the controls must be rebuilt, the keyboard focus, an open
 * picker, the open Advanced section and the scroll position come back as they were.
 */
import { getLocale, m } from '@orqestria/i18n';
import { createAgentPicker } from '../../src/agentPicker';
import type { ModelLevels, ServerAgent, SkillInfo, WorkflowInput, WorkflowProblem, WorkflowStep } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { createPinPicker, type PinOption } from '../../src/pinPicker';
import { PROVIDER_LABEL } from '../modelPicker';
import { cardTitle, DEFAULT_BUDGET, defaultReviewers, isAutomatic, isCheck, isKnowledgeStep, kindLabel, KNOWLEDGE_SOURCES, MAX_REVIEWERS, nameList, REVIEW_DEFAULTS, skillReason, sourceLabel, STEP_TYPES, stepOf, UPDATE_DEFAULTS, WRITES_CODE } from './model';
import { STEP_TEXTS } from './stepTexts';

/** A change the inspector asks for: a step's settings, or on Start the workflow's own. */
export type InspectorPatch = Partial<WorkflowStep> | { budget: number | null } | { defaultFor: string[] } | { name: string } | { description: string };

export interface InspectorOptions {
  draft: WorkflowInput;
  /** A step type, `start` or `done`. */
  selected: string;
  /** The workflow's name as the page shows it (a built-in's in the page's language). */
  name: string;
  agents: ServerAgent[];
  skills: SkillInfo[];
  levels: ModelLevels;
  /** Each provider's models (`client.providerModels`), for the exact model of a chosen lead. */
  models: Record<string, readonly string[]>;
  /** The selected step's problems, listed at the top. */
  problems: WorkflowProblem[];
  /** The selected step's warnings, shown next to the setting they are about. */
  warnings: WorkflowProblem[];
  onChange(patch: InspectorPatch): void;
  onRemove(): void;
}

type Provider = keyof ModelLevels;
type Level = NonNullable<WorkflowStep['level']>;

/** The runtime's ranges (packages/server/src/workflow/steps.ts LIMITS) and request limits (http.ts). */
const ROUNDS = { min: 1, max: 10 };
const FIXES = { min: 1, max: 5 };
const BUDGET = { min: 10, max: 200, by: 5 };
const INSTRUCTIONS_MAX = 4000;
const TEXT_MAX = 1000;
const CRITERION_MAX = 500;
const CRITERIA_MAX = 20;
const SKILLS_MAX = 20;
const NAME_MAX = 120;
const DESCRIPTION_MAX = 500;
const WORK_TYPES = ['task', 'subtask', 'bug', 'spike', 'epic'] as const;

const TYPE_LABEL: Record<string, () => string> = {
  task: () => m.board_type_task(),
  subtask: () => m.board_type_subtask(),
  bug: () => m.board_type_bug(),
  spike: () => m.board_type_spike(),
  epic: () => m.board_type_epic(),
};
const LEVELS: Array<[Level, () => string]> = [
  ['default', () => m.workflow_insp_level_default()],
  ['light', () => m.workflow_insp_level_light()],
  ['balanced', () => m.workflow_insp_level_balanced()],
  ['strong', () => m.workflow_insp_level_strong()],
];
/** The Knowledge Base document a step saves its approved result as (templates.ts `knowledge.title`). */
const SAVED_AS: Record<string, () => string> = {
  spec: () => m.workflow_insp_doc_spec(),
  architecture: () => m.workflow_insp_doc_architecture(),
  impl_plan: () => m.workflow_insp_doc_impl_plan(),
  impl_note: () => m.workflow_insp_doc_impl_note(),
  bug: () => m.workflow_insp_doc_bug(),
  spike: () => m.workflow_insp_doc_spike(),
  plan: () => m.workflow_insp_doc_plan(),
};
const providerName = (provider: string) => PROVIDER_LABEL[provider as Provider] ?? provider;
const formatNumber = (value: number) => new Intl.NumberFormat(getLocale()).format(value);

/** A field whose text the person types: kept in place, its value brought up to date from the draft. */
interface TextField {
  el: HTMLInputElement | HTMLTextAreaElement;
  read(options: InspectorOptions): string;
}

/** What the inspector keeps between two drawings of the same host. */
interface State {
  host: HTMLElement;
  root: HTMLElement;
  head: HTMLElement;
  /** The problems box and the status line stay in the page, so a screen reader hears only what changes. */
  box: HTMLElement;
  status: HTMLElement;
  body: HTMLElement;
  selected: string | null;
  signature: string;
  options: InspectorOptions | null;
  texts: TextField[];
  updates: Array<(options: InspectorOptions) => void>;
  pickers: Map<string, { setOpen(open: boolean): void }>;
  /** The `<details>` sections that are open. */
  open: Set<string>;
  /** Steps on which "Pick an agent" is chosen while no agent is picked yet. */
  pickingLead: Set<string>;
  /** For the next drawing only: where the keyboard goes, which picker closes, which opens. */
  focus: string | null;
  keepClosed: Set<string>;
  openNext: Set<string>;
  /** What the last change did beyond itself (a reviewer who left), for the status line. */
  note: string;
}

const states = new WeakMap<HTMLElement, State>();

function stateFor(host: HTMLElement): State {
  const known = states.get(host);
  if (known) return known;
  const head = h('div');
  const box = h('div', { class: 'wf-insp__problems', role: 'alert', hidden: true });
  const status = h('p', { class: 'wf-insp__status', role: 'status' });
  const body = h('div');
  const state: State = {
    host,
    root: h('div', { class: 'wf-insp' }, head, box, status, body),
    head,
    box,
    status,
    body,
    selected: null,
    signature: '',
    options: null,
    texts: [],
    updates: [],
    pickers: new Map(),
    open: new Set(),
    pickingLead: new Set(),
    focus: null,
    keepClosed: new Set(),
    openNext: new Set(),
    note: '',
  };
  states.set(host, state);
  return state;
}

/** Shows the selected step's settings in `host`, or brings the ones shown there up to date. */
export function renderInspector(host: HTMLElement, options: InspectorOptions): void {
  const s = stateFor(host);
  const attached = s.root.parentNode === host;
  const same = attached && s.selected === options.selected;
  if (s.selected !== options.selected) {
    s.note = '';
    s.focus = null;
  }
  const signature = signatureOf(s, options);
  s.options = options;
  if (!same || signature !== s.signature) redraw(s, options, same);
  s.signature = signature;
  s.selected = options.selected;
  // What the last change asked of the next drawing is done, or not needed when nothing was rebuilt.
  s.focus = null;
  s.keepClosed.clear();
  s.openNext.clear();
  sync(s, options);
}

/**
 * Everything the controls are built from, except the texts typed into them: two drawings with the
 * same signature differ only in those texts, which are brought up to date in place.
 */
function signatureOf(s: State, o: InspectorOptions): string {
  const step = o.selected === 'start' || o.selected === 'done' ? null : stepOf(o.draft, o.selected) ?? null;
  const { goal: _goal, deliverable: _deliverable, instructions: _instructions, rubric, ...rest } = step ?? { type: o.selected };
  return JSON.stringify([
    o.selected,
    o.draft.steps.map((x) => x.type),
    rest,
    rubric?.length ?? 0,
    o.selected === 'start' ? [o.draft.defaultFor, o.draft.budget ?? null] : null,
    o.agents.map((a) => [a.id, a.name, a.provider, a.active, a.role, a.preferredModel, a.avatarUrl]),
    o.skills.map((k) => [k.id, k.name, k.description, k.usable, k.status, k.trust, k.projectId]),
    o.levels,
    o.models,
    o.warnings.map((w) => [w.code, w.message]),
    s.pickingLead.has(o.selected),
  ]);
}

function sync(s: State, o: InspectorOptions): void {
  // The same problems again are left alone, so they are not read out again.
  const problems = o.problems.map((p) => p.message).join('');
  if (s.box.textContent !== problems) s.box.replaceChildren(...o.problems.map((p) => h('p', {}, icon('bx-error-circle'), p.message)));
  s.box.hidden = o.problems.length === 0;
  if (s.status.textContent !== s.note) s.status.textContent = s.note;
  for (const text of s.texts) {
    const value = text.read(o);
    if (text.el.value !== value && document.activeElement !== text.el) text.el.value = value;
  }
  for (const update of s.updates) update(o);
}

// ---------------------------------------------------------------- drawing again, keeping the place

const FOCUSABLE = 'button, input, select, textarea, summary'; // i18n-ignore (a CSS selector)

/** A control's identity across two drawings. */
function keyOf(el: Element): string | null {
  const own = el.getAttribute('data-key');
  if (own) return own;
  const panel = el.closest('.skill-picker-panel');
  if (panel && el instanceof HTMLInputElement) return `${panel.id}:${el.type === 'search' ? 'search' : el.value}`;
  if (panel) return `${panel.id}:done`;
  const controls = el.getAttribute('aria-controls');
  if (controls) return `${controls}:add`;
  const label = el.getAttribute('aria-label');
  return label ? `label:${label}` : null;
}

const usable = (el: HTMLElement | null | undefined): el is HTMLElement => Boolean(el) && !(el as HTMLButtonElement).disabled;

function redraw(s: State, o: InspectorOptions, same: boolean): void {
  // Only a control of the same step gets the keyboard back; another step starts afresh.
  const active = same && document.activeElement instanceof HTMLElement && s.root.contains(document.activeElement) ? document.activeElement : null;
  const activeKey = active ? keyOf(active) : null;
  const focus = s.focus ?? activeKey;
  const scope = active?.closest('[data-scope]')?.getAttribute('data-scope') ?? null;
  const selection = focus === activeKey && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) ? [active.selectionStart, active.selectionEnd] as const : null;
  const scroll = same ? s.host.scrollTop : 0;
  const panels = same
    ? [...s.root.querySelectorAll<HTMLElement>('.skill-picker-panel')].filter((panel) => !panel.hidden).map((panel) => ({
      id: panel.id,
      search: panel.querySelector<HTMLInputElement>('input[type="search"]')?.value ?? '',
      top: panel.querySelector('.skill-picker__list')?.scrollTop ?? 0,
    }))
    : [];

  s.texts = [];
  s.updates = [];
  s.pickers = new Map();
  const head = buildHead(o);
  const body = buildBody(s, o);
  s.head.replaceWith(head);
  s.head = head;
  s.body.replaceWith(body);
  s.body = body;
  if (s.root.parentNode !== s.host) s.host.replaceChildren(s.root);

  for (const panel of panels) {
    if (s.keepClosed.has(panel.id)) continue;
    s.pickers.get(panel.id)?.setOpen(true);
    const element = s.root.querySelector<HTMLElement>(`#${panel.id}`);
    const search = element?.querySelector<HTMLInputElement>('input[type="search"]');
    if (search && panel.search) {
      search.value = panel.search;
      search.dispatchEvent(new Event('input'));
    }
    const list = element?.querySelector('.skill-picker__list');
    if (list) list.scrollTop = panel.top;
  }
  for (const id of s.openNext) s.pickers.get(id)?.setOpen(true);
  s.keepClosed.clear();
  s.openNext.clear();
  s.host.scrollTop = scroll;

  if (!focus) return;
  const controls = [...s.root.querySelectorAll<HTMLElement>(FOCUSABLE)];
  let target = controls.find((el) => keyOf(el) === focus);
  if (!usable(target) && scope) target = [...s.root.querySelectorAll<HTMLElement>(`[data-scope="${scope}"] :is(${FOCUSABLE})`)].find((el) => usable(el) && !el.closest('[hidden]'));
  if (!usable(target)) return;
  target.focus({ preventScroll: true });
  if (selection && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.type !== 'checkbox' && target.type !== 'radio') {
    try {
      target.setSelectionRange(selection[0], selection[1]);
    } catch {
      // A field that has no selection keeps its caret where the browser put it.
    }
  }
}

// ---------------------------------------------------------------- building blocks

/** What one drawing builds with: the options it was made from, and the step as the draft has it now. */
interface Ctx {
  s: State;
  o: InspectorOptions;
  id: string;
  step: WorkflowStep;
  /** The step in the newest draft: a field typed in keeps working on the latest text. */
  current(): WorkflowStep;
  change(patch: InspectorPatch, after?: { focus?: string; note?: string; close?: string }): void;
}

function section(name: string, iconName: string, title: string, aside: string | null, ...body: Array<Node | null>): HTMLElement {
  const id = `wf-insp-h-${name}`;
  // Not a landmark: the heading names the section, as the other headings of the panel do.
  return h('section', { class: 'wf-insp__section', 'data-section': name },
    h('h3', { class: 'wf-insp__title' }, icon(iconName), h('span', { class: 'wf-insp__heading', id }, title), aside ? h('span', { class: 'wf-insp__aside' }, aside) : null),
    ...body);
}

const hint = (text: string, attrs: Record<string, string> = {}) => h('p', { class: 'wf-insp__hint', ...attrs }, text);

/** The warnings of one kind, next to the setting they are about. */
const warningsOf = (o: InspectorOptions, code: string) =>
  o.warnings.filter((w) => w.code === code).map((w) => h('p', { class: 'wf-insp__hint wf-insp__hint--warning', 'data-hint': code }, icon('bx-info-circle'), w.message));

/** A row with a label and its explanation, and a control or a value on the right. */
function row(label: Node | string, detail: string, control: Node | null, attrs: Record<string, string> = {}): HTMLElement {
  return h('div', { class: 'wf-insp__row', ...attrs },
    h('span', { class: 'wf-insp__row-text' }, typeof label === 'string' ? h('b', {}, label) : label, h('small', {}, detail)),
    control);
}
const pill = (text: string, mono = false) => h('span', { class: `wf-insp__pill${mono ? ' wf-insp__pill--mono' : ''}` }, text);

/** Radio buttons drawn as one segmented control. */
function segment<T extends string>(name: string, labelledBy: string, value: T, choices: Array<[T, string]>, pick: (value: T) => void): HTMLElement {
  return h('div', { class: 'wf-seg', role: 'radiogroup', 'aria-labelledby': labelledBy },
    ...choices.map(([choice, text]) => {
      const input = h('input', { type: 'radio', class: 'wf-seg__input', name, value: choice, checked: choice === value, 'data-key': `${name}:${choice}` });
      input.addEventListener('change', () => {
        if (input.checked && choice !== value) pick(choice);
      });
      return h('label', { class: 'wf-seg__option' }, input, h('span', {}, text));
    }));
}

function toggle(name: string, label: string, detail: string, checked: boolean, set: (on: boolean) => void, tone = ''): HTMLElement {
  const id = `wf-insp-${name}`;
  const input = h('input', { type: 'checkbox', role: 'switch', class: 'wf-switch__input', name, id, checked, 'data-key': `switch:${name}`, 'aria-describedby': `${id}-hint` });
  input.addEventListener('change', () => set(input.checked));
  return h('div', { class: 'wf-insp__row' },
    h('span', { class: 'wf-insp__row-text' }, h('label', { for: id }, label), h('small', { id: `${id}-hint` }, detail)),
    h('span', { class: `wf-switch${tone ? ` wf-switch--${tone}` : ''}` }, input, h('span', { class: 'wf-switch__track', 'aria-hidden': 'true' })));
}

/**
 * A − value + stepper. With `nullable`, below the lowest number comes the Board setting (null). A
 * button at the end of the range stays focusable and does nothing (`aria-disabled`).
 */
function stepper(name: string, labelledBy: string, value: number | null, range: { min: number; max: number; by?: number; nullable?: boolean }, labels: { less: string; more: string; text(value: number | null): string }, set: (value: number | null) => void): HTMLElement {
  const by = range.by ?? 1;
  const less = value === null ? undefined : value - by < range.min ? (range.nullable ? null : value > range.min ? range.min : undefined) : value - by;
  const more = value === null ? range.min : value >= range.max ? undefined : Math.min(range.max, value + by);
  const valueId = `wf-insp-${name}-value`;
  const button = (way: 'dec' | 'inc', label: string, next: number | null | undefined) => {
    const b = h('button', { type: 'button', class: 'wf-stepper__button', 'data-key': `${name}:${way}`, 'aria-label': label, 'aria-describedby': valueId, 'aria-disabled': next === undefined ? 'true' : null }, way === 'dec' ? '−' : '+');
    b.addEventListener('click', () => {
      if (next !== undefined) set(next);
    });
    return b;
  };
  return h('div', { class: 'wf-stepper', role: 'group', 'aria-labelledby': labelledBy, 'data-stepper': name },
    button('dec', labels.less, less),
    h('output', { class: 'wf-stepper__value', id: valueId }, labels.text(value)),
    button('inc', labels.more, more));
}

/** A text the person types, kept in place while it changes. */
function textArea(ctx: Ctx, name: 'goal' | 'deliverable' | 'instructions', labelledBy: string, placeholder: string, max: number, rows: number, describedBy: string): HTMLTextAreaElement {
  const read = (o: InspectorOptions) => stepOf(o.draft, ctx.id)?.[name] ?? '';
  const el = h('textarea', { class: 'wf-insp__text', name, id: `wf-insp-${name}`, rows: String(rows), maxlength: String(max), placeholder, 'aria-labelledby': labelledBy, 'aria-describedby': describedBy, 'data-key': `text:${name}` });
  el.value = read(ctx.o);
  el.addEventListener('input', () => ctx.change({ [name]: el.value === '' ? undefined : el.value }));
  ctx.s.texts.push({ el, read });
  return el;
}

// ---------------------------------------------------------------- the inspector's parts

function buildHead(o: InspectorOptions): HTMLElement {
  const id = o.selected;
  const def = STEP_TYPES[id];
  const kind = id === 'start' || id === 'done' ? id : def?.kind ?? 'document';
  const own = o.draft.steps.findIndex((step) => step.type === id);
  const kindLine = def ? [kindLabel(def.kind), own >= 0 ? m.workflow_position({ index: own + 1, count: o.draft.steps.length }) : m.workflow_kind_automatic()].join(' · ') : '';
  return h('div', { class: `wf-panel__head wf-kind-${kind}` },
    h('span', { class: 'wf-card__icon' }, icon(id === 'start' ? 'bxs-bolt' : id === 'done' ? 'bx-check' : def?.icon ?? 'bx-square')),
    h('div', {}, kindLine ? h('p', { class: 'wf-panel__kind' }, kindLine) : null, h('h2', {}, cardTitle(id))));
}

function buildBody(s: State, o: InspectorOptions): HTMLElement {
  const id = o.selected;
  const ctx: Ctx = {
    s,
    o,
    id,
    step: stepOf(o.draft, id) ?? { type: id },
    current: () => stepOf(s.options!.draft, id) ?? { type: id },
    change: (patch, after = {}) => {
      s.note = after.note ?? '';
      if (after.focus) s.focus = after.focus;
      if (after.close) s.keepClosed.add(after.close);
      s.options!.onChange(patch);
    },
  };
  const parts: Array<HTMLElement | null> = [];
  if (id === 'start') parts.push(...startSections(ctx));
  else if (id === 'done') parts.push(doneSection(o));
  else {
    if (isAutomatic(id)) parts.push(h('p', { class: 'wf-insp__note' }, icon('bx-info-circle'), h('span', {}, id === 'merge_resolution' ? m.workflow_insp_automatic_merge() : m.workflow_insp_automatic_preview())));
    if (id === 'preview') parts.push(approvalSection(ctx), advanced(ctx, columnSummary(ctx), [columnRow(ctx)]));
    else if (isCheck(id)) {
      // A check runs the project's tests, not an agent: no goal reaches anyone, so it has none to set.
      parts.push(howSection(ctx), approvalSection(ctx), advanced(ctx, checkSummary(ctx), [onFailRow(ctx), fixesRow(ctx), columnRow(ctx)]));
    } else {
      parts.push(
        goalSection(ctx),
        textSection(ctx, 'deliverable', 'bx-package', m.workflow_insp_deliverable(), STEP_TEXTS[id]?.deliverable ?? '', 3),
        agentsSection(ctx),
        modelSection(ctx),
        instructionsSection(ctx),
        WRITES_CODE.includes(id) ? testsSection(ctx) : null,
        skillsSection(ctx),
        knowledgeSection(ctx),
        id === 'knowledge_review' ? reviewSection(ctx) : id === 'knowledge_update' ? updateSection(ctx) : null,
        rubricSection(ctx),
        approvalSection(ctx),
        advanced(ctx, agentSummary(ctx), [roundsRow(ctx), columnRow(ctx), accessRow(ctx)]));
    }
    if (!isAutomatic(id)) {
      const remove = h('button', { type: 'button', class: 'cai-button cai-button--small wf-insp__remove', 'data-key': 'remove' }, icon('bx-trash'), m.workflow_insp_remove());
      remove.addEventListener('click', () => s.options!.onRemove());
      parts.push(h('div', { class: 'wf-insp__foot' }, remove));
    }
  }
  return h('div', { class: 'wf-insp__body' }, ...parts);
}

const goalSection = (ctx: Ctx) => textSection(ctx, 'goal', 'bx-target-lock', m.workflow_insp_goal(), STEP_TEXTS[ctx.id]?.goal ?? '', 2);

function textSection(ctx: Ctx, name: 'goal' | 'deliverable', iconName: string, title: string, fallback: string, rows: number): HTMLElement {
  const hintId = `wf-insp-${name}-hint`;
  return section(name, iconName, title, null,
    textArea(ctx, name, `wf-insp-h-${name}`, fallback, TEXT_MAX, rows, hintId),
    hint(m.workflow_insp_text_hint(), { id: hintId }));
}

function agentsSection(ctx: Ctx): HTMLElement {
  const { s, o, id, step } = ctx;
  const lead = step.lead ? o.agents.find((agent) => agent.id === step.lead) : undefined;
  const picking = Boolean(step.lead) || s.pickingLead.has(id);
  const mode = segment('wf-insp-lead-mode', 'wf-insp-lead-label', picking ? 'pick' : 'auto', [['auto', m.workflow_insp_lead_auto()], ['pick', m.workflow_insp_lead_pick()]], (choice) => {
    if (choice === 'auto') {
      s.pickingLead.delete(id);
      if (ctx.current().lead) ctx.change({ lead: null });
      else rerender(s);
      return;
    }
    // Nothing changes until an agent is picked: the list opens for it.
    s.pickingLead.add(id);
    s.openNext.add('wf-insp-lead');
    rerender(s);
  });

  const inactive = Object.fromEntries(o.agents.filter((agent) => !agent.active).map((agent) => [agent.id, m.workflow_insp_inactive()]));
  let leadArea: HTMLElement;
  if (picking) {
    const picker = createAgentPicker({
      agents: o.agents,
      selected: step.lead ? [step.lead] : [],
      multiple: false,
      id: 'wf-insp-lead',
      emptyText: m.workflow_insp_lead_none(),
      addLabel: m.workflow_insp_lead_choose(),
      unavailable: inactive,
      onChange: (ids) => pickLead(ctx, ids[0] ?? null),
    });
    s.pickers.set('wf-insp-lead', picker);
    leadArea = picker.el;
  } else leadArea = hint(m.workflow_insp_lead_auto_hint());

  const chosen = (step.reviewerIds ?? []).filter((reviewer) => reviewer !== step.lead);
  const count = step.reviewerCount ?? defaultReviewers(id);
  const unavailable: Record<string, string> = {};
  for (const agent of o.agents) {
    if (lead && agent.id !== lead.id && agent.provider === lead.provider) unavailable[agent.id] = m.workflow_insp_same_provider({ provider: providerName(lead.provider) });
    else if (!agent.active) unavailable[agent.id] = m.workflow_insp_inactive();
    else if (chosen.length >= MAX_REVIEWERS && !chosen.includes(agent.id)) unavailable[agent.id] = m.workflow_insp_reviewers_full({ count: MAX_REVIEWERS });
  }
  const reviewers = createAgentPicker({
    agents: o.agents,
    selected: chosen,
    multiple: true,
    id: 'wf-insp-reviewers',
    emptyText: m.workflow_insp_reviewers_none(),
    addLabel: m.workflow_insp_reviewers_add(),
    unavailable,
    onChange: (ids) => {
      const patch: Partial<WorkflowStep> = { reviewerIds: ids };
      // More chosen reviewers than the count would be a problem: the count grows with them.
      if (ids.length > (ctx.current().reviewerCount ?? defaultReviewers(id))) patch.reviewerCount = ids.length;
      ctx.change(patch);
    },
  });
  if (step.lead) reviewers.exclude([step.lead]);
  s.pickers.set('wf-insp-reviewers', reviewers);
  const rest = Math.max(0, count - chosen.length);

  return section('agents', 'bx-bot', m.workflow_insp_agents(), null,
    h('div', { class: 'wf-insp__label-row' }, h('span', { class: 'wf-insp__label', id: 'wf-insp-lead-label' }, m.workflow_insp_lead()), mode),
    h('div', { class: 'wf-insp__pick', 'data-scope': 'lead' }, leadArea),
    h('div', { class: 'wf-insp__label-row' },
      h('span', { class: 'wf-insp__label', id: 'wf-insp-reviewers-label' }, m.workflow_insp_reviewers()),
      stepper('reviewers', 'wf-insp-reviewers-label', count, { min: Math.max(1, chosen.length), max: MAX_REVIEWERS },
        { less: m.workflow_insp_fewer_reviewers(), more: m.workflow_insp_more_reviewers(), text: (value) => String(value) },
        (value) => ctx.change({ reviewerCount: value ?? defaultReviewers(id) }))),
    h('div', { class: 'wf-insp__pick', 'data-scope': 'reviewers' }, reviewers.el),
    hint(rest ? `${m.workflow_insp_reviewers_hint()} ${m.workflow_insp_reviewers_rest({ count: rest })}` : m.workflow_insp_reviewers_hint()));
}

/** A picked lead: chosen reviewers on its provider leave, as when an agent is dropped on the card (model.ts attach). */
function pickLead(ctx: Ctx, next: string | null): void {
  const { s, o, id } = ctx;
  if (!next) {
    // The chip was removed: the list stays, for another agent.
    s.pickingLead.add(id);
    ctx.change({ lead: null }, { focus: 'wf-insp-lead:add' });
    return;
  }
  const step = ctx.current();
  const agent = o.agents.find((a) => a.id === next);
  const reviewers = step.reviewerIds ?? [];
  const left = reviewers.filter((r) => r !== next && agent && o.agents.find((a) => a.id === r)?.provider === agent.provider);
  const patch: Partial<WorkflowStep> = { lead: next };
  const kept = reviewers.filter((r) => r !== next && !left.includes(r));
  if (kept.length !== reviewers.length) patch.reviewerIds = kept;
  const note = left.length && agent
    ? m.workflow_attach_lead_left({ agent: agent.name, step: cardTitle(id), names: nameList(left.map((r) => o.agents.find((a) => a.id === r)?.name ?? r)), count: left.length })
    : '';
  ctx.change(patch, { note, focus: 'wf-insp-lead:add', close: 'wf-insp-lead' });
}

function rerender(s: State): void {
  if (s.options) renderInspector(s.host, s.options);
}

function modelSection(ctx: Ctx): HTMLElement {
  const { o, step } = ctx;
  const level = step.level ?? 'default';
  const lead = step.lead ? o.agents.find((agent) => agent.id === step.lead) : undefined;
  const levelName = LEVELS.find(([value]) => value === level)![1]();
  const cliDefault = m.workflow_insp_model_cli_default();
  const modelOf = (agent: ServerAgent, leads: boolean) => {
    if (level === 'default') return agent.preferredModel ?? cliDefault;
    if (leads && step.model) return step.model;
    return o.levels[agent.provider as Provider]?.[level] ?? agent.preferredModel ?? cliDefault;
  };
  const seg = segment('wf-insp-level', 'wf-insp-h-model', level, LEVELS.map(([value, label]) => [value, label()]), (choice) => {
    // An exact model belonged to the level it was chosen for.
    ctx.change(ctx.current().model ? { level: choice, model: null } : { level: choice });
  });

  const parts: Array<HTMLElement | null> = [seg];
  if (lead) {
    const reviewers = (step.reviewerIds ?? []).map((rid) => o.agents.find((agent) => agent.id === rid)).filter((agent): agent is ServerAgent => Boolean(agent));
    parts.push(h('div', { class: 'wf-insp__map' },
      h('div', { class: 'wf-insp__map-row' }, h('span', {}, m.workflow_insp_model_lead({ agent: lead.name, model: modelOf(lead, true) }))),
      ...reviewers.map((agent) => h('div', { class: 'wf-insp__map-row' }, h('span', {}, m.workflow_insp_model_reviewer({ agent: agent.name, model: modelOf(agent, false) }))))));
  } else if (level !== 'default') {
    parts.push(h('div', { class: 'wf-insp__map' },
      ...(Object.keys(PROVIDER_LABEL) as Provider[]).map((provider) => h('div', { class: 'wf-insp__map-row' }, h('span', {}, PROVIDER_LABEL[provider]), h('b', {}, o.levels[provider]?.[level] ?? '')))));
  }
  if (level === 'default') parts.push(hint(m.workflow_insp_model_own()));

  if (lead && level !== 'default') {
    const provider = lead.provider as Provider;
    const levelModel = o.levels[provider]?.[level] ?? '';
    const models = [...new Set([levelModel, ...(o.models[provider] ?? []), step.model ?? ''])].filter(Boolean);
    const shown = step.model ?? levelModel;
    const select = h('select', { class: 'wf-insp__select', name: 'model', id: 'wf-insp-model', 'data-key': 'select:model' },
      ...models.map((model) => h('option', { value: model, selected: model === shown }, model === levelModel ? m.workflow_insp_exact_model_level({ model, level: levelName }) : model)));
    select.value = shown;
    select.addEventListener('change', () => ctx.change({ model: select.value === levelModel ? null : select.value }));
    parts.push(h('div', { class: 'wf-insp__field' }, h('label', { for: 'wf-insp-model' }, m.workflow_insp_exact_model({ agent: lead.name })), select), ...warningsOf(o, 'unknown_model'));
  }
  parts.push(hint(m.workflow_insp_model_hint()));
  return section('model', 'bx-chip', m.workflow_insp_model(), null, ...parts);
}

function instructionsSection(ctx: Ctx): HTMLElement {
  const field = textArea(ctx, 'instructions', 'wf-insp-h-instructions', m.workflow_insp_instructions_placeholder(), INSTRUCTIONS_MAX, 4, 'wf-insp-instructions-hint');
  const counter = h('span', { class: 'wf-insp__counter', 'data-counter': 'instructions', 'aria-hidden': 'true' });
  ctx.s.updates.push((o) => {
    counter.textContent = m.workflow_insp_count({ count: formatNumber((stepOf(o.draft, ctx.id)?.instructions ?? '').length), max: formatNumber(INSTRUCTIONS_MAX) });
  });
  return section('instructions', 'bx-message-square-detail', m.workflow_insp_instructions(), null,
    field,
    h('div', { class: 'wf-insp__under' }, hint(m.workflow_insp_instructions_hint(), { id: 'wf-insp-instructions-hint' }), counter));
}

function testsSection(ctx: Ctx): HTMLElement {
  return section('tests', 'bx-test-tube', m.workflow_insp_tests(), null,
    toggle('tdd', m.workflow_insp_tdd(), m.workflow_insp_tdd_hint(), ctx.step.tdd === true, (on) => ctx.change({ tdd: on })));
}

function skillsSection(ctx: Ctx): HTMLElement {
  const { s, o, step } = ctx;
  const ids = step.skillIds ?? [];
  // A workflow belongs to no project: only the skills every project has can go on a step.
  const options: PinOption[] = o.skills
    .filter((skill) => skill.projectId === null && ((skill.status === 'available' && skill.trust !== 'blocked') || ids.includes(skill.id)))
    .sort((a, b) => Number(b.usable) - Number(a.usable) || a.name.localeCompare(b.name))
    .map((skill) => ({ id: skill.id, name: skill.name, icon: 'bx-extension', detail: skill.description || skill.origin, ...(skill.usable ? {} : { unavailable: skillReason(skill) }) }));
  const picker = createPinPicker({
    options,
    selected: ids,
    id: 'wf-insp-skills',
    max: SKILLS_MAX,
    emptyText: m.workflow_insp_skills_none(),
    addLabel: m.workflow_insp_skills_add(),
    searchLabel: m.workflow_insp_skills_search(),
    missingName: m.workflow_insp_skill_removed(),
    onChange: (next) => ctx.change({ skillIds: next }),
  });
  s.pickers.set('wf-insp-skills', picker);
  return section('skills', 'bx-extension', m.workflow_insp_skills(), null,
    h('div', { class: 'wf-insp__pick', 'data-scope': 'skills' }, picker.el),
    ...warningsOf(o, 'skill_unusable'),
    hint(m.workflow_insp_skills_hint()));
}

function knowledgeSection(ctx: Ctx): HTMLElement {
  const { s, id, step } = ctx;
  const picker = createPinPicker({
    options: KNOWLEDGE_SOURCES.map((source) => ({ id: source, name: sourceLabel(source), icon: 'bx-book-open', detail: '' })),
    selected: step.reads ?? [],
    id: 'wf-insp-reads',
    max: KNOWLEDGE_SOURCES.length,
    emptyText: isKnowledgeStep(id) ? m.workflow_knowledge_all_docs() : m.workflow_insp_reads_none(),
    addLabel: m.workflow_insp_reads_add(),
    searchLabel: m.workflow_insp_reads_search(),
    missingName: m.workflow_insp_reads_removed(),
    onChange: (next) => ctx.change({ reads: next }),
  });
  s.pickers.set('wf-insp-reads', picker);
  const saves = STEP_TYPES[id]?.saves;
  // A knowledge step looks across the Knowledge Base: its types narrow what it reviews or may change.
  const knowledge = isKnowledgeStep(id);
  const label = id === 'knowledge_review' ? m.workflow_insp_reviews_docs() : id === 'knowledge_update' ? m.workflow_insp_may_change_docs() : m.workflow_insp_reads();
  const writes = id === 'knowledge_review' ? m.workflow_insp_saves_review() : id === 'knowledge_update' ? m.workflow_insp_saves_update()
    : saves ? m.workflow_insp_saves_as({ type: SAVED_AS[saves]?.() ?? saves }) : m.workflow_insp_saves_nothing();
  return section('knowledge', 'bx-book-content', m.workflow_insp_knowledge(), null,
    h('p', { class: 'wf-insp__label', id: 'wf-insp-reads-label' }, label),
    h('div', { class: 'wf-insp__pick', 'data-scope': 'reads', role: 'group', 'aria-labelledby': 'wf-insp-reads-label' }, picker.el),
    hint(knowledge ? m.workflow_insp_kn_types_hint() : m.workflow_insp_reads_hint()),
    row(writes, m.workflow_insp_saves_hint(), h('span', { class: 'wf-insp__row-icon', 'aria-hidden': 'true' }, icon(knowledge ? 'bx-book-add' : saves ? 'bx-save' : 'bx-minus-circle')), { 'data-info': 'saves' }));
}

/** What a Knowledge review does once its reviewers approve it. */
function reviewSection(ctx: Ctx): HTMLElement {
  const review = { ...REVIEW_DEFAULTS, ...ctx.step.review };
  const set = (patch: Partial<typeof review>) => ctx.change({ review: { ...ctx.current().review, ...patch } });
  return section('review', 'bx-book-reader', m.workflow_insp_review_does(), null,
    toggle('handOn', m.workflow_insp_hand_on(), m.workflow_insp_hand_on_hint(), review.handOn, (on) => set({ handOn: on })),
    toggle('flagOutdated', m.workflow_insp_flag_outdated(), m.workflow_insp_flag_outdated_hint(), review.flagOutdated, (on) => set({ flagOutdated: on })),
    // The choice under its label: its words are long in some languages.
    h('p', { class: 'wf-insp__label', id: 'wf-insp-contradiction-label' }, m.workflow_insp_contradiction()),
    segment('onContradiction', 'wf-insp-contradiction-label', review.onContradiction, [['ask', m.workflow_insp_contradiction_ask()], ['note', m.workflow_insp_contradiction_note()]], (choice) => set({ onContradiction: choice })),
    hint(m.workflow_insp_contradiction_hint()));
}

/** What a Knowledge update does once its reviewers approve it. */
function updateSection(ctx: Ctx): HTMLElement {
  const update = { ...UPDATE_DEFAULTS, ...ctx.step.update };
  const set = (patch: Partial<typeof update>) => ctx.change({ update: { ...ctx.current().update, ...patch } });
  return section('update', 'bx-book-add', m.workflow_insp_update_does(), null,
    toggle('rewrite', m.workflow_insp_rewrite(), m.workflow_insp_rewrite_hint(), update.rewrite, (on) => set({ rewrite: on })),
    toggle('revalidate', m.workflow_insp_revalidate(), m.workflow_insp_revalidate_hint(), update.revalidate, (on) => set({ revalidate: on })),
    toggle('propose', m.workflow_insp_propose(), m.workflow_insp_propose_hint(), update.propose, (on) => set({ propose: on })));
}

function rubricSection(ctx: Ctx): HTMLElement {
  const { s, id, step } = ctx;
  const own = step.rubric ?? [];
  const defaults = STEP_TEXTS[id]?.rubric ?? [];
  const button = (key: string, iconName: string, text: string, run: () => void, disabled = false) => {
    const b = h('button', { type: 'button', class: 'wf-insp__add', 'data-key': key, disabled }, icon(iconName), text);
    b.addEventListener('click', run);
    return b;
  };
  if (!own.length) {
    return section('rubric', 'bx-list-check', m.workflow_insp_rubric(), m.workflow_insp_rubric_aside(),
      h('ul', { class: 'wf-insp__criteria', 'data-scope': 'rubric' }, ...defaults.map((text) => h('li', { class: 'wf-insp__criterion' }, icon('bx-check-circle'), h('span', {}, text)))),
      hint(m.workflow_insp_rubric_default()),
      button('rubric:edit', 'bx-edit-alt', m.workflow_insp_rubric_edit(), () => ctx.change({ rubric: [...defaults] }, { focus: 'rubric:0' })));
  }
  const items = own.map((text, index) => {
    const read = (o: InspectorOptions) => stepOf(o.draft, id)?.rubric?.[index] ?? '';
    const input = h('input', { type: 'text', class: 'wf-insp__input', name: 'rubric', maxlength: String(CRITERION_MAX), 'aria-label': m.workflow_insp_criterion({ index: index + 1 }), 'data-key': `rubric:${index}` });
    input.value = text;
    input.addEventListener('input', () => {
      const next = [...(ctx.current().rubric ?? [])];
      next[index] = input.value;
      ctx.change({ rubric: next });
    });
    s.texts.push({ el: input, read });
    const remove = h('button', { type: 'button', class: 'wf-insp__icon-button', 'data-key': `rubric:remove:${index}`, 'aria-label': m.workflow_insp_criterion_remove({ index: index + 1 }), title: m.workflow_insp_criterion_remove({ index: index + 1 }) }, icon('bx-x'));
    remove.addEventListener('click', () => {
      const next = (ctx.current().rubric ?? []).filter((_, at) => at !== index);
      ctx.change({ rubric: next }, { focus: next.length ? `rubric:remove:${Math.min(index, next.length - 1)}` : 'rubric:edit' });
    });
    return h('li', { class: 'wf-insp__criterion wf-insp__criterion--own' }, input, remove);
  });
  return section('rubric', 'bx-list-check', m.workflow_insp_rubric(), m.workflow_insp_rubric_aside(),
    h('ol', { class: 'wf-insp__criteria', 'data-scope': 'rubric' }, ...items),
    hint(m.workflow_insp_rubric_own()),
    h('div', { class: 'wf-insp__actions' },
      button('rubric:add', 'bx-plus', m.workflow_insp_rubric_add(), () => ctx.change({ rubric: [...(ctx.current().rubric ?? []), ''] }, { focus: `rubric:${own.length}` }), own.length >= CRITERIA_MAX),
      button('rubric:reset', 'bx-reset', m.workflow_insp_rubric_reset(), () => ctx.change({ rubric: undefined }, { focus: 'rubric:edit' }))));
}

function approvalSection(ctx: Ctx): HTMLElement {
  return section('approval', 'bx-shield-quarter', m.workflow_insp_approval(), null,
    toggle('gate', m.workflow_insp_gate(), m.workflow_insp_gate_hint(), ctx.step.gate === true, (on) => ctx.change({ gate: on }), 'gate'));
}

function howSection(ctx: Ctx): HTMLElement {
  const { o, step } = ctx;
  const scope = step.tests?.scope ?? 'all';
  const choices = segment('wf-insp-scope', 'wf-insp-which-label', scope, [['all', m.workflow_insp_scope_all()], ['affected', m.workflow_insp_scope_affected()]], (choice) => {
    ctx.change({ tests: { ...ctx.current().tests, scope: choice === 'all' ? undefined : choice } });
  });
  return section('how', 'bx-terminal', m.workflow_insp_how(), null,
    row(h('b', { id: 'wf-insp-which-label' }, m.workflow_insp_which()), scope === 'affected' ? m.workflow_insp_scope_affected_hint() : m.workflow_insp_scope_all_hint(), choices),
    ...warningsOf(o, 'affected_fallback'),
    row(m.workflow_insp_command(), m.workflow_insp_command_hint(), pill(scope === 'affected' ? 'testCommandAffected' : 'testCommand', true)),
    ...warningsOf(o, 'projects_without_tests'),
    hint(m.workflow_insp_check_hint()));
}

/** The `<details>` with the settings few people change. Its open state survives every drawing. */
function advanced(ctx: Ctx, summary: string, rows: HTMLElement[]): HTMLElement {
  const { s } = ctx;
  const details = h('details', { class: 'wf-insp__advanced', 'data-section': 'advanced', open: s.open.has('advanced') },
    h('summary', { class: 'wf-insp__summary', 'data-key': 'summary:advanced' },
      icon('bx-cog'),
      h('span', { class: 'wf-insp__heading' }, m.workflow_insp_advanced()),
      h('span', { class: 'wf-insp__aside' }, summary),
      icon('bx-chevron-down', 'wf-insp__chevron')),
    h('div', { class: 'wf-insp__advanced-body' }, ...rows));
  details.addEventListener('toggle', () => {
    if (details.open) s.open.add('advanced');
    else s.open.delete('advanced');
  });
  return details;
}

const boardSetting = () => m.workflow_insp_board_setting();
const columnOf = (ctx: Ctx) => ctx.step.boardState ?? STEP_TYPES[ctx.id]?.board ?? 'running';
const columnName = (column: string) => (column === 'validating' ? m.board_state_validating() : m.board_state_running());

function columnRow(ctx: Ctx): HTMLElement {
  const column = columnOf(ctx);
  return row(h('b', { id: 'wf-insp-column-label' }, m.workflow_insp_column()), m.workflow_insp_column_hint(),
    segment('wf-insp-board', 'wf-insp-column-label', column, [['running', columnName('running')], ['validating', columnName('validating')]], (choice) => ctx.change({ boardState: choice })));
}

function roundsRow(ctx: Ctx): HTMLElement {
  return row(h('b', { id: 'wf-insp-rounds-label' }, m.workflow_insp_rounds()), m.workflow_insp_rounds_hint(),
    stepper('rounds', 'wf-insp-rounds-label', ctx.step.revisionRounds ?? null, { ...ROUNDS, nullable: true },
      { less: m.workflow_insp_fewer_rounds(), more: m.workflow_insp_more_rounds(), text: (value) => (value === null ? boardSetting() : String(value)) },
      (value) => ctx.change({ revisionRounds: value })));
}

function accessRow(ctx: Ctx): HTMLElement {
  if (ctx.id === 'knowledge_update') return row(m.workflow_insp_access(), m.workflow_insp_access_knowledge_hint(), pill(m.workflow_insp_access_knowledge()));
  const writes = STEP_TYPES[ctx.id]?.kind === 'change';
  return row(m.workflow_insp_access(), writes ? m.workflow_insp_access_write_hint() : m.workflow_insp_access_read_hint(), pill(writes ? m.workflow_insp_access_write() : m.workflow_insp_access_read()));
}

/** The earlier steps that write code: where failing tests can go back to. */
function codeStepsBefore(ctx: Ctx): string[] {
  const order = ctx.o.draft.steps.map((step) => step.type);
  const at = order.indexOf(ctx.id);
  return order.slice(0, at < 0 ? order.length : at).filter((type) => WRITES_CODE.includes(type));
}

function onFailRow(ctx: Ctx): HTMLElement {
  const earlier = codeStepsBefore(ctx);
  const latest = earlier.at(-1);
  const value = ctx.step.tests?.onFail ?? 'latest';
  const choices: Array<[string, string]> = [['latest', latest ? m.workflow_insp_latest({ step: cardTitle(latest) }) : m.workflow_insp_latest_none()], ...earlier.map((type): [string, string] => [type, cardTitle(type)])];
  // A target that is no longer there stays visible; the check names the problem.
  if (!choices.some(([choice]) => choice === value)) choices.push([value, cardTitle(value)]);
  const select = h('select', { class: 'wf-insp__select', name: 'onFail', id: 'wf-insp-on-fail', 'data-key': 'select:onFail' },
    ...choices.map(([choice, text]) => h('option', { value: choice, selected: choice === value }, text)));
  select.value = value;
  select.addEventListener('change', () => ctx.change({ tests: { ...ctx.current().tests, onFail: select.value === 'latest' ? undefined : select.value } }));
  // The step names are long: the list takes the row's whole width, under its label.
  return row(h('label', { for: 'wf-insp-on-fail' }, m.workflow_insp_on_fail()), m.workflow_insp_on_fail_hint(), select, { class: 'wf-insp__row wf-insp__row--stack' });
}

function fixesRow(ctx: Ctx): HTMLElement {
  return row(h('b', { id: 'wf-insp-fixes-label' }, m.workflow_insp_fixes()), m.workflow_insp_fixes_hint(),
    stepper('fixes', 'wf-insp-fixes-label', ctx.step.tests?.fixAttempts ?? null, { ...FIXES, nullable: true },
      { less: m.workflow_insp_fewer_fixes(), more: m.workflow_insp_more_fixes(), text: (value) => (value === null ? boardSetting() : String(value)) },
      (value) => ctx.change({ tests: { ...ctx.current().tests, fixAttempts: value } })));
}

/** What Advanced holds, said on its closed summary: only what differs from the step type's own. */
function agentSummary(ctx: Ctx): string {
  const rounds = ctx.step.revisionRounds;
  return [rounds != null ? m.workflow_insp_rounds_value({ count: rounds }) : null, columnSummary(ctx) || null].filter(Boolean).join(' · ') || m.workflow_insp_defaults();
}

function columnSummary(ctx: Ctx): string {
  const column = columnOf(ctx);
  return column !== (STEP_TYPES[ctx.id]?.board ?? 'running') ? columnName(column) : '';
}

function checkSummary(ctx: Ctx): string {
  const tests = ctx.step.tests ?? {};
  return [
    tests.onFail && tests.onFail !== 'latest' ? m.workflow_insp_back_to({ step: cardTitle(tests.onFail) }) : null,
    tests.fixAttempts != null ? m.workflow_insp_fixes_value({ count: tests.fixAttempts }) : null,
    columnSummary(ctx) || null,
  ].filter(Boolean).join(' · ') || m.workflow_insp_defaults();
}

function startSections(ctx: Ctx): HTMLElement[] {
  const { s, o } = ctx;
  const name = h('input', { type: 'text', class: 'wf-insp__input', name: 'name', id: 'wf-insp-name', maxlength: String(NAME_MAX), required: true, 'aria-labelledby': 'wf-insp-h-name', 'data-key': 'text:name' });
  name.value = o.name;
  name.addEventListener('input', () => ctx.change({ name: name.value }));
  s.texts.push({ el: name, read: (next) => next.name });
  const empty = hint(m.workflow_insp_name_empty(), { id: 'wf-insp-name-hint' });
  s.updates.push((next) => {
    const blank = !next.draft.name.trim();
    name.setAttribute('aria-invalid', String(blank));
    // The hint describes the field only while it shows: a screen reader would read it out on a good name too.
    if (blank) name.setAttribute('aria-describedby', empty.id);
    else name.removeAttribute('aria-describedby');
    empty.hidden = !blank;
  });

  const descLabel = h('label', { class: 'wf-insp__label', for: 'wf-insp-description', id: 'wf-insp-description-label' }, m.workflow_insp_when_to_use());
  const description = h('textarea', {
    class: 'wf-insp__text',
    name: 'description',
    id: 'wf-insp-description',
    rows: '3',
    maxlength: String(DESCRIPTION_MAX),
    placeholder: m.workflow_insp_when_to_use_placeholder(),
    'aria-labelledby': 'wf-insp-description-label',
    'aria-describedby': 'wf-insp-description-hint',
    'data-key': 'text:description',
  });
  description.value = o.draft.description ?? '';
  description.addEventListener('input', () => ctx.change({ description: description.value }));
  s.texts.push({ el: description, read: (next) => next.draft.description ?? '' });
  const descCounter = h('span', { class: 'wf-insp__counter', 'data-counter': 'description', 'aria-hidden': 'true' });
  s.updates.push((next) => {
    descCounter.textContent = m.workflow_insp_count({ count: formatNumber((next.draft.description ?? '').length), max: formatNumber(DESCRIPTION_MAX) });
  });
  const descUnder = h('div', { class: 'wf-insp__under' }, hint(m.workflow_insp_when_to_use_hint(), { id: 'wf-insp-description-hint' }), descCounter);

  const types = h('div', { class: 'wf-insp__types', role: 'group', 'aria-labelledby': 'wf-insp-h-default-for' },
    ...WORK_TYPES.map((type) => {
      const input = h('input', { type: 'checkbox', class: 'wf-insp__type-input', name: 'defaultFor', value: type, checked: o.draft.defaultFor.includes(type), 'data-key': `defaultFor:${type}` });
      input.addEventListener('change', () => {
        const now = s.options!.draft.defaultFor;
        ctx.change({ defaultFor: WORK_TYPES.filter((t) => (t === type ? input.checked : now.includes(t))) });
      });
      return h('label', { class: `wf-insp__type wf-type-${type}` }, input, icon('bx-check', 'wf-insp__type-check'), TYPE_LABEL[type]!());
    }));

  const budget = o.draft.budget ?? DEFAULT_BUDGET;
  const details = advanced(ctx, m.workflow_budget_value({ count: budget }), [
    row(h('b', { id: 'wf-insp-budget-label' }, m.workflow_insp_budget()), m.workflow_insp_budget_hint(),
      stepper('budget', 'wf-insp-budget-label', budget, BUDGET,
        { less: m.workflow_insp_fewer_runs(), more: m.workflow_insp_more_runs(), text: (value) => String(value) },
        (value) => ctx.change({ budget: value ?? DEFAULT_BUDGET }))),
  ]);

  return [
    section('name', 'bx-rename', m.workflow_name_label(), null, name, empty, h('div', { class: 'wf-insp__field' }, descLabel, description, descUnder)),
    section('default-for', 'bx-category', m.workflow_insp_default_for(), null, types, hint(m.workflow_insp_default_for_hint())),
    section('worktree', 'bx-git-branch', m.workflow_insp_worktree(), null,
      row(m.workflow_insp_starts_from(), m.workflow_insp_starts_from_hint(), pill(m.workflow_insp_merged())),
      row(m.workflow_insp_on_conflict(), m.workflow_insp_on_conflict_hint(), pill(m.workflow_kind_automatic()))),
    details,
  ];
}

function doneSection(o: InspectorOptions): HTMLElement {
  // A workflow that ends with Planning ends in Validating: its plan becomes work items once accepted.
  const plans = STEP_TYPES[o.draft.steps.at(-1)?.type ?? '']?.kind === 'plan';
  return section('done', 'bx-flag', m.workflow_done_subtitle(), null,
    row(m.workflow_insp_final_review(), plans ? m.workflow_insp_final_review_plan() : m.workflow_insp_final_review_hint(), null),
    row(m.workflow_insp_then(), m.workflow_insp_then_hint(), pill(plans ? m.board_state_validating() : m.board_state_done())),
    plans ? h('p', { class: 'wf-insp__note' }, icon('bx-info-circle'), h('span', {}, m.workflow_insp_plan_note())) : null);
}
