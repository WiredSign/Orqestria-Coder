import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderRoadmapPage, roadmapOnEvent } from '../app/roadmap';
import { saveWithRetry } from '../app/roadmap/state';
import { ApiError, type OrqestriaClient, type RoadmapPlan, type RoadmapSnapshot } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

const plan = (over: Partial<RoadmapPlan> = {}): RoadmapPlan => ({ projectId: 'p1', goal: '', audience: '', releaseGoal: '', release: 1, version: 3, updatedAt: null, ...over });
const snapshot = (over: Partial<RoadmapSnapshot> = {}): RoadmapSnapshot => ({ plan: plan(), items: [], notes: [], proposals: [], archived: [], goalSuggestion: null, criteria: [], links: [], thumbnails: {}, ai: [], progress: { total: { percent: null, verified: 0, count: 0, unassessed: [] }, items: {}, criteria: {}, lost: [] }, checking: { running: [], last: null }, live: {}, ...over });

function setup(over: Partial<OrqestriaClient> = {}, snap: RoadmapSnapshot = snapshot()) {
  const root = document.createElement('div');
  document.body.append(root);
  const updateRoadmapPlan = vi.fn(async (_p: string, patch: { goal?: string }) => plan({ ...patch, version: 4 }));
  const client = {
    roadmap: vi.fn(async () => snap),
    roadmapLeftovers: vi.fn(async () => ({ branches: [], uncommitted: [], checkedAt: '' })),
    updateRoadmapPlan,
    ...over,
  } as unknown as OrqestriaClient;
  const deps = { client, projectId: 'p1', openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() };
  return { root, client, deps, updateRoadmapPlan };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe('Roadmap page top', () => {
  it('opens the linked part and its details even under a folded ancestor', async () => {
    const common = { projectId: 'p1', position: 0, description: '', kind: 'capability' as const, route: null, committed: true,
      origin: 'person' as const, sources: [], createdBy: 'test', version: 1, createdAt: '', updatedAt: '', archivedAt: null };
    const { root, deps } = setup({}, snapshot({ items: [
      { ...common, id: 'parent', parentId: null, title: 'Accounts' },
      { ...common, id: 'child', parentId: 'parent', title: 'Profile' },
      { ...common, id: 'linked', parentId: 'child', title: 'Notes' },
    ] }));
    await renderRoadmapPage(root, { ...deps, itemId: 'linked' });
    const target = root.querySelector<HTMLElement>('[data-id="linked"] > .rm-row');
    expect(target).not.toBeNull();
    expect(document.activeElement).toBe(target);
    expect(root.querySelector('[data-id="linked"] > .rm-details-slot')).not.toBeNull();
    await renderRoadmapPage(root, deps);
    expect(root.querySelector('[data-id="linked"] > .rm-row')).not.toBeNull();
  });

  it('a click on a row outside its title opens the details and a second click closes them, without folding', async () => {
    const common = { projectId: 'p1', position: 0, description: '', kind: 'capability' as const, route: null, committed: true,
      origin: 'person' as const, sources: [], createdBy: 'test', version: 1, createdAt: '', updatedAt: '', archivedAt: null };
    const { root, deps } = setup({}, snapshot({ items: [
      { ...common, id: 'parent', parentId: null, title: 'Deadlines', kind: 'group' },
      { ...common, id: 'child', parentId: 'parent', title: 'Calendar' },
    ] }));
    localStorage.clear();
    await renderRoadmapPage(root, { ...deps, itemId: 'child' });
    root.querySelector('[data-id="child"] .rm-details__close')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const row = () => root.querySelector<HTMLElement>('[data-id="parent"] > .rm-row')!;
    const slot = () => root.querySelector('[data-id="parent"] > .rm-details-slot');
    expect(slot()).toBeNull();
    row().click();
    expect(slot()).not.toBeNull();
    expect(root.querySelector('[data-id="child"] > .rm-row')).not.toBeNull();
    row().click();
    expect(slot()).toBeNull();
    expect(root.querySelector('[data-id="child"] > .rm-row')).not.toBeNull();
    (row().querySelector('.rm-title') as HTMLElement).click();
    expect(slot()).toBeNull();
  });

  it('puts the project moodboard after the complete Roadmap and archived sections', async () => {
    const request = vi.fn(async () => ({ projectId: 'p1', references: [], design: null, revisions: [], proposals: [], jobs: [], selectionFingerprint: 'empty' }));
    const { root, deps } = setup({ request } as never);
    await renderRoadmapPage(root, deps);
    await tick();
    const children = [...root.querySelector('.rm-page')!.children];
    expect(children.at(-1)?.classList.contains('mb-panel')).toBe(true);
    expect(children.at(-2)?.classList.contains('rm-archived-slot')).toBe(true);
    expect(request.mock.calls).toEqual([['GET', '/api/projects/p1/review'], ['GET', '/api/projects/p1/moodboard']]);
  });

  it('shows merged work whose Roadmap update failed and opens the affected task', async () => {
    const { root, deps } = setup({}, snapshot({ maintenance: [{ id: 'change-1', workItemId: 'task-1', title: 'Remove exports', reason: 'The plan changed while this work was running.' }] }));
    await renderRoadmapPage(root, deps);
    const alert = root.querySelector('.rm-maintenance[role="alert"]');
    expect(alert?.textContent).toContain('The code was merged, but the Roadmap update needs attention.');
    expect(alert?.textContent).toContain('The plan changed while this work was running.');
    (alert?.querySelector('button') as HTMLButtonElement).click();
    expect(deps.openWorkItem).toHaveBeenCalledWith('task-1');
    expect(root.querySelectorAll('.rm-maintenance button')).toHaveLength(1);
  });

  it('renders conflict reasons as text and removes the warning after a resolved snapshot', async () => {
    const badText = '<img src=x onerror=alert(1)>';
    const { root, deps, client } = setup({}, snapshot({ maintenance: [{ id: 'change-1', workItemId: 'task-1', title: badText, reason: badText }] }));
    await renderRoadmapPage(root, deps);
    expect(root.querySelector('.rm-maintenance img')).toBeNull();
    expect(root.querySelector('.rm-maintenance')?.textContent).toContain(badText);
    vi.mocked(client.roadmap).mockResolvedValue(snapshot({ maintenance: [] }));
    await renderRoadmapPage(root, deps);
    expect(root.querySelector('.rm-maintenance')).toBeNull();
  });

  it('shows the goal, the two editors and the unmeasured strip', async () => {
    const { root, deps } = setup({}, snapshot({ plan: plan({ goal: 'Egyszerű ügyfélnyilvántartó.' }) }));
    await renderRoadmapPage(root, deps);
    expect(root.querySelector('.rm-goal__label')?.textContent).toBe('What are we building?');
    expect(root.querySelector('.rm-goal__text')?.textContent).toBe('Egyszerű ügyfélnyilvántartó.');
    expect([...root.querySelectorAll('.rm-goal__more button')].map((b) => b.textContent)).toEqual(['Who is it for?', 'Goal of the first version']);
    expect(root.querySelector('.rm-strip__title')?.textContent).toBe('First version · not measured yet');
    expect(root.querySelector('.rm-strip__own--compact')).not.toBeNull();
    const how = root.querySelector<HTMLButtonElement>('.rm-strip__own .rm-link')!;
    expect(how.textContent).toBe('How do we count?');
    how.click();
    expect(root.querySelector<HTMLElement>('.rm-strip__how')!.hidden).toBe(false);
  });

  it('edits the goal in place: Enter saves, Escape restores', async () => {
    const { root, deps, updateRoadmapPlan } = setup({}, snapshot({ plan: plan({ goal: 'Régi cél.' }) }));
    await renderRoadmapPage(root, deps);
    (root.querySelector('.rm-goal__text') as HTMLElement).click();
    const field = root.querySelector('.rm-goal textarea') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(field);
    field.value = 'Új cél.';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(root.querySelector('.rm-goal__text')?.textContent).toBe('Régi cél.');
    expect(updateRoadmapPlan).not.toHaveBeenCalled();

    (root.querySelector('.rm-goal__text') as HTMLElement).click();
    const again = root.querySelector('.rm-goal textarea') as HTMLTextAreaElement;
    again.value = 'Új cél.';
    again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    expect(updateRoadmapPlan).toHaveBeenCalledWith('p1', { goal: 'Új cél.', expectedVersion: 3 });
    expect(root.querySelector('.rm-goal__text')?.textContent).toBe('Új cél.');
  });

  it("offers the brief's opening while the goal is empty", async () => {
    const { root, deps, updateRoadmapPlan } = setup({}, snapshot({ goalSuggestion: 'Egy ügyfélnyilvántartó. Kis irodáknak készül.' }));
    await renderRoadmapPage(root, deps);
    expect(root.querySelector('.rm-goal__suggestion')?.textContent).toContain('From the project brief: Egy ügyfélnyilvántartó. Kis irodáknak készül.');
    const use = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Use this') as HTMLButtonElement;
    use.click();
    await tick();
    expect(updateRoadmapPlan).toHaveBeenCalledWith('p1', { goal: 'Egy ügyfélnyilvántartó. Kis irodáknak készül.', expectedVersion: 3 });
  });

  it('opens the audience editor under the goal and saves it', async () => {
    const { root, deps, updateRoadmapPlan } = setup({}, snapshot({ plan: plan({ audience: 'Kis irodák' }) }));
    await renderRoadmapPage(root, deps);
    ([...root.querySelectorAll('button')].find((b) => b.textContent === 'Who is it for?') as HTMLButtonElement).click();
    const field = root.querySelector('.rm-goal__editor textarea') as HTMLTextAreaElement;
    expect(field.value).toBe('Kis irodák');
    field.value = 'Kis irodák és egyéni vállalkozók';
    ([...root.querySelectorAll('.rm-goal__editor button')].find((b) => b.textContent === 'Save') as HTMLButtonElement).click();
    await tick();
    expect(updateRoadmapPlan).toHaveBeenCalledWith('p1', { audience: 'Kis irodák és egyéni vállalkozók', expectedVersion: 3 });
  });

  it('ignores a late load after the project changed', async () => {
    let release!: (s: RoadmapSnapshot) => void;
    const slow = new Promise<RoadmapSnapshot>((r) => (release = r));
    const roadmap = vi.fn((projectId: string) => (projectId === 'p1' ? slow : Promise.resolve(snapshot({ plan: plan({ projectId: 'p2', goal: 'A második projekt célja.' }) }))));
    const { root, deps } = setup({ roadmap } as unknown as Partial<OrqestriaClient>);
    const first = renderRoadmapPage(root, deps);
    await renderRoadmapPage(root, { ...deps, projectId: 'p2' });
    release(snapshot({ plan: plan({ goal: 'Az első projekt célja.' }) }));
    await first;
    expect(root.querySelector('.rm-goal__text')?.textContent).toBe('A második projekt célja.');
  });

  it('asks for a project when none is open', async () => {
    const { root, deps } = setup();
    await renderRoadmapPage(root, { ...deps, projectId: null });
    expect(root.textContent).toContain('Open a project to see its Roadmap.');
  });
});

describe('reloads and typing', () => {
  it('a reload waits while a note is being typed in the details', async () => {
    const item = { id: 'i1', projectId: 'p1', parentId: null, position: 0, title: 'Ügyfelek', description: '', kind: 'group', route: null, committed: true, origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null };
    const { root, deps, client } = setup({}, snapshot({ items: [item as never] }));
    await renderRoadmapPage(root, deps);
    (root.querySelector('.rm-dots') as HTMLButtonElement).click();
    ([...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === 'Details') as HTMLButtonElement).click();
    const note = root.querySelector('.rm-details__new-note textarea') as HTMLTextAreaElement;
    note.value = 'Félig megírt jegyzet';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    roadmapOnEvent('work_item.state_changed');
    await new Promise((r) => setTimeout(r, 400));
    expect(client.roadmap).toHaveBeenCalledTimes(1);
    expect((root.querySelector('.rm-details__new-note textarea') as HTMLTextAreaElement).value).toBe('Félig megírt jegyzet');
  });

  it('open details without typing do not hold back a reload', async () => {
    const item = { id: 'i1', projectId: 'p1', parentId: null, position: 0, title: 'Ügyfelek', description: '', kind: 'group', route: null, committed: true, origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null };
    const { root, deps, client } = setup({}, snapshot({ items: [item as never] }));
    await renderRoadmapPage(root, deps);
    (root.querySelector('.rm-dots') as HTMLButtonElement).click();
    ([...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === 'Details') as HTMLButtonElement).click();
    roadmapOnEvent('work_item.state_changed');
    await new Promise((r) => setTimeout(r, 400));
    expect(client.roadmap).toHaveBeenCalledTimes(2);
  });
});

describe('saveWithRetry', () => {
  it('retries a network failure and reports each state', async () => {
    const states: string[] = [];
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw new ApiError(0, 'runtime_unreachable', 'down', null);
      return 'ok';
    });
    await expect(saveWithRetry(run, (s) => states.push(s), [1, 1, 1])).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(3);
    expect(states).toEqual(['saving', 'retrying', 'retrying', 'saved']);
  });

  it('does not retry a version conflict', async () => {
    const states: string[] = [];
    const run = vi.fn(async () => {
      throw new ApiError(409, 'version_conflict', 'changed', { currentVersion: 5 });
    });
    await expect(saveWithRetry(run, (s) => states.push(s), [1, 1, 1])).rejects.toMatchObject({ code: 'version_conflict' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['saving', 'failed']);
  });

  it('gives up after the last wait', async () => {
    const states: string[] = [];
    const run = vi.fn(async () => {
      throw new ApiError(0, 'runtime_unreachable', 'down', null);
    });
    await expect(saveWithRetry(run, (s) => states.push(s), [1, 1])).rejects.toMatchObject({ code: 'runtime_unreachable' });
    expect(run).toHaveBeenCalledTimes(3);
    expect(states).toEqual(['saving', 'retrying', 'retrying', 'failed']);
  });

describe('Roadmap page: the goal after other changes, and leftovers', () => {
  const conflict = (current: Record<string, string>) => new ApiError(409, 'version_conflict', 'This changed in the meantime.', { currentVersion: 5, current });

  it('a goal save after a rename does not ask when the goal is unchanged', async () => {
    const updateRoadmapPlan = vi.fn()
      .mockRejectedValueOnce(conflict({ goal: 'Régi cél.', audience: '', releaseGoal: '' }))
      .mockResolvedValueOnce(plan({ goal: 'Új cél.', version: 6 }));
    const { root, deps } = setup({ updateRoadmapPlan } as never, snapshot({ plan: plan({ goal: 'Régi cél.' }) }));
    await renderRoadmapPage(root, deps);
    (root.querySelector('.rm-goal__text') as HTMLElement).click();
    const field = root.querySelector('.rm-goal textarea') as HTMLTextAreaElement;
    field.value = 'Új cél.';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    for (let i = 0; i < 8; i++) await tick();
    expect(updateRoadmapPlan.mock.calls.map((c) => c[1])).toEqual([{ goal: 'Új cél.', expectedVersion: 3 }, { goal: 'Új cél.', expectedVersion: 5 }]);
    expect(root.querySelector('.rm-conflict')).toBeNull();
    expect(root.querySelector('.rm-goal__text')?.textContent).toBe('Új cél.');
  });

  it('a goal changed elsewhere still asks', async () => {
    const updateRoadmapPlan = vi.fn().mockRejectedValueOnce(conflict({ goal: 'Valaki más célja.', audience: '', releaseGoal: '' }));
    const { root, deps } = setup({ updateRoadmapPlan } as never, snapshot({ plan: plan({ goal: 'Régi cél.' }) }));
    await renderRoadmapPage(root, deps);
    (root.querySelector('.rm-goal__text') as HTMLElement).click();
    const field = root.querySelector('.rm-goal textarea') as HTMLTextAreaElement;
    field.value = 'Új cél.';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    for (let i = 0; i < 8; i++) await tick();
    expect(updateRoadmapPlan).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.rm-conflict')).not.toBeNull();
  });

  it('leftovers refresh on Git events', async () => {
    const roadmapLeftovers = vi.fn()
      .mockResolvedValueOnce({ branches: [], uncommitted: [], checkedAt: '' })
      .mockResolvedValueOnce({ branches: [{ branch: 'orq/x', ahead: 1, lastCommitAt: '2026-10-24T10:00:00.000Z', lastAuthor: 'Leo', worktreePath: null, workItem: null, agents: [], owner: 'unknown', reason: 'no_work_item' }], uncommitted: [], checkedAt: '' });
    const { root, deps, client } = setup({ roadmapLeftovers } as never);
    await renderRoadmapPage(root, deps);
    for (let i = 0; i < 4; i++) await tick();
    expect(root.querySelector('.rm-leftovers__toggle')).toBeNull();
    vi.useFakeTimers();
    roadmapOnEvent('worktree.removed');
    await vi.advanceTimersByTimeAsync(400);
    vi.useRealTimers();
    for (let i = 0; i < 4; i++) await tick();
    expect(roadmapLeftovers).toHaveBeenCalledTimes(2);
    expect(client.roadmap).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.rm-leftovers__toggle')?.textContent).toBe('1 branch not merged');
  });
});
});
