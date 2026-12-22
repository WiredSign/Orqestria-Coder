import { afterEach, expect, it, vi } from 'vitest';
import { renderDetails } from '../app/roadmap/details';
import { renderTree } from '../app/roadmap/tree';
import { renderRoadmapPage } from '../app/roadmap';
import type { OrqestriaClient, RoadmapCriterion, RoadmapItem, RoadmapNote, RoadmapPlan, RoadmapSnapshot } from '../src/client/api';

const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text)!;
const enter = (field: HTMLElement) => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
const part = (): RoadmapItem => ({ id: 'i1', projectId: 'p1', parentId: null, position: 0, title: 'Part', description: '', kind: 'page', route: null, committed: true, origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null });
const criterion = (): RoadmapCriterion => ({ id: 'c1', projectId: 'p1', itemId: 'i1', position: 0, text: 'Original', weight: 1, weightReason: '', version: 1, createdAt: '', updatedAt: '' });
const note = (): RoadmapNote => ({ id: 'n1', projectId: 'p1', itemId: 'i1', text: 'Original', version: 1, author: 't', createdAt: '', updatedAt: '' });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

it.each(['criterion', 'note', 'weight'] as const)('keeps newer %s edits when an earlier save completes, then saves against the returned version', async (kind) => {
  const pending = deferred<RoadmapCriterion | RoadmapNote>();
  const update = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ ...criterion(), ...note(), version: 3 });
  const client = { updateRoadmapCriterion: update, updateRoadmapNote: update } as unknown as OrqestriaClient;
  const root = document.body.appendChild(document.createElement('div'));
  renderDetails(root, part(), { notes: [note()], criteria: [criterion()] }, { projectId: 'p1', client, onChanged: vi.fn() });
  (root.querySelector(kind === 'criterion' ? '.rm-criterion__text' : kind === 'note' ? '.rm-details__note-actions button' : '.rm-criterion__weight') as HTMLElement).click();
  const area = root.querySelector<HTMLElement>(kind === 'criterion' ? '.rm-criterion' : kind === 'note' ? '.rm-details__note-editor' : '.rm-weight')!;
  const field = area.querySelector<HTMLInputElement | HTMLTextAreaElement>(kind === 'weight' ? 'input[type=text]' : 'textarea')!;
  field.value = 'First';
  if (kind === 'criterion') enter(field); else button(area, 'Save').click();
  field.value = 'Second';
  pending.resolve(kind === 'note' ? { ...note(), text: 'First', version: 2 } : { ...criterion(), text: 'First', weightReason: 'First', version: 2 });
  await flush();
  expect(root.contains(field)).toBe(true);
  expect(field.value).toBe('Second');
  if (kind === 'criterion') enter(field); else button(area, 'Save').click();
  await flush();
  expect(update).toHaveBeenLastCalledWith('p1', kind === 'note' ? 'n1' : 'c1', expect.objectContaining({ expectedVersion: 2, [kind === 'weight' ? 'weightReason' : 'text']: 'Second' }));
});

it.each(['goal', 'audience', 'releaseGoal'] as const)('keeps newer %s text while its earlier plan save finishes', async (key) => {
  const pending = deferred<RoadmapPlan>();
  const snap: RoadmapSnapshot = { plan: { projectId: 'p1', goal: 'Original', audience: '', releaseGoal: '', release: 1, version: 1, updatedAt: null }, items: [], notes: [], proposals: [], archived: [], goalSuggestion: null, criteria: [], links: [], thumbnails: {}, ai: [], progress: { total: { percent: null, verified: 0, count: 0, unassessed: [] }, items: {}, criteria: {}, lost: [] }, checking: { running: [], last: null }, live: {} };
  const updateRoadmapPlan = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ ...snap.plan, [key]: 'Second', version: 3 });
  const client = { roadmap: vi.fn(async () => snap), roadmapLeftovers: vi.fn(async () => ({ branches: [], uncommitted: [], checkedAt: '' })), updateRoadmapPlan } as unknown as OrqestriaClient;
  const root = document.body.appendChild(document.createElement('div'));
  await renderRoadmapPage(root, { client, projectId: 'p1', openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() });
  if (key === 'goal') (root.querySelector('.rm-goal__text') as HTMLElement).click();
  else (root.querySelectorAll<HTMLButtonElement>('.rm-goal__more button')[key === 'audience' ? 0 : 1])!.click();
  const field = root.querySelector<HTMLTextAreaElement>(key === 'goal' ? '.rm-goal__field' : '.rm-goal__editor textarea')!;
  field.value = 'First';
  if (key === 'goal') enter(field); else button(root.querySelector('.rm-goal__editor')!, 'Save').click();
  field.value = 'Second'; pending.resolve({ ...snap.plan, [key]: 'First', version: 2 }); await flush();
  expect(root.contains(field)).toBe(true); expect(field.value).toBe('Second');
  if (key === 'goal') enter(field); else button(root.querySelector('.rm-goal__editor')!, 'Save').click();
  await flush();
  expect(updateRoadmapPlan).toHaveBeenLastCalledWith('p1', { [key]: 'Second', expectedVersion: 2 });
});

it('preserves a newer title typed while the previous title is being saved', async () => {
  const pending = deferred<RoadmapItem>(); const updateRoadmapItem = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ ...part(), title: 'Second', version: 3 });
  const root = document.body.appendChild(document.createElement('div'));
  renderTree(root, { projectId: 'p1', items: [part()], open: new Set(), client: { updateRoadmapItem } as unknown as OrqestriaClient, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn() });
  (root.querySelector('.rm-title') as HTMLElement).click();
  const field = root.querySelector<HTMLInputElement>('.rm-title-field')!;
  field.value = 'First'; enter(field); field.value = 'Second'; pending.resolve({ ...part(), title: 'First', version: 2 }); await flush();
  expect(root.contains(field)).toBe(true); expect(field.value).toBe('Second');
  enter(field); await flush();
  expect(updateRoadmapItem).toHaveBeenLastCalledWith('p1', 'i1', { title: 'Second', expectedVersion: 2 });
});

it.each(['criterion', 'part'] as const)('preserves newer text after adding a %s and gives the next addition a new idempotency key', async (kind) => {
  const pending = deferred<unknown>(); const add = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(kind === 'part' ? part() : criterion());
  let keys = 0;
  const client = { addRoadmapCriterion: add, createRoadmapItem: add, roadmapKey: () => `key-${++keys}` } as unknown as OrqestriaClient;
  const root = document.body.appendChild(document.createElement('div'));
  if (kind === 'criterion') renderDetails(root, part(), { notes: [] }, { projectId: 'p1', client, onChanged: vi.fn() });
  else renderTree(root, { projectId: 'p1', items: [], open: new Set(), client, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn() });
  button(root, kind === 'criterion' ? '+ Criterion' : '+ New main part').click();
  const field = root.querySelector<HTMLTextAreaElement>(kind === 'criterion' ? '.rm-criteria__new textarea' : '.rm-addbox textarea')!;
  field.value = 'First'; enter(field); field.value = 'Second'; pending.resolve(kind === 'part' ? part() : criterion()); await flush();
  expect(root.contains(field)).toBe(true); expect(field.value).toBe('Second');
  enter(field); await flush();
  expect(add.mock.calls).toHaveLength(2);
  expect(add.mock.calls.map((call) => call.at(-1))).toEqual(['key-1', 'key-2']);
});
