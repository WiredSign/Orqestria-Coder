import { m } from '@orqestria/i18n';
import { afterEach, expect, it, vi } from 'vitest';
import { ScheduledTasksPage } from '../app/scheduledTasks';
import { closeHoverCards } from '../app/gitHoverCard';
import { ApiError, type OrqestriaClient } from '../src/client/api';
import type { ScheduledTask } from '../../server/src/scheduledTaskTypes';

const turn = () => new Promise(resolve => setTimeout(resolve, 0));
afterEach(() => { closeHoverCards(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.useRealTimers(); });
const template: ScheduledTask = { id: 's1', projectId: 'p1', title: 'Weekly security check', description: '', taskType: 'task', priority: 'high', workflow: 'task', leadAgentId: 'a1', reviewerAgentIds: ['a2'], recurrenceAmount: 1, recurrenceInterval: 'weeks', startsAt: '2026-11-02T08:00:00.000Z', deadlineAmount: 2, deadlineUnit: 'days', active: true, version: 1, nextRunAt: '2026-11-02T08:00:00.000Z', lastGeneratedAt: null, lastError: null, generatedCount: 0, archivedAt: null };
function setup(overrides: Record<string, unknown> = {}) {
  const client = {
    scheduledTasks: vi.fn(async () => [template]),
    projectAgents: vi.fn(async () => [{ id: 'a1', name: 'Atlas', avatarUrl: '/agents/atlas.webp', active: true, activeInProject: true }, { id: 'a2', name: 'Maya', avatarUrl: '/agents/maya.webp', active: true, activeInProject: true }]),
    workflows: vi.fn(async () => [{ key: 'task', name: 'Full workflow', defaultFor: ['task'], steps: [], archivedAt: null }]),
    createScheduledTask: vi.fn(async () => template),
    updateScheduledTask: vi.fn(async () => template),
    scheduledTaskHistory: vi.fn(async () => []),
    ...overrides,
  };
  const root = document.createElement('div'); document.body.append(root);
  const openAgent = vi.fn();
  const page = new ScheduledTasksPage(root, client as unknown as OrqestriaClient, vi.fn(), openAgent);
  return { root, page, client, openAgent };
}

it('shows real schedule data and a failed pause keeps the switch on with its error', async () => {
  const { page, root, client } = setup({ updateScheduledTask: vi.fn(async () => { throw new Error('Request refused'); }) });
  await page.show('p1');
  expect(root.textContent).toContain('Weekly security check');
  expect(root.querySelector(`[aria-label="${m.git_card_open_agent({ name: 'Atlas' })}"]`)).not.toBeNull();
  expect(root.querySelector(`[aria-label="${m.git_card_open_agent({ name: 'Maya' })}"]`)).not.toBeNull();
  const toggle = root.querySelector<HTMLInputElement>('[role=switch]')!;
  toggle.checked = false; toggle.dispatchEvent(new Event('change')); await turn();
  expect(client.updateScheduledTask).toHaveBeenCalledWith('p1', 's1', { active: false, expectedVersion: 1 });
  expect(toggle.checked).toBe(true);
  expect(root.textContent).toContain('Request refused');
  page.hide();
});

it('uses existing profile pictures in separate lead and overlapping reviewer stacks and opens the selected profile', async () => {
  const { page, root, openAgent } = setup({
    scheduledTasks: vi.fn(async () => [{ ...template, reviewerAgentIds: ['a2', 'a3'] }]),
    projectAgents: vi.fn(async () => [
      { id: 'a1', name: 'Atlas', avatarUrl: '/agents/atlas.webp', active: true, activeInProject: true },
      { id: 'a2', name: 'Maya', avatarUrl: '/agents/maya.webp', active: true, activeInProject: true },
      { id: 'a3', name: 'Orion', avatarUrl: '/agents/orion.webp', active: true, activeInProject: true },
    ]),
  });
  await page.show('p1');
  const groups = root.querySelectorAll('.scheduled-agent-stack');
  expect(groups).toHaveLength(2);
  expect(groups[0]!.querySelectorAll('button')).toHaveLength(1);
  expect(groups[1]!.querySelectorAll('button')).toHaveLength(2);
  expect([...groups[1]!.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['/agents/maya.webp', '/agents/orion.webp']);
  const maya = groups[1]!.querySelector<HTMLButtonElement>('button')!;
  expect(maya.getAttribute('aria-label')).toBe(m.git_card_open_agent({ name: 'Maya' }));
  maya.click();
  expect(openAgent).toHaveBeenCalledExactlyOnceWith('a2');
  page.hide();
});

it('shows names in the shared tooltip on hover and keyboard focus, and clears it on Escape and navigation', async () => {
  const { page, root } = setup();
  await page.show('p1');
  const maya = root.querySelector<HTMLButtonElement>(`button[aria-label="${m.git_card_open_agent({ name: 'Maya' })}"]`);
  expect(maya).not.toBeNull();
  vi.useFakeTimers();
  maya!.dispatchEvent(new MouseEvent('mouseenter'));
  await vi.advanceTimersByTimeAsync(400);
  expect(document.querySelector('[role=tooltip]')?.textContent).toContain('Maya');
  expect(maya!.getAttribute('aria-describedby')).toBe(document.querySelector('[role=tooltip]')!.id);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(document.querySelector('[role=tooltip]')).toBeNull();
  maya!.focus();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector('[role=tooltip]')?.textContent).toContain('Maya');
  page.hide();
  expect(document.querySelector('[role=tooltip]')).toBeNull();
});

it('keeps unavailable assignments visible without opening a nonexistent profile', async () => {
  const { page, root, openAgent } = setup({ projectAgents: vi.fn(async () => []) });
  await page.show('p1');
  expect(root.querySelectorAll(`.scheduled-agent-stack [aria-label="${m.schedule_unavailable()}"]`)).toHaveLength(2);
  expect(root.querySelector('.scheduled-agent-stack button')).toBeNull();
  expect(openAgent).not.toHaveBeenCalled();
  page.hide();
});

it('a failed list remains an error and never becomes an empty success', async () => {
  const { root, page } = setup({ scheduledTasks: vi.fn(async () => { throw new Error('Runtime offline'); }) });
  await page.show('p1');
  expect(root.querySelector('[role=alert]')?.textContent).toBe('Runtime offline');
  expect(root.textContent).not.toContain(m.schedule_empty());
  page.hide();
});

it('explains an unavailable schedule endpoint and can retry after the runtime is updated', async () => {
  const { root, page } = setup({ scheduledTasks: vi.fn()
    .mockRejectedValueOnce(new ApiError(404, 'not_found', 'No such route', null))
    .mockResolvedValueOnce([]) });
  await page.show('p1');
  expect(root.querySelector('[role=alert]')?.textContent).toContain('Update and restart Orqestria');
  expect(root.textContent).not.toContain(m.schedule_empty());
  expect(root.querySelector<HTMLAnchorElement>('a[href="#/board"]')).not.toBeNull();
  root.querySelector<HTMLButtonElement>('button')!.click();
  await turn();
  expect(root.querySelector('[role=alert]')).toBeNull();
  expect(root.textContent).toContain(m.schedule_empty());
  page.hide();
});

it('lets a person create the first recurring task from the illustrated empty state', async () => {
  const { root, page } = setup({ scheduledTasks: vi.fn(async () => []) });
  await page.show('p1');
  expect(root.querySelector('.scheduled-empty h3')?.textContent).toBe(m.schedule_empty());
  expect(root.querySelector('.scheduled-empty [aria-hidden="true"]')).not.toBeNull();
  expect(root.querySelector('.scheduled-empty p')?.textContent).toContain('New task');
  expect(root.querySelector('table')).toBeNull();
  root.querySelector<HTMLButtonElement>(`button[aria-label="${m.schedule_new()}"]`)!.click();
  expect(document.querySelector<HTMLDialogElement>('.scheduled-dialog')?.open).toBe(true);
  expect(document.querySelector<HTMLInputElement>('#scheduled-form [name=title]')?.value).toBe('');
  page.hide();
});

it('switching projects discards the old project response', async () => {
  let complete!: (value: ScheduledTask[]) => void;
  const { root, page } = setup({ scheduledTasks: vi.fn((id: string) => id === 'p1' ? new Promise(resolve => { complete = resolve; }) : Promise.resolve([])) });
  const old = page.show('p1');
  await page.show('p2');
  complete([template]); await old;
  expect(root.textContent).toContain(m.schedule_empty());
  expect(root.textContent).not.toContain(template.title);
  page.hide();
});

it('submits the complete edited schedule without losing seconds or fixed agents', async () => {
  const original = { ...template, startsAt: '2026-11-02T08:00:33.000Z' };
  const { root, page, client } = setup({ scheduledTasks: vi.fn(async () => [original]) });
  await page.show('p1');
  root.querySelector<HTMLButtonElement>('.scheduled-action--edit')!.click();
  const form = document.querySelector<HTMLFormElement>('#scheduled-form')!;
  form.querySelector<HTMLInputElement>('[name=title]')!.value = 'Updated security check';
  form.dispatchEvent(new Event('submit', { cancelable: true })); await turn();
  expect(client.updateScheduledTask).toHaveBeenCalledWith('p1', 's1', expect.objectContaining({ title: 'Updated security check', startsAt: original.startsAt, leadAgentId: 'a1', reviewerAgentIds: ['a2'], priority: 'high', expectedVersion: 1 }));
  page.hide();
});

it('uses the existing task agent picker and reviewer wording instead of a separate checkbox UI', async () => {
  const { root, page, client } = setup();
  await page.show('p1');
  root.querySelector<HTMLButtonElement>('.scheduled-action--edit')!.click();
  const form = document.querySelector<HTMLFormElement>('#scheduled-form')!;
  expect(form.querySelectorAll('.agent-picker')).toHaveLength(2);
  expect(form.textContent).toContain(m.task_meta_reviewers());
  const reviewer = form.querySelector<HTMLInputElement>('#scheduled-reviewer-picker input[value=a2]')!;
  expect(reviewer.checked).toBe(true);
  expect(form.querySelector<HTMLInputElement>('#scheduled-reviewer-picker input[value=a1]')!.closest('label')!.hidden).toBe(true);
  form.querySelector<HTMLButtonElement>(`button[aria-label="${m.task_agents_remove({ name: 'Maya' })}"]`)!.click();
  form.dispatchEvent(new Event('submit', { cancelable: true })); await turn();
  expect(client.updateScheduledTask).toHaveBeenCalledWith('p1', 's1', expect.objectContaining({ leadAgentId: 'a1', reviewerAgentIds: [] }));
  page.hide();
});

it('lets a person remove a selected reviewer who is no longer available', async () => {
  const { root, page, client } = setup({ projectAgents: vi.fn(async () => [
    { id: 'a1', name: 'Atlas', active: true, activeInProject: true },
    { id: 'a2', name: 'Maya', active: false, activeInProject: true },
  ]) });
  await page.show('p1');
  root.querySelector<HTMLButtonElement>('.scheduled-action--edit')!.click();
  const form = document.querySelector<HTMLFormElement>('#scheduled-form')!;
  const unavailable = form.querySelector<HTMLInputElement>('#scheduled-reviewer-picker input[value=a2]');
  expect(unavailable).not.toBeNull();
  expect(unavailable!.checked).toBe(true);
  unavailable!.click();
  form.dispatchEvent(new Event('submit', { cancelable: true })); await turn();
  expect(client.updateScheduledTask).toHaveBeenCalledWith('p1', 's1', expect.objectContaining({ reviewerAgentIds: [] }));
  page.hide();
});

it('finishing a pause after a project switch does not return to the previous project', async () => {
  let complete!: (value: ScheduledTask) => void;
  const { root, page, client } = setup({
    scheduledTasks: vi.fn(async (id: string) => id === 'p1' ? [template] : []),
    updateScheduledTask: vi.fn(() => new Promise(resolve => { complete = resolve; })),
  });
  await page.show('p1');
  root.querySelector<HTMLInputElement>('[role=switch]')!.click();
  await page.show('p2');
  complete({ ...template, active: false }); await turn();
  expect(client.scheduledTasks).toHaveBeenCalledTimes(2);
  expect(root.textContent).not.toContain(template.title);
  page.hide();
});

it('keeps the creation key after an uncertain outcome, even if the form is edited', async () => {
  const { page, client } = setup({ createScheduledTask: vi.fn(async () => { throw new Error('Response lost'); }) });
  await page.show('p1', true);
  const form = document.querySelector<HTMLFormElement>('#scheduled-form')!;
  const title = form.querySelector<HTMLInputElement>('[name=title]')!;
  title.value = 'Security check';
  form.dispatchEvent(new Event('submit', { cancelable: true })); await turn();
  title.value = 'Security check corrected';
  form.dispatchEvent(new Event('submit', { cancelable: true })); await turn();
  const calls = client.createScheduledTask.mock.calls as unknown as Array<[string, unknown, string]>;
  expect(calls).toHaveLength(2);
  expect(calls[1]![2]).toBe(calls[0]![2]);
  page.hide();
});

it('limits reviewer selection to the four reviewers supported by task allocation', async () => {
  const { root, page } = setup({ projectAgents: vi.fn(async () => Array.from({ length: 6 }, (_, i) => ({ id: `a${i + 1}`, name: `Agent ${i + 1}`, active: true, activeInProject: true }))) });
  await page.show('p1');
  root.querySelector<HTMLButtonElement>('.scheduled-action--edit')!.click();
  const choices = [...document.querySelectorAll<HTMLInputElement>('#scheduled-reviewer-picker input')].filter(input => input.type === 'checkbox' && input.value !== 'a1');
  for (const choice of choices.slice(1, 4)) choice.click();
  expect(choices[4]!.disabled).toBe(true);
  choices[0]!.click();
  expect(choices[4]!.disabled).toBe(false);
  page.hide();
});
