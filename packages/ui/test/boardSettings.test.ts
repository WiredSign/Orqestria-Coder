import { afterEach, describe, expect, it, vi } from 'vitest';
import { changesBoardColumns, openBoardSettings, SAVED_MESSAGE, THRESHOLD_TEXT } from '../app/boardSettings';
import { ApiError, type BoardSettings, type OrqestriaClient } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const THRESHOLDS: BoardSettings['thresholds'] = [
  { key: 'maxOpenSubtasksPerParent', default: 5, min: 1, max: 20, icon: 'bx-subdirectory-right' },
  { key: 'maxTotalSubtasksPerParent', default: 8, min: 2, max: 30, icon: 'bx-layer' },
  { key: 'maxAgentExchangeRounds', default: 4, min: 1, max: 10, icon: 'bx-transfer' },
  { key: 'maxSubtaskDepth', default: 2, min: 1, max: 5, icon: 'bx-sort-down' },
  { key: 'maxReviewRounds', default: 3, min: 1, max: 10, icon: 'bx-check-double' },
  { key: 'maxConversationContext', default: 15, min: 5, max: 50, icon: 'bx-conversation' },
  { key: 'maxCommentLength', default: 10000, min: 1000, max: 50000, icon: 'bx-text' },
  { key: 'maxActiveRuns', default: 10, min: 1, max: 50, icon: 'bx-broadcast' },
  { key: 'autoArchiveDoneDays', default: 20, min: 1, max: 365, icon: 'bx-archive-in' },
];
const defaults = () => Object.fromEntries(THRESHOLDS.map((t) => [t.key, t.default])) as BoardSettings['values'];
const OPTIONS: BoardSettings['options'] = { autoPullBacklog: true, reviewColumn: false, deployColumn: false, desktopApps: false };
const TESTS: BoardSettings['tests'] = { command: null, off: false, detected: { kind: 'command', argv: ['npm', 'run', 'test'] }, database: null };
const settings = (values: Partial<BoardSettings['values']> = {}, options: Partial<BoardSettings['options']> = {}, tests: BoardSettings['tests'] = TESTS): BoardSettings => ({ values: { ...defaults(), ...values }, thresholds: THRESHOLDS, options: { ...OPTIONS, ...options }, tests });

afterEach(() => {
  document.querySelectorAll('dialog, .board-settings-toast').forEach((d) => d.remove());
  vi.useRealTimers();
});

const dialog = () => document.querySelector('dialog.board-settings') as HTMLDialogElement | null;
const row = (key: string) => dialog()!.querySelector(`.board-settings__row[data-key="${key}"]`) as HTMLElement;
const input = (key: string) => row(key).querySelector('input') as HTMLInputElement;
const reset = (key: string) => row(key).querySelector('.board-settings__reset') as HTMLButtonElement;
const submit = () => dialog()!.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
const type = (key: string, value: string) => {
  input(key).value = value;
  input(key).dispatchEvent(new Event('input'));
};

async function open(loaded: BoardSettings = settings(), save = vi.fn(async (_id: string, values: Partial<BoardSettings['values']>) => settings(values))) {
  const client = { boardSettings: vi.fn(async () => loaded), saveBoardSettings: save } as unknown as OrqestriaClient;
  const onSaved = vi.fn();
  openBoardSettings({ client, projectId: 'p1', onSaved });
  await tick();
  return { client, save, onSaved };
}

describe('Board settings modal (ContentTrail guardrails)', () => {
  it('shows every threshold in ContentTrail’s order with its icon, label, description, value and range', async () => {
    const { client } = await open(settings({ maxReviewRounds: 5 }));
    expect((client.boardSettings as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('p1');
    const d = dialog()!;
    expect(d.open).toBe(true);
    expect(d.querySelector('#board-settings-title')!.textContent).toBe('Board Settings');
    expect(d.querySelector('.board-settings__info')!.textContent).toBe('These limits protect this project from runaway AI loops and resource overload. Each threshold applies to this project only.');
    expect([...d.querySelectorAll('.board-settings__section')].map((x) => x.textContent)).toEqual(['Agents', 'Board columns', 'Testing', 'Guardrails']);
    // Agents: how many tasks at once, and the Backlog switch; then the column switches.
    const lists = [...d.querySelectorAll('.board-settings__list')];
    expect(lists.map((l) => [...l.querySelectorAll('.board-settings__row')].map((r) => (r as HTMLElement).dataset.key))).toEqual([
      ['maxActiveRuns', 'autoPullBacklog'],
      ['reviewColumn', 'deployColumn'],
      ['testCommand', 'desktopApps'],
      ['maxOpenSubtasksPerParent', 'maxTotalSubtasksPerParent', 'maxAgentExchangeRounds', 'maxSubtaskDepth', 'maxReviewRounds', 'maxConversationContext', 'maxCommentLength', 'autoArchiveDoneDays'],
    ]);
    expect(row('maxActiveRuns').querySelector('.board-settings__label')!.textContent).toBe('Tasks agents work on at once');
    const rows = [...lists[3]!.querySelectorAll('.board-settings__row')];
    expect(rows.map((r) => r.querySelector('.board-settings__label')!.textContent)).toEqual([
      'Open subtasks / parent', 'Total subtasks / parent', 'Agent exchange rounds', 'Subtask depth', 'Review iterations',
      'Conversation context', 'Comment max length', 'Auto-archive after (days)',
    ]);
    expect(rows.map((r) => r.querySelector('.board-settings__range')!.textContent)).toEqual(['1–20', '2–30', '1–10', '1–5', '1–10', '5–50', '1000–50000', '1–365']);
    expect(rows.map((r) => (r.querySelector('input') as HTMLInputElement).value)).toEqual(['5', '8', '4', '2', '5', '15', '10000', '20']);
    expect(rows.map((r) => r.querySelector('.board-settings__icon .bx')!.className)).toEqual(THRESHOLDS.filter((t) => t.key !== 'maxActiveRuns').map((t) => `bx ${t.icon}`));
    // Switches show the saved options.
    const sw = (key: string) => row(key).querySelector('input[role="switch"]') as HTMLInputElement;
    expect([sw('autoPullBacklog').checked, sw('reviewColumn').checked, sw('deployColumn').checked]).toEqual([true, false, false]);
    expect(row('maxReviewRounds').querySelector('.board-settings__desc')!.textContent).toBe(THRESHOLD_TEXT.maxReviewRounds.description);
    expect(THRESHOLD_TEXT.maxReviewRounds.description).toContain('Never auto-approved');
    // Each input is labelled and described for screen readers.
    const field = input('maxCommentLength');
    expect(field.getAttribute('min')).toBe('1000');
    expect(field.getAttribute('max')).toBe('50000');
    expect(d.querySelector(`#${field.getAttribute('aria-labelledby')}`)!.textContent).toBe('Comment max length');
    expect(field.getAttribute('aria-describedby')!.split(' ')).toHaveLength(3);
  });

  it('shows Reset to default only for a value that differs from the default, and resets it', async () => {
    await open(settings({ maxReviewRounds: 5 }));
    expect(reset('maxReviewRounds').hidden).toBe(false);
    expect(reset('maxReviewRounds').title).toBe('Reset to default: 3');
    expect(reset('maxSubtaskDepth').hidden).toBe(true);
    reset('maxReviewRounds').click();
    expect(input('maxReviewRounds').value).toBe('3');
    expect(reset('maxReviewRounds').hidden).toBe(true);
    type('maxSubtaskDepth', '4');
    expect(reset('maxSubtaskDepth').hidden).toBe(false);
  });

  it('saves all thresholds, closes, and shows the saved message', async () => {
    const { save, onSaved } = await open();
    type('maxAgentExchangeRounds', '6');
    type('autoArchiveDoneDays', '90');
    submit();
    await tick();
    expect(save).toHaveBeenCalledWith('p1', { ...defaults(), maxAgentExchangeRounds: 6, autoArchiveDoneDays: 90, ...OPTIONS });
    expect(dialog()).toBeNull();
    expect((onSaved.mock.calls[0]![0] as BoardSettings).values).toMatchObject({ maxAgentExchangeRounds: 6, autoArchiveDoneDays: 90 });
    const toast = document.querySelector('.board-settings-toast')!;
    expect(toast.textContent).toBe(SAVED_MESSAGE);
    expect(toast.getAttribute('role')).toBe('status');
  });

  it('saves the switches with the limits', async () => {
    const save = vi.fn(async (_id: string, values: Record<string, unknown>) => settings({}, values as Partial<BoardSettings['options']>));
    await open(settings({}, { reviewColumn: true }), save);
    const sw = (key: string) => row(key).querySelector('input[role="switch"]') as HTMLInputElement;
    expect(sw('reviewColumn').checked).toBe(true);
    sw('autoPullBacklog').click();
    sw('deployColumn').click();
    type('maxActiveRuns', '3');
    submit();
    await tick();
    expect(save).toHaveBeenCalledWith('p1', { ...defaults(), maxActiveRuns: 3, autoPullBacklog: false, reviewColumn: true, deployColumn: true, desktopApps: false });
  });

  const command = () => row('testCommand').querySelector('input[type="text"]') as HTMLInputElement;
  const runTests = () => row('testCommand').querySelector('input[role="switch"]') as HTMLInputElement;
  const testDesc = () => row('testCommand').querySelector('.board-settings__desc')!.textContent;

  it('shows the test command: what automatic finds, with the found command as the placeholder', async () => {
    await open();
    expect(testDesc()).toBe('Found automatically: npm run test. Type another command to use it instead.');
    expect(command().value).toBe('');
    expect(command().placeholder).toBe('npm run test');
    expect(runTests().checked).toBe(true);
    expect(reset('testCommand').hidden).toBe(true);
  });

  it('says plainly when there are no tests, or tests that are not run', async () => {
    await open(settings({}, {}, { command: null, off: false, detected: { kind: 'none' }, database: null }));
    expect(testDesc()).toBe('No test command was detected. Existing tests can be run by setting their command here.');
    expect(command().placeholder).toBe('Automatic');
    dialog()!.remove();
    await open(settings({}, {}, { command: null, off: false, detected: { kind: 'unsafe', argv: ['php', 'artisan', 'test'], reason: 'resets_database' }, database: null }));
    expect(testDesc()).toBe('Tests found (php artisan test) but not run: they would reset a database.');
  });

  it('shows the database a person approved for the tests, and takes the approval back at once', async () => {
    const approved: BoardSettings['tests'] = { command: null, off: false, detected: { kind: 'command', argv: ['php', 'artisan', 'test'], database: { connection: 'pgsql', database: 'shop_test' } }, database: { connection: 'pgsql', database: 'shop_test' } };
    const { client } = await open(settings({}, {}, approved));
    const withdrawn = settings({}, {}, { command: null, off: false, detected: { kind: 'unsafe', argv: ['php', 'artisan', 'test'], reason: 'resets_database', database: { connection: 'pgsql', database: 'shop_test' } }, database: null });
    (client as unknown as { withdrawTestDatabase: unknown }).withdrawTestDatabase = vi.fn(async () => withdrawn);
    const line = () => row('testCommand').querySelector('[data-key="testDatabase"]') as HTMLElement | null;
    expect(line()!.textContent).toContain('Approved test database: “shop_test” (pgsql). The tests may empty it.');
    line()!.querySelector('button')!.click();
    await tick(); await tick();
    expect(client.withdrawTestDatabase).toHaveBeenCalledWith('p1');
    expect(line()).toBeNull();
    expect(testDesc()).toBe('Tests found (php artisan test) but not run: they would reset a database.');
    // No approval, no line.
    dialog()!.remove();
    await open(settings());
    expect(line()).toBeNull();
  });

  it('saves a typed test command, and goes back to automatic with the reset button', async () => {
    const { save } = await open(settings({}, {}, { command: ['make', 'check'], off: false, detected: { kind: 'none' }, database: null }));
    expect(command().value).toBe('make check');
    expect(reset('testCommand').hidden).toBe(false);
    reset('testCommand').click();
    expect(command().value).toBe('');
    expect(reset('testCommand').hidden).toBe(true);
    command().value = '  npm test  ';
    command().dispatchEvent(new Event('input'));
    submit();
    await tick();
    expect(save).toHaveBeenCalledWith('p1', expect.objectContaining({ testCommand: 'npm test' }));
  });

  it('leaves the project’s own command alone when only a guardrail is saved', async () => {
    const { save } = await open(settings({}, {}, { command: ['sh', '-c', 'npm test && npm run lint'], off: false, detected: { kind: 'none' }, database: null }));
    expect(command().value).toBe('sh -c "npm test && npm run lint"');
    type('maxReviewRounds', '4');
    submit();
    await tick();
    expect(save.mock.calls[0]![1]).not.toHaveProperty('testCommand');
  });

  it('switches the tests off for a suite that cannot run here, and back on', async () => {
    const { save } = await open();
    runTests().click();
    expect(command().disabled).toBe(true);
    expect(testDesc()).toBe('Tests are switched off for this project; changes are tried out with screenshots only.');
    submit();
    await tick();
    expect(save).toHaveBeenCalledWith('p1', expect.objectContaining({ testCommand: false }));

    const back = await open(settings({}, {}, { command: null, off: true, detected: { kind: 'command', argv: ['npm', 'run', 'test'] }, database: null }));
    expect(runTests().checked).toBe(false);
    runTests().click();
    submit();
    await tick();
    expect(back.save).toHaveBeenCalledWith('p1', expect.objectContaining({ testCommand: null }));
  });

  it('removes the saved message after a few seconds', async () => {
    const { save } = await open();
    vi.useFakeTimers();
    submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalled();
    expect(document.querySelector('.board-settings-toast')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(4000);
    expect(document.querySelector('.board-settings-toast')).toBeNull();
  });

  it('explains out-of-range, fractional and empty values next to the field and sends nothing', async () => {
    const { save } = await open();
    type('maxReviewRounds', '11');
    type('maxCommentLength', '1500.5');
    type('maxSubtaskDepth', '');
    submit();
    await tick();
    expect(save).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
    expect(input('maxReviewRounds').getAttribute('aria-invalid')).toBe('true');
    expect(row('maxReviewRounds').querySelector('.board-settings__message')!.textContent).toBe('Review iterations must be a whole number between 1 and 10.');
    expect(row('maxCommentLength').querySelector('.board-settings__message')!.textContent).toBe('Comment max length must be a whole number between 1000 and 50000.');
    expect(row('maxSubtaskDepth').querySelector('.board-settings__message')!.textContent).toBe('Subtask depth must be a whole number between 1 and 5.');
    expect(document.activeElement).toBe(input('maxSubtaskDepth'));
    expect(row('maxOpenSubtasksPerParent').querySelector('.board-settings__message')!.textContent).toBe('');

    // Correcting a field clears its message.
    type('maxReviewRounds', '10');
    expect(input('maxReviewRounds').hasAttribute('aria-invalid')).toBe(false);
    expect(row('maxReviewRounds').querySelector('.board-settings__message')!.textContent).toBe('');
  });

  it('shows the runtime’s refusal on the field it names, and stays open', async () => {
    const save = vi.fn(async () => {
      throw new ApiError(400, 'validation_error', 'maxActiveRuns must be a whole number between 1 and 50', { field: 'maxActiveRuns', min: 1, max: 50 });
    });
    await open(settings(), save);
    submit();
    await tick();
    expect(dialog()).not.toBeNull();
    expect(row('maxActiveRuns').querySelector('.board-settings__message')!.textContent).toBe('maxActiveRuns must be a whole number between 1 and 50');
    expect(input('maxActiveRuns').getAttribute('aria-invalid')).toBe('true');
    expect((dialog()!.querySelector('.board-settings__save') as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows other errors under the list, and loading failures', async () => {
    const save = vi.fn(async () => {
      throw new ApiError(0, 'runtime_unreachable', 'The Orqestria runtime is not running', null);
    });
    await open(settings(), save);
    submit();
    await tick();
    expect(dialog()!.querySelector('.board-settings__error')!.textContent).toBe('The Orqestria runtime is not running');
    dialog()!.remove();

    const client = { boardSettings: vi.fn(async () => {
      throw new ApiError(404, 'not_found', 'Project not found', null);
    }) } as unknown as OrqestriaClient;
    openBoardSettings({ client, projectId: 'gone' });
    expect(dialog()!.querySelector('.board-settings__loading')!.textContent).toBe('Loading…');
    expect((dialog()!.querySelector('.board-settings__save') as HTMLButtonElement).disabled).toBe(true);
    await tick();
    expect(dialog()!.querySelector('.board-settings__error')!.textContent).toBe('Project not found');
    expect(dialog()!.querySelectorAll('.board-settings__row')).toHaveLength(0);
    expect((dialog()!.querySelector('.board-settings__save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('closes without saving on Cancel, the close button and Escape', async () => {
    const { save } = await open();
    (dialog()!.querySelector('.board-settings__cancel') as HTMLButtonElement).click();
    expect(dialog()).toBeNull();
    await open();
    (dialog()!.querySelector('.board-settings__close') as HTMLButtonElement).click();
    expect(dialog()).toBeNull();
    await open();
    dialog()!.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(dialog()).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
});

describe('events that change the board columns', () => {
  it('the go-live switch and a board settings change reload the columns, other events do not', () => {
    expect(changesBoardColumns('golive.switched')).toBe(true);
    expect(changesBoardColumns('project.board_settings_changed')).toBe(true);
    expect(changesBoardColumns('golive.published')).toBe(false);
    expect(changesBoardColumns('work_item.state_changed')).toBe(false);
  });
});
