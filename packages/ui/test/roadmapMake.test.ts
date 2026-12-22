import { afterEach, describe, expect, it, vi } from 'vitest';
import { openItemMenu, type MenuContext } from '../app/roadmap/menu';
import type { OrqestriaClient, RoadmapItem } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 8; i++) await tick();
};

const part: RoadmapItem = {
  id: 'i1', projectId: 'p1', parentId: null, position: 0, title: 'Jegyzetek', description: '', kind: 'page', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null,
};

function open(makeRoadmapItem: ReturnType<typeof vi.fn>, item = part) {
  const anchor = document.body.appendChild(document.createElement('button'));
  const ctx: MenuContext = {
    projectId: 'p1', planVersion: 1, client: { makeRoadmapItem } as unknown as OrqestriaClient, items: [item], onChanged: vi.fn(), openDetails: vi.fn(),
    openConversation: vi.fn(), openWorkItem: vi.fn(),
  };
  openItemMenu(item, anchor, ctx);
  return ctx;
}

const entry = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === label);
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!;

afterEach(() => document.body.replaceChildren());

describe('"Make it"', () => {
  it('starts a Hub task and opens its conversation', async () => {
    const make = vi.fn(async () => ({ started: { conversationId: 'c1', taskId: 't1' } }));
    const ctx = open(make);
    entry('Make it')!.click();
    await flush();
    expect(make).toHaveBeenCalledWith('p1', 'i1', false);
    expect(ctx.openConversation).toHaveBeenCalledWith('c1');
  });

  it('opens the task already open for the part', async () => {
    const make = vi.fn(async () => ({ open: { task: { conversationId: 'c9', taskId: 't9' }, work: [] } }));
    const ctx = open(make);
    entry('Make it')!.click();
    await flush();
    expect(ctx.openConversation).toHaveBeenCalledWith('c9');
  });

  it('shows the open work first: open it, or ask for a new task anyway', async () => {
    const make = vi.fn(async (_p: string, _i: string, force: boolean) => (force
      ? { started: { conversationId: 'c2', taskId: 't2' } }
      : { open: { task: null, work: [{ workItemId: 'w1', title: 'Jegyzetek mentése', state: 'in_progress' }] } }));
    const ctx = open(make);
    entry('Make it')!.click();
    await flush();
    expect(document.querySelector('dialog')?.textContent).toContain('Already being built: Jegyzetek mentése');
    button('Open it').click();
    expect(ctx.openWorkItem).toHaveBeenCalledWith('w1');

    const second = open(make);
    entry('Make it')!.click();
    await flush();
    button('Ask for a new one anyway').click();
    await flush();
    expect(make).toHaveBeenLastCalledWith('p1', 'i1', true);
    expect(second.openConversation).toHaveBeenCalledWith('c2');
  });

  it('is not offered for an idea', () => {
    open(vi.fn(), { ...part, committed: false });
    expect(entry('Make it')).toBeUndefined();
  });
});
