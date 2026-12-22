import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoardController } from '../src/board/controller';
import { en, hu } from '../src/i18n';
import type { BoardColumn, MoveResult } from '../src/types';

const columns: BoardColumn[] = [
  { id: 'backlog', title: 'Backlog', color: '#64748b', states: ['backlog'], quickAdd: true },
  { id: 'ready', title: 'Ready', color: '#3b82f6', states: ['ready'], quickAdd: true },
  { id: 'running', title: 'Running', color: '#f97316', states: ['running'] },
];

let root: HTMLElement;
let controller: BoardController;
let onQuickAdd: ReturnType<typeof vi.fn<(columnId: string, title: string) => Promise<MoveResult>>>;

const trigger = (columnId = 'backlog') =>
  root.querySelector<HTMLElement>(`.kanban-column[data-column-id="${columnId}"] .quick-add-trigger`)!;
const input = (columnId = 'backlog') => trigger(columnId).querySelector<HTMLInputElement>('.quick-add-input')!;
const header = (columnId = 'backlog') => root.querySelector<HTMLElement>(`.kanban-column[data-column-id="${columnId}"] .kanban-column-header`)!;
const announcer = () => root.querySelector('[role="status"]')!;

function key(target: HTMLElement, k: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
}

function mount(withHandler = true): void {
  controller = new BoardController({
    root,
    columns,
    cards: [],
    messages: en,
    reducedMotion: () => true,
    ...(withHandler ? { onQuickAdd } : {}),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement('div');
  document.body.appendChild(root);
  onQuickAdd = vi.fn(async () => ({ ok: true }) as MoveResult);
  mount();
});

afterEach(() => {
  controller.destroy();
  root.remove();
  vi.useRealTimers();
});

describe('inline quick-add', () => {
  it('renders only on quickAdd columns, between the header and the card list', () => {
    expect(trigger('backlog')).toBeTruthy();
    expect(trigger('ready')).toBeTruthy();
    expect(trigger('running')).toBeNull();
    const wrapper = trigger('backlog').parentElement!;
    expect(wrapper.previousElementSibling?.classList.contains('kanban-column-header')).toBe(true);
    expect(wrapper.nextElementSibling?.classList.contains('kanban-cards')).toBe(true);
    expect(input().getAttribute('aria-label')).toBe('New task in Backlog');
  });

  it('is not rendered when the host does not handle quick-add', () => {
    controller.destroy();
    mount(false);
    expect(root.querySelector('.quick-add-trigger')).toBeNull();
  });

  it('reveals on hovering the column header and hides 200 ms after the pointer leaves', () => {
    header().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(trigger().classList.contains('active')).toBe(true);
    header().dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: trigger() }));
    vi.advanceTimersByTime(250);
    expect(trigger().classList.contains('active')).toBe(true);
    trigger().dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    vi.advanceTimersByTime(150);
    expect(trigger().classList.contains('active')).toBe(true);
    vi.advanceTimersByTime(100);
    expect(trigger().classList.contains('active')).toBe(false);
  });

  it('also reveals from the placeholder of an empty column', () => {
    const empty = root.querySelector<HTMLElement>('.kanban-cards[data-column-id="ready"] .kanban-empty')!;
    empty.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(trigger('ready').classList.contains('active')).toBe(true);
    expect(trigger('backlog').classList.contains('active')).toBe(false);
  });

  it('opens on click, submits the trimmed title on Enter and announces it', async () => {
    trigger().click();
    expect(trigger().classList.contains('editing')).toBe(true);
    expect(document.activeElement).toBe(input());
    input().value = '  Fix the login redirect  ';
    key(input(), 'Enter');
    await vi.runAllTimersAsync();
    expect(onQuickAdd).toHaveBeenCalledExactlyOnceWith('backlog', 'Fix the login redirect');
    expect(trigger().classList.contains('editing')).toBe(false);
    expect(input().value).toBe('');
    expect(announcer().textContent).toBe('“Fix the login redirect” added to Backlog');
  });

  it('passes the column so the host can create into Ready', async () => {
    trigger('ready').click();
    input('ready').value = 'Ship it';
    key(input('ready'), 'Enter');
    await vi.runAllTimersAsync();
    expect(onQuickAdd).toHaveBeenCalledWith('ready', 'Ship it');
  });

  it('ignores Enter on an empty title and a second Enter while saving', async () => {
    let finish!: (r: MoveResult) => void;
    onQuickAdd.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    trigger().click();
    key(input(), 'Enter');
    expect(onQuickAdd).not.toHaveBeenCalled();
    input().value = 'Once';
    key(input(), 'Enter');
    key(input(), 'Enter');
    expect(onQuickAdd).toHaveBeenCalledTimes(1);
    expect(trigger().classList.contains('is-saving')).toBe(true);
    expect(input().readOnly).toBe(true);
    finish({ ok: true });
    await vi.runAllTimersAsync();
    expect(trigger().classList.contains('is-saving')).toBe(false);
  });

  it('cancels on Escape without saving', async () => {
    trigger().click();
    input().value = 'Never mind';
    key(input(), 'Escape');
    await vi.runAllTimersAsync();
    expect(onQuickAdd).not.toHaveBeenCalled();
    expect(trigger().classList.contains('editing')).toBe(false);
    expect(input().value).toBe('');
  });

  it('saves what was typed when the field loses focus, and just closes when empty', async () => {
    trigger().click();
    input().value = 'Typed then clicked away';
    input().blur();
    await vi.runAllTimersAsync();
    expect(onQuickAdd).toHaveBeenCalledExactlyOnceWith('backlog', 'Typed then clicked away');

    trigger().click();
    input().blur();
    await vi.runAllTimersAsync();
    expect(onQuickAdd).toHaveBeenCalledTimes(1);
    expect(trigger().classList.contains('editing')).toBe(false);
  });

  it('keeps the title and shows the reason when the host refuses', async () => {
    onQuickAdd.mockResolvedValue({ ok: false, reason: 'Project is archived' });
    trigger().click();
    input().value = 'Keep me';
    key(input(), 'Enter');
    await vi.runAllTimersAsync();
    expect(trigger().classList.contains('editing')).toBe(true);
    expect(trigger().classList.contains('has-error')).toBe(true);
    expect(input().value).toBe('Keep me');
    expect(trigger().querySelector('.quick-add-error')?.textContent).toBe('The task could not be added: Project is archived');
    expect(announcer().textContent).toBe('The task could not be added: Project is archived');
  });

  it('treats a thrown error as a refusal', async () => {
    onQuickAdd.mockRejectedValue(new Error('offline'));
    trigger().click();
    input().value = 'Still here';
    key(input(), 'Enter');
    await vi.runAllTimersAsync();
    expect(trigger().querySelector('.quick-add-error')?.textContent).toBe('The task could not be added: offline');
  });

  it('shows an uncertain save message without claiming the task was not added', async () => {
    const reason = 'The connection is restored. Check whether the task was saved before trying again.';
    onQuickAdd.mockResolvedValue({ ok: false, reason, outcomeUnknown: true });
    trigger().click();
    input().value = 'Maybe saved';
    key(input(), 'Enter');
    await vi.runAllTimersAsync();
    expect(input().value).toBe('Maybe saved');
    expect(trigger().querySelector('.quick-add-error')?.textContent).toBe(reason);
    expect(announcer().textContent).toBe(reason);
  });

  it('does not submit again on blur after a failure, but lets Enter retry the retained draft', async () => {
    onQuickAdd.mockResolvedValueOnce({ ok: false, reason: 'offline' });
    trigger().click();
    input().value = 'Keep my draft';
    key(input(), 'Enter');
    await vi.runAllTimersAsync();
    input().blur();
    await vi.runAllTimersAsync();
    expect(onQuickAdd).toHaveBeenCalledTimes(1);
    expect(input().value).toBe('Keep my draft');
    input().focus();
    key(input(), 'Enter');
    await vi.runAllTimersAsync();
    expect(onQuickAdd).toHaveBeenCalledTimes(2);
    expect(onQuickAdd).toHaveBeenLastCalledWith('backlog', 'Keep my draft');
    expect(input().value).toBe('');
  });

  it('offers a localized retry button and prevents repeated clicks while it is saving', async () => {
    controller.setMessages(hu);
    onQuickAdd.mockResolvedValueOnce({ ok: false, reason: 'offline' });
    trigger().click();
    input().value = 'Próbáld újra';
    key(input(), 'Enter');
    await vi.runAllTimersAsync();
    const retry = trigger().querySelector<HTMLButtonElement>('.quick-add-retry');
    expect(retry).not.toBeNull();
    expect(retry!.hidden).toBe(false);
    expect(retry!.textContent).toBe('Újra');
    let finish!: (result: MoveResult) => void;
    onQuickAdd.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    retry!.focus();
    retry!.click();
    retry!.click();
    expect(onQuickAdd).toHaveBeenCalledTimes(2);
    expect(retry!.disabled).toBe(true);
    expect(input().value).toBe('Próbáld újra');
    finish({ ok: true });
    await vi.runAllTimersAsync();
    expect(retry!.hidden).toBe(true);
    expect(trigger().classList.contains('editing')).toBe(false);
  });

  it('keeps working after the board re-renders in another language', async () => {
    controller.setMessages(hu, columns.map((c) => ({ ...c, title: c.id === 'backlog' ? 'Backlog' : c.title })));
    expect(trigger().querySelector('.quick-add-placeholder span')?.textContent).toBe('Új feladat');
    trigger().click();
    input().value = 'Magyarul';
    key(input(), 'Enter');
    await vi.runAllTimersAsync();
    expect(onQuickAdd).toHaveBeenCalledWith('backlog', 'Magyarul');
    expect(announcer().textContent).toBe('„Magyarul” hozzáadva: Backlog');
  });
});
