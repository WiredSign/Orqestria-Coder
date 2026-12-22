/**
 * Board settings — ContentTrail's task board "Board Settings" modal, Guardrails tab, one to one
 * (resources/views/ads/task-board/index.blade.php 608–797 markup, 3687–3695 reset buttons;
 * lang/en/task_board.php labels): the info banner, one card per threshold with its icon, label,
 * description, number input, "Reset to default" button and range, then Cancel and Save Thresholds.
 *
 * Orqestria differences: the Columns tab is left out, because the board's columns are the work-item
 * state machine and cannot be configured. "Workspace" reads "project". Two descriptions say what
 * Orqestria does instead of ContentTrail: review iterations end with an alternative lead or Blocked,
 * never an automatic approval (MASTER-PRD), and "Active monitors" limits active runs, since Orqestria
 * has no continuous monitors. The reset button shows whenever the value differs from the default,
 * not only for the saved value, and out-of-range values are explained next to the field.
 *
 * Orqestria additions above the guardrails: "Agents" (how many tasks agents work on at once, which
 * is the active-runs limit, and whether a free agent pulls the next task from the Backlog) and
 * "Board columns" (the optional Review and Deploy columns).
 */
import { m } from '@orqestria/i18n';
import { ApiError, type BoardOptions, type BoardSettings, type BoardThresholdKey, type OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';

/** A label and a description read from the catalog each time, so they follow the current language. */
function localized(label: () => string, description: () => string): { label: string; description: string } {
  return {
    get label() {
      return label();
    },
    get description() {
      return description();
    },
  };
}

/** ContentTrail's task_board.threshold_* labels and descriptions, adapted where Orqestria differs. */
export const THRESHOLD_TEXT: Record<BoardThresholdKey, { label: string; description: string }> = {
  maxOpenSubtasksPerParent: localized(m.system_board_open_subtasks_label, m.system_board_open_subtasks_desc),
  maxTotalSubtasksPerParent: localized(m.system_board_total_subtasks_label, m.system_board_total_subtasks_desc),
  maxAgentExchangeRounds: localized(m.system_board_exchange_rounds_label, m.system_board_exchange_rounds_desc),
  maxSubtaskDepth: localized(m.system_board_subtask_depth_label, m.system_board_subtask_depth_desc),
  maxReviewRounds: localized(m.system_board_review_rounds_label, m.system_board_review_rounds_desc),
  maxConversationContext: localized(m.system_board_context_label, m.system_board_context_desc),
  maxCommentLength: localized(m.system_board_comment_length_label, m.system_board_comment_length_desc),
  maxActiveRuns: localized(m.system_board_active_runs_label, m.system_board_active_runs_desc),
  autoArchiveDoneDays: localized(m.system_board_auto_archive_label, m.system_board_auto_archive_desc),
  maxTaskTokensMillions: localized(m.system_board_task_tokens_label, m.system_board_task_tokens_desc),
  maxProjectDayTokensMillions: localized(m.system_board_project_tokens_label, m.system_board_project_tokens_desc),
};

/** Orqestria switches shown above ContentTrail's guardrails. */
export const OPTION_TEXT: Record<keyof BoardOptions, { label: string; description: string; icon: string }> = {
  autoPullBacklog: Object.assign(localized(m.system_board_pull_backlog_label, m.system_board_pull_backlog_desc), { icon: 'bx-git-pull-request' }),
  reviewColumn: Object.assign(localized(m.system_board_review_column_label, m.system_board_review_column_desc), { icon: 'bx-user-check' }),
  deployColumn: Object.assign(localized(m.system_board_deploy_column_label, m.system_board_deploy_column_desc), { icon: 'bx-rocket' }),
  desktopApps: Object.assign(localized(m.system_board_desktop_apps_label, m.system_board_desktop_apps_desc), { icon: 'bx-window-alt' }),
};

/** A command as one line, the way the server reads it back: words split on spaces, a word with a space quoted. */
const commandLine = (argv: string[]) => argv.map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(' ');

/** The toast after saving, in the language the page loaded with (changing the language reloads the page). */
export const SAVED_MESSAGE = m.system_board_saved();

/** Events after which the board has other columns: the go-live switch adds or removes Live, the settings Review and Deploy. */
export function changesBoardColumns(type: string): boolean {
  return type === 'golive.switched' || type === 'project.board_settings_changed';
}

export interface BoardSettingsOptions {
  client: OrqestriaClient;
  projectId: string;
  onSaved?: (settings: BoardSettings) => void;
}

/** Opens the modal at once and fills it when the project's settings arrive. */
export function openBoardSettings(options: BoardSettingsOptions): HTMLDialogElement {
  const { client, projectId } = options;
  const dialog = h('dialog', { class: 'cai-dialog board-settings', 'aria-labelledby': 'board-settings-title' });
  const close = h('button', { type: 'button', class: 'board-settings__close', 'aria-label': m.common_close() }, icon('bx-x'));
  const list = h('div', { class: 'board-settings__list' }, h('p', { class: 'board-settings__loading', role: 'status' }, m.common_loading()));
  const agentsSection = h('div', { class: 'board-settings__list' });
  const columnsSection = h('div', { class: 'board-settings__list' });
  const testingSection = h('div', { class: 'board-settings__list' });
  /** The test command to save: text, null for automatic, false for off; undefined when unchanged. */
  let testValue: () => string | false | null | undefined = () => undefined;
  const switches = new Map<keyof BoardOptions, HTMLInputElement>();
  const error = h('p', { class: 'cai-error board-settings__error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'cai-button board-settings__cancel' }, m.common_cancel());
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark board-settings__save', disabled: true }, icon('bx-save'), m.system_board_save());

  const form = h('form', { method: 'dialog', novalidate: true },
    h('header', { class: 'board-settings__header' }, h('h2', { id: 'board-settings-title' }, m.system_board_title()), close),
    h('div', { class: 'board-settings__body' },
      h('h3', { class: 'board-settings__section' }, m.system_board_agents()),
      agentsSection,
      h('h3', { class: 'board-settings__section' }, m.system_board_columns()),
      columnsSection,
      h('h3', { class: 'board-settings__section' }, m.system_board_testing()),
      testingSection,
      h('h3', { class: 'board-settings__section' }, m.system_board_guardrails()),
      h('div', { class: 'board-settings__info' },
        icon('bx-info-circle'),
        h('span', {}, m.system_board_info())),
      list,
      error),
    h('footer', { class: 'board-settings__footer' }, cancel, save));
  dialog.appendChild(form);
  document.body.appendChild(dialog);

  const inputs = new Map<BoardThresholdKey, { input: HTMLInputElement; meta: BoardSettings['thresholds'][number]; message: HTMLElement }>();
  const dismiss = () => {
    dialog.close();
    dialog.remove();
  };
  close.addEventListener('click', dismiss);
  cancel.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });

  const switchRow = (key: keyof BoardOptions, checked: boolean) => {
    const text = OPTION_TEXT[key];
    const id = `board-option-${key}`;
    const input = h('input', { type: 'checkbox', role: 'switch', id, class: 'board-settings__switch', checked, 'aria-describedby': `${id}-desc` });
    switches.set(key, input);
    return h('div', { class: 'board-settings__row', 'data-key': key },
      h('div', { class: 'board-settings__main' },
        h('div', { class: 'board-settings__label-group' },
          h('span', { class: 'board-settings__icon' }, icon(text.icon)),
          h('div', { class: 'board-settings__text' },
            h('label', { class: 'board-settings__label', for: id }, text.label),
            h('div', { class: 'board-settings__desc', id: `${id}-desc` }, text.description))),
        h('div', { class: 'board-settings__controls' }, input)));
  };

  /**
   * The test command: what the project's files give, a field for a command of the project's own, and
   * a switch for a suite that cannot run here. Saved only when changed, so saving the guardrails never
   * rewrites it.
   */
  const testRow = (tests: BoardSettings['tests']) => {
    const id = 'board-test-command';
    const found = tests.detected.kind === 'none' ? null : commandLine(tests.detected.argv);
    const detected = tests.detected.kind === 'command' ? m.system_board_test_command_detected({ command: found! })
      : tests.detected.kind === 'unsafe' ? m.system_board_test_command_unsafe({ command: found! })
      : m.system_board_test_command_none();
    const input = h('input', {
      type: 'text', id, class: 'board-settings__input board-settings__input--command', spellcheck: 'false', autocomplete: 'off', maxlength: '1000',
      value: tests.command ? commandLine(tests.command) : '',
      placeholder: tests.detected.kind === 'command' ? found! : m.system_board_test_command_automatic(),
      'aria-describedby': `${id}-desc`,
    });
    const run = h('input', { type: 'checkbox', role: 'switch', class: 'board-settings__switch', checked: !tests.off, 'aria-label': m.system_board_test_command_run(), 'aria-describedby': `${id}-desc` });
    const reset = h('button', { type: 'button', class: 'board-settings__reset', title: m.system_board_test_command_reset(), 'aria-label': m.system_board_test_command_reset() }, icon('bx-reset'));
    const desc = h('div', { class: 'board-settings__desc', id: `${id}-desc` });
    const sync = () => {
      input.disabled = !run.checked;
      reset.hidden = !run.checked || input.value.trim() === '';
      desc.textContent = run.checked ? detected : m.system_board_test_command_off();
    };
    reset.addEventListener('click', () => {
      input.value = '';
      sync();
      input.focus();
    });
    input.addEventListener('input', sync);
    run.addEventListener('change', sync);
    sync();
    const initial = { off: tests.off, text: input.value.trim() };
    testValue = () => {
      const text = input.value.trim();
      if (!run.checked) return initial.off ? undefined : false;
      return !initial.off && text === initial.text ? undefined : text || null;
    };
    return h('div', { class: 'board-settings__row', 'data-key': 'testCommand' },
      h('div', { class: 'board-settings__main' },
        h('div', { class: 'board-settings__label-group' },
          h('span', { class: 'board-settings__icon' }, icon('bx-test-tube')),
          h('div', { class: 'board-settings__text' },
            h('label', { class: 'board-settings__label', for: id }, m.system_board_test_command_label()),
            desc,
            tests.database ? approvedDatabase(tests.database) : null)),
        h('div', { class: 'board-settings__controls' }, run, input, reset)));
  };

  /** The database a person approved for the tests, with the way to take the approval back at once. */
  const approvedDatabase = (database: NonNullable<BoardSettings['tests']['database']>) => {
    const withdraw = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.system_board_test_database_withdraw());
    withdraw.addEventListener('click', async () => {
      withdraw.disabled = true;
      error.textContent = '';
      try {
        const settings = await client.withdrawTestDatabase(projectId);
        testingSection.replaceChildren(testRow(settings.tests));
      } catch (err) {
        error.textContent = err instanceof ApiError ? err.message : String(err);
        withdraw.disabled = false;
      }
    });
    return h('div', { class: 'board-settings__desc', 'data-key': 'testDatabase' }, m.system_board_test_database(database), ' ', withdraw);
  };

  const render = (settings: BoardSettings) => {
    inputs.clear();
    switches.clear();
    const rows = settings.thresholds.map((meta) => {
      const text = THRESHOLD_TEXT[meta.key];
      const id = `board-threshold-${meta.key}`;
      const input = h('input', {
        type: 'number', id, name: meta.key, class: 'board-settings__input', inputmode: 'numeric',
        min: meta.min, max: meta.max, step: 1, value: settings.values[meta.key],
        'aria-labelledby': `${id}-label`, 'aria-describedby': `${id}-desc ${id}-range ${id}-message`,
      });
      const reset = h('button', { type: 'button', class: 'board-settings__reset', title: m.system_board_reset_title({ value: meta.default }), 'aria-label': m.system_board_reset_label({ label: text.label, value: meta.default }) }, icon('bx-reset'));
      const message = h('p', { class: 'board-settings__message', id: `${id}-message` });
      const sync = () => {
        reset.hidden = input.value === String(meta.default);
      };
      reset.addEventListener('click', () => {
        input.value = String(meta.default);
        input.removeAttribute('aria-invalid');
        message.textContent = '';
        sync();
        input.focus();
      });
      input.addEventListener('input', () => {
        input.removeAttribute('aria-invalid');
        message.textContent = '';
        sync();
      });
      sync();
      inputs.set(meta.key, { input, meta, message });
      return h('div', { class: 'board-settings__row', 'data-key': meta.key },
        h('div', { class: 'board-settings__main' },
          h('div', { class: 'board-settings__label-group' },
            h('span', { class: 'board-settings__icon' }, icon(meta.icon)),
            h('div', { class: 'board-settings__text' },
              h('label', { class: 'board-settings__label', id: `${id}-label`, for: id }, text.label),
              h('div', { class: 'board-settings__desc', id: `${id}-desc` }, text.description))),
          h('div', { class: 'board-settings__controls' },
            input,
            reset,
            h('span', { class: 'board-settings__range', id: `${id}-range` }, `${meta.min}–${meta.max}`))),
        message);
    });
    const capacity = rows.find((r) => r.dataset.key === 'maxActiveRuns');
    agentsSection.replaceChildren(...(capacity ? [capacity] : []), switchRow('autoPullBacklog', settings.options.autoPullBacklog));
    columnsSection.replaceChildren(switchRow('reviewColumn', settings.options.reviewColumn), switchRow('deployColumn', settings.options.deployColumn));
    testingSection.replaceChildren(testRow(settings.tests), switchRow('desktopApps', settings.options.desktopApps));
    list.replaceChildren(...rows.filter((r) => r !== capacity));
    save.disabled = false;
  };

  /** Whole numbers in range, as ContentTrail's form validation requires; the first bad field gets focus. */
  const collect = (): (Partial<Record<BoardThresholdKey, number>> & Partial<BoardOptions> & { testCommand?: string | false | null }) | null => {
    const values: Partial<Record<BoardThresholdKey, number>> & Partial<BoardOptions> & { testCommand?: string | false | null } = {};
    let firstInvalid: HTMLInputElement | null = null;
    for (const [key, { input, meta, message }] of inputs) {
      const raw = input.value.trim();
      const value = Number(raw);
      if (raw === '' || !Number.isInteger(value) || value < meta.min || value > meta.max) {
        input.setAttribute('aria-invalid', 'true');
        message.textContent = m.system_board_invalid({ label: THRESHOLD_TEXT[key].label, min: meta.min, max: meta.max });
        firstInvalid ??= input;
        continue;
      }
      values[key] = value;
    }
    if (firstInvalid) {
      firstInvalid.focus();
      return null;
    }
    for (const [key, input] of switches) (values as Record<string, number | boolean>)[key] = input.checked;
    const test = testValue();
    if (test !== undefined) values.testCommand = test;
    return values;
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    const values = collect();
    if (!values) return;
    save.disabled = true;
    try {
      const saved = await client.saveBoardSettings(projectId, values);
      dismiss();
      showToast(m.system_board_saved());
      options.onSaved?.(saved);
    } catch (failure) {
      save.disabled = false;
      const field = failure instanceof ApiError ? (failure.details as { field?: BoardThresholdKey } | undefined)?.field : undefined;
      const target = field ? inputs.get(field) : undefined;
      if (target) {
        target.input.setAttribute('aria-invalid', 'true');
        target.message.textContent = failure instanceof ApiError ? failure.message : String(failure);
        target.input.focus();
      } else {
        error.textContent = failure instanceof ApiError ? failure.message : String(failure);
      }
    }
  });

  dialog.showModal();
  client.boardSettings(projectId).then(render, (failure: unknown) => {
    list.replaceChildren();
    error.textContent = failure instanceof ApiError ? failure.message : String(failure);
  });
  return dialog;
}

/** ContentTrail shows the saved message as a flash after the form posts; here it is a short toast. */
function showToast(text: string): void {
  document.querySelector('.board-settings-toast')?.remove();
  const toast = h('div', { class: 'board-settings-toast', role: 'status' }, icon('bx-check-circle'), h('span', {}, text));
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}
