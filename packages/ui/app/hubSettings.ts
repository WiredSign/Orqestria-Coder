/**
 * Agent Hub task settings — the gear next to the composer's send button. One card per setting,
 * each with what it does, in the look of ContentTrail's Board settings modal (boardSettings.ts):
 * what happens when you give a task, the planning views, review rounds, automatic restarts, the
 * reviewer's strictness, and merging the finished work into the main branch.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type HubSettingsInfo, type HubTaskSettings, type ReviewStrictness } from '../src/client/api';
import { h, icon } from '../src/dom';

const ON_TASK: Array<{ value: HubTaskSettings['onTask']; label: string; text: string }> = [
  { value: 'ask', get label() { return m.hub_settings_ask_label(); }, get text() { return m.hub_settings_ask_text(); } },
  { value: 'go', get label() { return m.hub_settings_go_label(); }, get text() { return m.hub_settings_go_text(); } },
];

/** The reviewer's strictness levels; label and text follow the current language when read. */
export const STRICTNESS: Array<{ value: ReviewStrictness; label: string; text: string }> = [
  { value: 'lenient', get label() { return m.hub_settings_lenient_label(); }, get text() { return m.hub_settings_lenient_text(); } },
  { value: 'balanced', get label() { return m.hub_settings_balanced_label(); }, get text() { return m.hub_settings_balanced_text(); } },
  { value: 'strict', get label() { return m.hub_settings_strict_label(); }, get text() { return m.hub_settings_strict_text(); } },
  { value: 'maximalist', get label() { return m.hub_settings_maximalist_label(); }, get text() { return m.hub_settings_maximalist_text(); } },
];

interface Row {
  icon: string;
  label: string;
  text: string;
  control: HTMLElement;
}

function row(r: Row): HTMLElement {
  return h('div', { class: 'board-settings__row hub-settings__row' },
    h('div', { class: 'board-settings__main' },
      h('div', { class: 'board-settings__label-group' },
        h('div', { class: 'board-settings__icon' }, icon(r.icon)),
        h('div', { class: 'board-settings__text' }, h('span', { class: 'board-settings__label' }, r.label), h('p', { class: 'board-settings__desc' }, r.text)))),
    h('div', { class: 'hub-settings__control' }, r.control));
}

/** A stepped slider with the steps' names under it (the composer's effort slider look). */
function stepped(steps: string[], value: number, onChange: (index: number) => void, label: string): HTMLElement {
  const range = h('input', { type: 'range', class: 'hub-effort__range', min: 0, max: steps.length - 1, step: 1, value, 'aria-label': label });
  const ticks = h('div', { class: 'hub-effort__ticks' });
  const show = (i: number) => {
    range.style.setProperty('--pos', `${steps.length > 1 ? (i / (steps.length - 1)) * 100 : 0}%`);
    range.setAttribute('aria-valuetext', steps[i]!);
    ticks.querySelectorAll('button').forEach((b, j) => b.classList.toggle('is-active', j === i));
  };
  steps.forEach((step, i) => {
    const tick = h('button', { type: 'button', class: 'hub-effort__tick' }, step);
    tick.addEventListener('click', () => {
      range.value = String(i);
      show(i);
      onChange(i);
    });
    ticks.appendChild(tick);
  });
  range.addEventListener('input', () => {
    show(Number(range.value));
    onChange(Number(range.value));
  });
  show(value);
  return h('div', { class: 'hub-settings__stepped' }, range, ticks);
}

const numbers = (min: number, max: number) => Array.from({ length: max - min + 1 }, (_, i) => String(min + i));

/** Opens the modal at once and fills it when the settings arrive; resolves with the saved settings. */
export function openHubSettings(client: OrqestriaClient, projectId: string, onSaved?: (settings: HubTaskSettings) => void): HTMLDialogElement {
  const dialog = h('dialog', { class: 'cai-dialog board-settings hub-settings', 'aria-labelledby': 'hub-settings-title' });
  const close = h('button', { type: 'button', class: 'board-settings__close', 'aria-label': m.common_close() }, icon('bx-x'));
  const body = h('div', { class: 'board-settings__body' }, h('p', { class: 'board-settings__loading', role: 'status' }, m.common_loading()));
  const error = h('p', { class: 'cai-error board-settings__error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button board-settings__cancel' }, m.common_cancel());
  const reset = h('button', { type: 'button', class: 'cai-button hub-settings__reset', disabled: true }, icon('bx-reset'), m.hub_settings_defaults());
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark board-settings__save', disabled: true }, icon('bx-save'), m.common_save());
  const form = h('form', { method: 'dialog', class: 'board-settings__form' },
    h('div', { class: 'board-settings__header' }, h('h2', { id: 'hub-settings-title' }, icon('bx-cog'), ` ${m.hub_settings_title()}`), close),
    body,
    h('div', { class: 'board-settings__footer' }, error, reset, cancel, save));
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  const shut = () => {
    dialog.close();
    dialog.remove();
  };
  close.addEventListener('click', shut);
  cancel.addEventListener('click', shut);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    shut();
  });
  dialog.showModal();

  let info: HubSettingsInfo | null = null;
  let draft: HubTaskSettings | null = null;
  const render = () => {
    if (!info || !draft) return;
    const d = draft;
    const segmented = h('div', { class: 'hub-settings__segmented', role: 'radiogroup', 'aria-label': m.hub_settings_on_task() });
    const onTaskText = h('p', { class: 'hub-settings__hint' }, ON_TASK.find((o) => o.value === d.onTask)!.text);
    for (const option of ON_TASK) {
      const b = h('button', { type: 'button', class: `hub-settings__segment${d.onTask === option.value ? ' is-active' : ''}`, role: 'radio', 'aria-checked': d.onTask === option.value ? 'true' : 'false' }, option.label);
      b.addEventListener('click', () => {
        d.onTask = option.value;
        render();
      });
      segmented.appendChild(b);
    }
    const [pMin, pMax] = info.limits.planningOpinions;
    const [rMin, rMax] = info.limits.reviewRounds;
    const [sMin, sMax] = info.limits.restarts;
    const strictIndex = STRICTNESS.findIndex((s) => s.value === d.strictness);
    const strictText = h('p', { class: 'hub-settings__hint' }, STRICTNESS[strictIndex]!.text);
    const branchSelect = h('select', { class: 'board-settings__input hub-settings__select', 'aria-label': m.hub_settings_branch(), disabled: !d.mergeAtEnd });
    const main = info.branches.main;
    branchSelect.appendChild(h('option', { value: '' }, m.hub_settings_branch_main({ branch: main })));
    for (const branch of info.branches.branches.filter((b) => b !== main)) branchSelect.appendChild(h('option', { value: branch }, branch));
    if (d.mergeBranch && !info.branches.branches.includes(d.mergeBranch)) branchSelect.appendChild(h('option', { value: d.mergeBranch }, m.hub_settings_branch_missing({ branch: d.mergeBranch })));
    branchSelect.value = d.mergeBranch && d.mergeBranch !== main ? d.mergeBranch : '';
    branchSelect.addEventListener('change', () => {
      d.mergeBranch = branchSelect.value || null;
      dirty();
    });
    const mergeSwitch = h('input', { type: 'checkbox', class: 'board-settings__switch', role: 'switch', 'aria-label': m.hub_settings_merge_at_end(), checked: d.mergeAtEnd });
    mergeSwitch.addEventListener('change', () => {
      d.mergeAtEnd = mergeSwitch.checked;
      branchSelect.disabled = !d.mergeAtEnd;
      dirty();
    });

    body.replaceChildren(
      h('div', { class: 'board-settings__info' }, icon('bx-info-circle'), h('span', {}, m.hub_settings_info())),
      h('h3', { class: 'board-settings__section' }, m.hub_settings_giving()),
      h('div', { class: 'board-settings__list' },
        row({ icon: 'bx-git-branch', label: m.hub_settings_on_task(), text: m.hub_settings_on_task_text(), control: h('div', {}, segmented, onTaskText) }),
        row({
          icon: 'bx-conversation', label: m.hub_planning_views(),
          text: m.hub_settings_planning_text(),
          control: stepped(numbers(pMin, pMax), d.planningOpinions - pMin, (i) => { d.planningOpinions = pMin + i; dirty(); }, m.hub_planning_views()),
        })),
      h('h3', { class: 'board-settings__section' }, m.hub_settings_review()),
      h('div', { class: 'board-settings__list' },
        row({
          icon: 'bx-check-double', label: m.hub_settings_rounds(),
          text: m.hub_settings_rounds_text(),
          control: stepped(numbers(rMin, rMax), d.reviewRounds - rMin, (i) => { d.reviewRounds = rMin + i; dirty(); }, m.hub_settings_rounds()),
        }),
        row({
          icon: 'bx-revision', label: m.hub_settings_restarts(),
          text: m.hub_settings_restarts_text(),
          control: stepped(numbers(sMin, sMax), d.restarts - sMin, (i) => { d.restarts = sMin + i; dirty(); }, m.hub_settings_restarts()),
        }),
        row({
          icon: 'bx-shield-quarter', label: m.hub_settings_strictness(),
          text: m.hub_settings_strictness_text(),
          control: h('div', {}, stepped(STRICTNESS.map((s) => s.label), strictIndex, (i) => { d.strictness = STRICTNESS[i]!.value; strictText.textContent = STRICTNESS[i]!.text; dirty(); }, m.hub_settings_strictness()), strictText),
        })),
      h('h3', { class: 'board-settings__section' }, m.hub_settings_at_end()),
      h('div', { class: 'board-settings__list' },
        row({
          icon: 'bx-git-merge', label: m.hub_settings_merge(),
          text: m.hub_settings_merge_text({ branch: main }),
          control: h('div', { class: 'hub-settings__merge' }, mergeSwitch, branchSelect),
        })),
    );
    dirty();
  };
  const dirty = () => {
    if (!info || !draft) return;
    save.disabled = false;
    reset.disabled = JSON.stringify(draft) === JSON.stringify(info.defaults);
  };
  reset.addEventListener('click', () => {
    if (!info) return;
    draft = { ...info.defaults };
    render();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!draft) return;
    save.disabled = true;
    error.textContent = '';
    try {
      const saved = await client.updateHubSettings(projectId, draft);
      onSaved?.(saved);
      shut();
    } catch (e) {
      error.textContent = e instanceof ApiError ? e.message : String(e);
      save.disabled = false;
    }
  });
  void client.hubSettings(projectId).then((loaded) => {
    info = loaded;
    draft = { ...loaded.settings };
    render();
  }, (e: unknown) => {
    body.replaceChildren(h('p', { class: 'cai-error', role: 'alert' }, e instanceof ApiError ? e.message : String(e)));
  });
  return dialog;
}
