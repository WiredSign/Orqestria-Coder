/**
 * ContentTrail's Slack-style agent picker from the skill modal (resources/views/agents/index.blade.php):
 * chosen agents as chips with a remove button, a dashed "Add Agent" button and a panel of agent
 * cards to tick. Shared by the skill editor (any number of agents) and the work
 * item modal (one lead; reviewers that can never include the lead).
 */
import { m } from '@orqestria/i18n';
import type { ServerAgent } from './client/api';
import { h, icon } from './dom';
import { renderAvatar } from './render/card';
import { specialistRole } from './specialistLabels';

export interface AgentPickerOptions {
  agents: Array<Pick<ServerAgent, 'id' | 'name' | 'role' | 'avatarUrl' | 'active'>>;
  selected: string[];
  /** Several agents (checkboxes) or exactly one (radio buttons; picking one closes the panel). */
  multiple: boolean;
  /** Optional bound from the caller's existing allocation contract; skills remain unlimited. */
  maxSelected?: number;
  /** Id of the picker panel, unique in the page. */
  id: string;
  emptyText: string;
  addLabel?: string;
  /**
   * Agents that cannot be picked, with the reason (a reviewer on the lead's provider). Their rows
   * stay in the list, disabled, so the person sees why; a picked one can still be removed.
   */
  unavailable?: Record<string, string>;
  onChange?: (ids: string[]) => void;
}

export interface AgentPicker {
  el: HTMLElement;
  selected(): string[];
  setOpen(open: boolean): void;
  /** Hides these agents and drops them from the selection (the lead among the reviewers). */
  exclude(ids: string[]): void;
}

export function createAgentPicker(options: AgentPickerOptions): AgentPicker {
  const { agents, multiple } = options;
  const selected = new Set(options.selected.filter((id) => agents.some((a) => a.id === id)));
  let excluded = new Set<string>();

  const chips = h('div', { class: 'skill-agent-chips' });
  const empty = h('div', { class: 'skill-agent-chips-empty' }, options.emptyText);
  const addButton = h('button', { type: 'button', class: 'skill-add-button', 'aria-expanded': 'false', 'aria-controls': options.id }, icon(multiple ? 'bx-plus' : 'bx-transfer-alt'), ` ${options.addLabel ?? m.task_agents_add()}`);
  const search = agents.length > 4 ? h('input', { type: 'search', class: 'skill-picker__search', placeholder: m.task_agents_search_placeholder(), 'aria-label': m.task_agents_search() }) : null;
  const list = h('div', { class: 'skill-picker__list', role: multiple ? 'group' : 'radiogroup', 'aria-label': options.addLabel ?? m.task_agents_list() });
  const done = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-check'), ` ${m.task_picker_done()}`);
  const panel = h('div', { class: 'skill-picker-panel', id: options.id, hidden: true },
    search ? h('div', { class: 'skill-picker__search-wrap' }, icon('bx-search'), search) : null,
    list,
    h('div', { class: 'skill-picker__footer' }, done));

  const inputs = new Map<string, HTMLInputElement>();
  const rows = new Map<string, HTMLElement>();
  for (const agent of agents) {
    const input = h('input', {
      type: multiple ? 'checkbox' : 'radio', name: `${options.id}-choice`, class: 'skill-picker-agent__input', value: agent.id, checked: selected.has(agent.id),
    });
    inputs.set(agent.id, input);
    const reason = options.unavailable?.[agent.id];
    const role = reason ?? `${specialistRole(agent) || m.task_agents_default_role()}${agent.active === false ? ` · ${m.task_agents_inactive()}` : ''}`;
    const row = h('label', { class: `skill-picker-agent${reason ? ' is-unavailable' : ''}`, 'data-search': `${agent.name} ${agent.role} ${specialistRole(agent)}`.toLowerCase(), title: reason ?? null },
      input,
      renderAvatar({ id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl }, agent.name, 'skill-avatar'),
      h('span', { class: 'skill-picker-agent__body' },
        h('span', { class: 'skill-picker-agent__name' }, agent.name),
        h('span', { class: 'skill-picker-agent__role' }, role)),
      h('span', { class: 'skill-picker-agent__check', 'aria-hidden': 'true' }, icon('bx-check')));
    rows.set(agent.id, row);
    input.addEventListener('change', () => {
      if (!multiple) selected.clear();
      if (input.checked) selected.add(agent.id);
      else selected.delete(agent.id);
      changed();
      if (!multiple && input.checked) setOpen(false);
    });
    list.appendChild(row);
  }
  if (!agents.length) list.appendChild(h('p', { class: 'skill-agent-chips-empty' }, m.task_agents_none()));

  function renderChips(): void {
    chips.replaceChildren();
    empty.hidden = selected.size > 0;
    for (const agent of agents.filter((a) => selected.has(a.id))) {
      const remove = h('button', { type: 'button', class: 'skill-agent-chip__remove', 'aria-label': m.task_agents_remove({ name: agent.name }) }, icon('bx-x'));
      remove.addEventListener('click', () => {
        selected.delete(agent.id);
        const input = inputs.get(agent.id);
        if (input) input.checked = false;
        changed();
      });
      chips.appendChild(h('div', { class: 'skill-agent-chip' },
        renderAvatar({ id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl }, agent.name, 'skill-avatar skill-avatar--chip'),
        h('span', { class: 'skill-agent-chip__text' },
          h('span', { class: 'skill-agent-chip__name' }, agent.name),
          h('span', { class: 'skill-agent-chip__role' }, specialistRole(agent) || m.task_agents_default_role())),
        remove));
    }
  }
  /** An unavailable agent can only be unticked. */
  function syncInputs(): void {
    for (const [id, input] of inputs) input.disabled = !input.checked && (Boolean(options.unavailable?.[id]) || (multiple && options.maxSelected !== undefined && selected.size >= options.maxSelected));
  }
  function changed(): void {
    renderChips();
    syncInputs();
    options.onChange?.([...selected]);
  }
  const filter = () => {
    const q = (search?.value ?? '').trim().toLowerCase();
    for (const [id, row] of rows) row.hidden = excluded.has(id) || (Boolean(q) && !(row.dataset.search ?? '').includes(q));
  };
  function setOpen(open: boolean): void {
    panel.hidden = !open;
    addButton.setAttribute('aria-expanded', String(open));
    if (open && search) {
      search.value = '';
      filter();
      search.focus();
    }
  }
  addButton.addEventListener('click', () => setOpen(Boolean(panel.hidden)));
  done.addEventListener('click', () => setOpen(false));
  search?.addEventListener('input', filter);
  search?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });
  renderChips();
  syncInputs();

  return {
    el: h('div', { class: 'agent-picker' }, chips, empty, addButton, panel),
    selected: () => [...selected],
    setOpen,
    exclude(ids) {
      excluded = new Set(ids);
      let dropped = false;
      for (const id of excluded) {
        if (selected.delete(id)) dropped = true;
        const input = inputs.get(id);
        if (input) input.checked = false;
      }
      filter();
      if (dropped) changed();
    },
  };
}
