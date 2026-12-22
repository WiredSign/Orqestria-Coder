import { specialistRole } from '../../src/specialistLabels';
/**
 * The library of the Workflows page (docs/superpowers/specs/2026-10-19-workflows-design.md "The
 * right-hand panel", "Keyboard and screen readers"): the "Add to canvas" tab, a search box over four
 * groups (Steps, Agents, Skills, Knowledge). Every item has a drag handle, to drag a step onto an
 * arrow or the others onto a step (workflows/canvas.ts takes the drop), and an Add button for the
 * keyboard. Add reports to the page (app/workflows.ts), which asks where or which step in a dialog
 * (`chooseDialog`) and does the adding.
 */
import { m } from '@orqestria/i18n';
import type { ServerAgent, SkillInfo, WorkflowInput } from '../../src/client/api';
import { append, h, icon, normalizeText } from '../../src/dom';
import { renderAvatar } from '../../src/render/card';
import { PROVIDER_LABEL } from '../modelPicker';
import { cardTitle, kindLabel, KNOWLEDGE_SOURCES, STEP_GROUPS, skillReason, sourceLabel, STEP_TYPES, type Drop } from './model';

export interface LibraryOptions {
  draft: WorkflowInput;
  agents: ServerAgent[];
  skills: SkillInfo[];
  /** Add was pressed on a step type. */
  onAddStep(type: string): void;
  /** Add was pressed on an agent, a skill or a knowledge source. */
  onAttach(drop: Drop): void;
}

// ---------------------------------------------------------------- what a drag carries

/** What is dragged from the library. */
export type DragPayload = { kind: 'step'; type: string } | Drop;

/*
 * `text/plain` carries the payload as JSON. A drag's data cannot be read before the drop, only its
 * types, so a second, empty type says what is coming: the canvas lights an arrow for a step and a
 * card for the rest.
 */
export const DRAG_STEP = 'application/x-orqestria-step';
export const DRAG_ATTACH = 'application/x-orqestria-attach';

/** What kind of library item a drag carries, or null for anything else (files, text). */
export function dragKind(data: DataTransfer | null | undefined): 'step' | 'attach' | null {
  const types = [...(data?.types ?? [])];
  return types.includes(DRAG_STEP) ? 'step' : types.includes(DRAG_ATTACH) ? 'attach' : null;
}

/** The library item a drop brings, or null when it is not one. */
export function readDrag(data: DataTransfer | null | undefined): DragPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(data?.getData('text/plain') ?? '');
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const { kind, type, id } = value as Record<string, unknown>;
  if (kind === 'step' && typeof type === 'string') return { kind, type };
  if ((kind === 'agent' || kind === 'skill' || kind === 'source') && typeof id === 'string') return { kind, id };
  return null;
}

// ---------------------------------------------------------------- the library

/** What the library keeps between two drawings of the same host: the search box and its text. */
interface State {
  root: HTMLElement;
  search: HTMLInputElement;
  groups: HTMLElement;
  status: HTMLElement;
  signature: string;
  options: LibraryOptions;
}

const states = new WeakMap<HTMLElement, State>();

/** One row of the library. Without a payload it cannot be added, and says why in its detail. */
interface Item {
  key: string;
  name: string;
  detail: string;
  visual: HTMLElement;
  kind: string | null;
  payload: DragPayload | null;
}

/** Shows the library in `host`, or brings the one shown there up to date with the draft. */
export function renderLibrary(host: HTMLElement, options: LibraryOptions): void {
  const s = states.get(host) ?? create(host, options);
  s.options = options;
  const fresh = s.root.parentNode !== host;
  if (fresh) {
    host.replaceChildren(s.root);
    host.scrollTop = 0;
  }
  // Only what the items are drawn from: an edit of a step's settings leaves the library as it is.
  const signature = JSON.stringify([
    options.draft.steps.map((step) => step.type),
    options.agents.map((a) => [a.id, a.name, a.role, a.provider, a.active, a.avatarUrl]),
    options.skills.map((k) => [k.id, k.name, k.description, k.origin, k.projectId, k.status, k.trust, k.usable]),
  ]);
  if (signature === s.signature) return;
  s.signature = signature;
  const focused = document.activeElement instanceof HTMLElement && s.groups.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
  const scroll = host.scrollTop;
  s.groups.replaceChildren(...groups(s));
  filter(s);
  host.scrollTop = scroll;
  if (focused) [...s.groups.querySelectorAll<HTMLElement>('[data-key]')].find((el) => el.dataset.key === focused && !(el as HTMLButtonElement).disabled)?.focus({ preventScroll: true });
}

function create(host: HTMLElement, options: LibraryOptions): State {
  const search = h('input', { type: 'search', class: 'wf-lib__input', 'aria-label': m.workflow_library_search(), placeholder: m.workflow_library_search_placeholder() });
  const groupsEl = h('div', { class: 'wf-lib__groups' });
  // Says so when nothing matches; the list itself shows what does.
  const status = h('p', { class: 'wf-lib__status', role: 'status' });
  const root = h('div', { class: 'wf-lib' },
    h('p', { class: 'wf-panel__hint' }, icon('bx-pointer'), m.workflow_library_hint()),
    h('div', { class: 'wf-lib__search' }, icon('bx-search'), search),
    status,
    groupsEl);
  const s: State = { root, search, groups: groupsEl, status, signature: '', options };
  search.addEventListener('input', () => filter(s));
  // A library item dropped on the search box is not text to insert.
  root.addEventListener('drop', (event) => {
    if (dragKind(event.dataTransfer)) event.preventDefault();
  });
  states.set(host, s);
  return s;
}

/** Hides the items the search text is not in, and a group with none left. */
function filter(s: State): void {
  const query = normalizeText(s.search.value);
  let shown = 0;
  for (const group of s.groups.querySelectorAll<HTMLElement>('.wf-lib__group')) {
    const items = [...group.querySelectorAll<HTMLElement>('.wf-lib__item')];
    let left = 0;
    for (const item of items) {
      item.hidden = Boolean(query) && !item.dataset.search!.includes(query);
      if (!item.hidden) left++;
    }
    shown += left;
    group.hidden = Boolean(query) && left === 0;
  }
  const text = query && !shown ? m.workflow_library_no_match({ query: s.search.value.trim() }) : '';
  if (s.status.textContent !== text) s.status.textContent = text;
}

const providerName = (provider: string) => PROVIDER_LABEL[provider as keyof typeof PROVIDER_LABEL] ?? provider;
const iconBox = (name: string, extra = '') => h('span', { class: `wf-card__icon${extra ? ` ${extra}` : ''}`, 'aria-hidden': 'true' }, icon(name));

function groups(s: State): HTMLElement[] {
  const { draft, agents, skills } = s.options;
  const used = new Set(draft.steps.map((step) => step.type));
  const stepItems = (types: readonly string[]) => types.map((type): Item => {
    const def = STEP_TYPES[type]!;
    const taken = used.has(type);
    return { key: `step:${type}`, name: cardTitle(type), detail: taken ? m.workflow_library_used() : kindLabel(def.kind), visual: iconBox(def.icon), kind: def.kind, payload: taken ? null : { kind: 'step', type } };
  });
  const [knowledgeSteps, steps] = STEP_GROUPS.map((g) => stepItems(g.types));
  const team = agents.map((agent): Item => {
    const avatar = renderAvatar({ id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl }, '', 'wf-avatar wf-lib__avatar');
    avatar.setAttribute('aria-hidden', 'true');
    return {
      key: `agent:${agent.id}`,
      name: agent.name,
      detail: agent.active ? `${specialistRole(agent) || m.task_agents_default_role()} · ${providerName(agent.provider)}` : m.workflow_insp_inactive(),
      visual: avatar,
      kind: null,
      payload: agent.active ? { kind: 'agent', id: agent.id } : null,
    };
  });
  // A workflow belongs to no project: only global skills go on a step, as in the inspector.
  const global = skills
    .filter((skill) => skill.projectId === null && skill.status === 'available' && skill.trust !== 'blocked')
    .sort((a, b) => Number(b.usable) - Number(a.usable) || a.name.localeCompare(b.name))
    .map((skill): Item => ({
      key: `skill:${skill.id}`,
      name: skill.name,
      detail: skill.usable ? skill.description || skill.origin : skillReason(skill),
      visual: iconBox('bx-extension', 'wf-lib__icon--skill'),
      kind: null,
      payload: skill.usable ? { kind: 'skill', id: skill.id } : null,
    }));
  const sources = KNOWLEDGE_SOURCES.map((id): Item => ({ key: `source:${id}`, name: sourceLabel(id), detail: '', visual: iconBox('bx-book-open', 'wf-lib__icon--source'), kind: null, payload: { kind: 'source', id } }));
  return [
    group(s, 'knowledge-steps', m.workflow_library_knowledge_steps(), m.workflow_library_on_arrow(), knowledgeSteps!, ''),
    group(s, 'steps', m.workflow_library_steps(), m.workflow_library_on_arrow(), steps!, ''),
    group(s, 'agents', m.workflow_row_agents(), m.workflow_library_on_step(), team, m.workflow_library_agents_none()),
    group(s, 'skills', m.workflow_row_skills(), m.workflow_library_on_step(), global, m.workflow_library_skills_none()),
    group(s, 'knowledge', m.workflow_row_knowledge(), m.workflow_library_on_step(), sources, ''),
  ];
}

function group(s: State, name: string, title: string, aside: string, items: Item[], empty: string): HTMLElement {
  const id = `wf-lib-h-${name}`;
  // Not a landmark: the heading names the group, as the inspector's headings do.
  return h('div', { class: 'wf-lib__group', 'data-group': name },
    h('h3', { class: 'wf-lib__heading' }, h('span', { id }, title), h('small', {}, aside)),
    items.length ? h('ul', { class: 'wf-lib__list', 'aria-labelledby': id }, ...items.map((item) => itemView(s, item))) : h('p', { class: 'wf-lib__empty' }, empty));
}

function itemView(s: State, item: Item): HTMLElement {
  const { payload } = item;
  const add = h('button', { type: 'button', class: 'wf-lib__add', 'data-key': `add:${item.key}`, 'aria-label': m.workflow_library_add({ name: item.name }), disabled: !payload }, icon('bx-plus'), m.common_add());
  add.addEventListener('click', () => {
    if (!payload) return;
    if (payload.kind === 'step') s.options.onAddStep(payload.type);
    else s.options.onAttach(payload);
  });
  const classes = ['wf-lib__item', item.kind ? `wf-kind-${item.kind}` : '', payload ? '' : 'wf-lib__item--used'].filter(Boolean).join(' ');
  const row = h('li', { class: classes, draggable: payload ? 'true' : 'false', 'data-search': normalizeText(`${item.name} ${item.detail}`) },
    h('span', { class: 'wf-lib__grip', 'aria-hidden': 'true' }, icon('bx-grid-vertical')),
    item.visual,
    h('span', { class: 'wf-lib__text' }, h('b', { class: 'wf-lib__name' }, item.name), item.detail ? h('small', { class: 'wf-lib__detail' }, item.detail) : null),
    add);
  if (payload) {
    row.addEventListener('dragstart', (event) => {
      const data = event.dataTransfer;
      if (!data) return;
      data.setData('text/plain', JSON.stringify(payload));
      data.setData(payload.kind === 'step' ? DRAG_STEP : DRAG_ATTACH, '1');
      data.effectAllowed = 'copy';
      row.classList.add('wf-lib__item--dragging');
    });
    row.addEventListener('dragend', () => row.classList.remove('wf-lib__item--dragging'));
  }
  return row;
}

// ---------------------------------------------------------------- the Add dialogs

/** A choice in an Add dialog: an id for the answer, its text, and the card whose icon it shows. */
export interface Choice {
  id: string;
  label: string;
  /** A step type or `start`. */
  card: string;
}

let dialogCount = 0;

/**
 * A `cai-dialog` that asks one question with a list of answers ("Where should Fix plan go?",
 * "Which step?"). The keyboard starts on the first answer, the arrow keys move between them, and
 * Escape or Cancel closes it; either way the keyboard goes back to where it was. `onChoose` runs
 * after the dialog is gone.
 */
export function chooseDialog(options: { title: string; text?: string; choices: Choice[]; empty: string; onChoose(id: string): void }): HTMLDialogElement {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = `wf-choose-title-${++dialogCount}`;
  const textId = `${titleId}-text`;
  const dialog = h('dialog', { class: 'cai-dialog wf-choose', 'aria-labelledby': titleId, 'aria-describedby': options.text ? textId : null });
  let done = false;
  const finish = (id: string | null) => {
    if (done) return;
    done = true;
    if (dialog.open) dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
    if (id !== null) options.onChoose(id);
  };
  const buttons = options.choices.map((choice) => {
    const def = STEP_TYPES[choice.card];
    const kind = choice.card === 'start' ? 'start' : def?.kind ?? 'document';
    const button = h('button', { type: 'button', class: `wf-choose__option wf-kind-${kind}` },
      iconBox(choice.card === 'start' ? 'bxs-bolt' : def?.icon ?? 'bx-square'),
      h('span', {}, choice.label));
    button.addEventListener('click', () => finish(choice.id));
    return button;
  });
  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  cancel.addEventListener('click', () => finish(null));
  append(dialog,
    h('h2', { id: titleId }, options.title),
    options.text ? h('p', { class: 'wf-choose__text', id: textId }, options.text) : null,
    buttons.length ? h('ul', { class: 'wf-choose__list' }, ...buttons.map((button) => h('li', {}, button))) : h('p', { class: 'wf-choose__empty' }, options.empty),
    h('div', { class: 'cai-dialog__actions' }, cancel));
  dialog.addEventListener('keydown', (event) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (!step || at < 0) return;
    event.preventDefault();
    buttons[(at + step + buttons.length) % buttons.length]!.focus();
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    finish(null);
  });
  dialog.addEventListener('close', () => finish(null));
  document.body.append(dialog);
  dialog.showModal();
  (buttons[0] ?? cancel).focus();
  return dialog;
}
