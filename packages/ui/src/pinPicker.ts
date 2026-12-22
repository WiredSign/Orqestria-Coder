/**
 * Picker for what a person pins to a work item (skills, Knowledge Base documents), in the agent
 * picker's look: the pinned things as chips with a remove button, a dashed add button and a
 * searchable panel of rows to tick. Rows that cannot be pinned (an untrusted skill, a superseded
 * document) stay visible, disabled, with the reason, so the person knows what to fix first.
 */
import { m } from '@orqestria/i18n';
import { h, icon } from './dom';

export interface PinOption {
  id: string;
  name: string;
  detail: string;
  icon: string;
  /** Why it cannot be pinned; a pinned one can still be removed. */
  unavailable?: string;
}

export interface PinPickerOptions {
  options: PinOption[];
  selected: string[];
  /** Id of the picker panel, unique in the page. */
  id: string;
  emptyText: string;
  addLabel: string;
  searchLabel: string;
  /** Chip text for a pinned id that is no longer in the options (a removed skill). */
  missingName: string;
  max: number;
  /** Called after each tick, untick or chip removal with the pinned ids. */
  onChange?: (ids: string[]) => void;
}

export interface PinPicker {
  el: HTMLElement;
  selected(): string[];
  setOpen(open: boolean): void;
}

export function createPinPicker(options: PinPickerOptions): PinPicker {
  const selected = [...new Set(options.selected)];
  const byId = new Map(options.options.map((o) => [o.id, o]));

  const chips = h('div', { class: 'skill-agent-chips' });
  const empty = h('div', { class: 'skill-agent-chips-empty' }, options.emptyText);
  const addButton = h('button', { type: 'button', class: 'skill-add-button', 'aria-expanded': 'false', 'aria-controls': options.id }, icon('bx-pin'), ` ${options.addLabel}`);
  const search = h('input', { type: 'search', class: 'skill-picker__search', placeholder: m.task_pins_search_placeholder({ label: options.searchLabel }), 'aria-label': options.searchLabel });
  const list = h('div', { class: 'skill-picker__list', role: 'group', 'aria-label': options.addLabel });
  const limit = h('p', { class: 'pin-picker__limit', hidden: true }, m.task_pins_limit({ max: options.max }));
  const done = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-check'), ` ${m.task_picker_done()}`);
  const panel = h('div', { class: 'skill-picker-panel', id: options.id, hidden: true },
    h('div', { class: 'skill-picker__search-wrap' }, icon('bx-search'), search),
    list,
    h('div', { class: 'skill-picker__footer' }, limit, done));

  const inputs = new Map<string, HTMLInputElement>();
  const rows = new Map<string, HTMLElement>();
  for (const option of options.options) {
    const input = h('input', { type: 'checkbox', class: 'skill-picker-agent__input', value: option.id, checked: selected.includes(option.id) });
    inputs.set(option.id, input);
    const row = h('label', { class: `skill-picker-agent pin-option${option.unavailable ? ' is-unavailable' : ''}`, 'data-search': `${option.name} ${option.detail}`.toLowerCase() },
      input,
      h('span', { class: 'pin-option__icon', 'aria-hidden': 'true' }, icon(option.icon)),
      h('span', { class: 'skill-picker-agent__body' },
        h('span', { class: 'skill-picker-agent__name' }, option.name),
        h('span', { class: 'skill-picker-agent__role' }, option.unavailable ?? option.detail)),
      h('span', { class: 'skill-picker-agent__check', 'aria-hidden': 'true' }, icon('bx-check')));
    rows.set(option.id, row);
    input.addEventListener('change', () => {
      const at = selected.indexOf(option.id);
      if (input.checked && at < 0) selected.push(option.id);
      if (!input.checked && at >= 0) selected.splice(at, 1);
      changed();
    });
    list.appendChild(row);
  }
  if (!options.options.length) list.appendChild(h('p', { class: 'skill-agent-chips-empty' }, m.task_pins_nothing()));

  function renderChips(): void {
    chips.replaceChildren();
    empty.hidden = selected.length > 0;
    for (const id of selected) {
      const option = byId.get(id);
      const name = option?.name ?? options.missingName;
      const remove = h('button', { type: 'button', class: 'skill-agent-chip__remove', 'aria-label': m.task_pins_unpin({ name }) }, icon('bx-x'));
      remove.addEventListener('click', () => {
        selected.splice(selected.indexOf(id), 1);
        const input = inputs.get(id);
        if (input) input.checked = false;
        changed();
      });
      chips.appendChild(h('div', { class: `skill-agent-chip pin-chip${!option || option.unavailable ? ' is-unavailable' : ''}`, title: option?.unavailable ?? '' },
        h('span', { class: 'pin-option__icon', 'aria-hidden': 'true' }, icon(option?.icon ?? 'bx-error')),
        h('span', { class: 'skill-agent-chip__text' },
          h('span', { class: 'skill-agent-chip__name' }, name),
          h('span', { class: 'skill-agent-chip__role' }, option ? option.unavailable ?? option.detail : m.task_pins_unavailable())),
        remove));
    }
  }
  /** Unavailable rows can only be unticked; at the limit, unticked rows wait for a free place. */
  function syncInputs(): void {
    const full = selected.length >= options.max;
    for (const [id, input] of inputs) {
      const option = byId.get(id)!;
      input.disabled = !input.checked && (Boolean(option.unavailable) || full);
    }
    limit.hidden = !full;
  }
  function changed(notify = true): void {
    renderChips();
    syncInputs();
    if (notify) options.onChange?.([...selected]);
  }
  const filter = () => {
    const q = search.value.trim().toLowerCase();
    for (const row of rows.values()) row.hidden = Boolean(q) && !(row.dataset.search ?? '').includes(q);
    list.scrollTop = 0;
  };
  function setOpen(open: boolean): void {
    panel.hidden = !open;
    addButton.setAttribute('aria-expanded', String(open));
    if (open) {
      search.value = '';
      filter();
      search.focus();
    }
  }
  addButton.addEventListener('click', () => setOpen(Boolean(panel.hidden)));
  done.addEventListener('click', () => setOpen(false));
  search.addEventListener('input', filter);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });
  changed(false);

  return {
    el: h('div', { class: 'pin-picker' }, chips, empty, addButton, panel),
    selected: () => [...selected],
    setOpen,
  };
}
