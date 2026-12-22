import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderRoadmapPage } from '../app/roadmap';
import { renderAiBar, renderElaboration, renderReview, type AiContext } from '../app/roadmap/compose';
import { openItemMenu } from '../app/roadmap/menu';
import { ApiError, type ComposedItem, type OrqestriaClient, type RoadmapAiProposal, type RoadmapItem, type RoadmapSnapshot } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 5; i++) await tick();
};

const composed = (key: string, parentKey: string | null, title: string, over: Partial<ComposedItem> = {}): ComposedItem => ({
  key, parentKey, parentId: null, title, kind: 'capability', route: null, description: '', origin: 'asked', committed: true, sources: [], criteria: [], workItemIds: [], ...over,
});

const proposal = (over: Partial<RoadmapAiProposal> = {}): RoadmapAiProposal => ({
  id: 'ai1', projectId: 'p1', kind: 'compose', anchorItemId: null, status: 'pending', baseVersion: 0, createdAt: '', error: null,
  payload: {
    goal: 'Ügyfélnyilvántartó kis irodáknak.', audience: 'Kis irodák', releaseGoal: 'Ügyfelek és jegyzetek', questions: ['Kell naptár?'],
    items: [
      composed('k1', null, 'Ügyfelek', { kind: 'group' }),
      composed('k2', 'k1', 'Ügyféladatlap', { origin: 'asked', criteria: ['A jegyzet megmarad'] }),
      composed('k3', 'k1', 'Ügyféllista', { origin: 'built' }),
      composed('k4', null, 'Sötét mód', { origin: 'suggested', committed: false }),
    ],
  },
  ...over,
});

const part: RoadmapItem = {
  id: 'i1', projectId: 'p1', parentId: null, position: 0, title: 'Ügyféladatlap', description: '', kind: 'page', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null,
};

function context(over: Partial<OrqestriaClient> = {}, items: RoadmapItem[] = []): AiContext {
  const client = {
    composeRoadmap: vi.fn(async () => proposal({ status: 'running', payload: null })),
    elaborateRoadmapItem: vi.fn(async () => proposal({ kind: 'elaborate', status: 'running', payload: null })),
    applyRoadmapAi: vi.fn(async () => ({ created: ['x'] })),
    dismissRoadmapAi: vi.fn(async () => ({ dismissed: true })),
    ...over,
  } as unknown as OrqestriaClient;
  return { projectId: 'p1', client, items, onChanged: vi.fn(), openReview: vi.fn(), closeReview: vi.fn() };
}

const buttonIn = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined;

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe('the composition bar', () => {
  it('an empty plan offers to put the plan together', async () => {
    const ctx = context();
    const slot = document.body.appendChild(document.createElement('div'));
    renderAiBar(slot, null, ctx);
    expect(slot.textContent).toContain('reads your conversations, the board and the code');
    buttonIn(slot, 'Put the plan together')!.click();
    await flush();
    expect(ctx.client.composeRoadmap).toHaveBeenCalledWith('p1');
    expect(ctx.onChanged).toHaveBeenCalled();
  });

  it('a plan with parts offers an update from the conversations', () => {
    const slot = document.body.appendChild(document.createElement('div'));
    renderAiBar(slot, null, context({}, [part]));
    expect(buttonIn(slot, 'Update the plan from the conversations')).toBeDefined();
    expect(buttonIn(slot, 'Put the plan together')).toBeUndefined();
  });

  it('says it is running, and that the page can be left', () => {
    const slot = document.body.appendChild(document.createElement('div'));
    renderAiBar(slot, proposal({ status: 'running', payload: null }), context());
    expect(slot.textContent).toContain('Putting the plan together');
    expect(slot.querySelector('button')).toBeNull();
  });

  it('a failed pass says why, tries again or goes away', async () => {
    const ctx = context();
    const slot = document.body.appendChild(document.createElement('div'));
    renderAiBar(slot, proposal({ status: 'failed', payload: null, error: { code: 'no_cli', detail: '' } }), ctx);
    expect(slot.textContent).toContain('install Claude Code or Codex');
    buttonIn(slot, 'Try again')!.click();
    await flush();
    expect(ctx.client.composeRoadmap).toHaveBeenCalledWith('p1');
    buttonIn(slot, 'Discard')!.click();
    await flush();
    expect(ctx.client.dismissRoadmapAi).toHaveBeenCalledWith('p1', 'ai1');
  });

  it('a ready draft on a plan with parts waits behind "Review it"', () => {
    const ctx = context({}, [part]);
    const slot = document.body.appendChild(document.createElement('div'));
    renderAiBar(slot, proposal(), ctx);
    buttonIn(slot, 'Review it')!.click();
    expect(ctx.openReview).toHaveBeenCalledWith('ai1');
  });
});

describe('the review screen', () => {
  function review(over: Partial<OrqestriaClient> = {}, p = proposal()) {
    const ctx = context(over);
    const container = document.body.appendChild(document.createElement('div'));
    renderReview(container, p, ctx);
    const rows = () => [...container.querySelectorAll<HTMLElement>('.rm-review__row')];
    const box = (title: string) => rows().find((r) => r.querySelector('.rm-review__title')?.textContent === title)!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    return { ctx, container, rows, box };
  }

  it('shows the proposed tree with where each part came from', () => {
    const { container, rows } = review();
    expect(container.textContent).toContain('Ügyfélnyilvántartó kis irodáknak.');
    expect(rows().map((r) => [r.querySelector('.rm-review__title')!.textContent, r.querySelector('.rm-origin')?.textContent ?? ''])).toEqual([
      ['Ügyfelek', 'you asked'], ['Ügyféladatlap', 'you asked'], ['Ügyféllista', 'found in the code'], ['Sötét mód', 'suggestion'],
    ]);
    expect(container.querySelector('[data-key="k2"]')!.closest('ul')!.closest('[data-key="k1"]')).not.toBeNull();
  });

  it('unticking a parent unticks its children; inserts the ticked ones with the edits', async () => {
    const { ctx, container, box } = review();
    box('Sötét mód').click();
    expect(box('Sötét mód').checked).toBe(false);
    box('Ügyfelek').click();
    expect([box('Ügyféladatlap').checked, box('Ügyféllista').checked]).toEqual([false, false]);
    box('Ügyfelek').click();
    expect([box('Ügyféladatlap').checked, box('Ügyféllista').checked]).toEqual([true, true]);
    // Tervezett ↔ Ötlet, and a new title.
    (container.querySelector('[data-key="k3"] .rm-chip') as HTMLButtonElement).click();
    buttonIn(container.querySelector('[data-key="k2"] > .rm-review__row')!, 'Change')!.click();
    const field = container.querySelector('[data-key="k2"] input[type="text"]') as HTMLInputElement;
    field.value = 'Ügyfél adatlapja';
    field.dispatchEvent(new Event('input'));
    (container.querySelector('.rm-review__plan-texts input') as HTMLInputElement).click();
    buttonIn(container, 'Insert')!.click();
    await flush();
    expect(ctx.client.applyRoadmapAi).toHaveBeenCalledWith('p1', 'ai1', {
      selection: ['k1', 'k2', 'k3'], edits: { k2: { title: 'Ügyfél adatlapja' }, k3: { committed: false } }, keepPlanTexts: true,
    });
    expect(ctx.closeReview).toHaveBeenCalled();
    expect(ctx.onChanged).toHaveBeenCalled();
  });

  it('answers the questions and composes again with them', async () => {
    const { ctx, container } = review();
    expect(container.textContent).toContain('Kell naptár?');
    const answer = container.querySelector('.rm-review__questions textarea') as HTMLTextAreaElement;
    answer.value = 'Nem kell.';
    buttonIn(container, 'Again, with my answers')!.click();
    await flush();
    expect(ctx.client.composeRoadmap).toHaveBeenCalledWith('p1', ['Kell naptár? — Nem kell.']);
  });

  it('a draft the plan moved past offers to refresh it', async () => {
    const applyRoadmapAi = vi.fn(async () => {
      throw new ApiError(409, 'conflict', 'The plan changed.', { stale: true });
    });
    const { ctx, container } = review({ applyRoadmapAi } as unknown as Partial<OrqestriaClient>);
    buttonIn(container, 'Insert')!.click();
    await flush();
    expect(container.textContent).toContain('The plan changed since this was drafted.');
    buttonIn(container, 'Refresh the proposal')!.click();
    await flush();
    expect(ctx.client.composeRoadmap).toHaveBeenCalledWith('p1');
  });

  it('discards the draft', async () => {
    const { ctx, container } = review();
    buttonIn(container, 'Discard')!.click();
    await flush();
    expect(ctx.client.dismissRoadmapAi).toHaveBeenCalledWith('p1', 'ai1');
    expect(ctx.closeReview).toHaveBeenCalled();
  });
});

describe('working out a part', () => {
  it('the "⋯" menu asks for help working a part out', async () => {
    const elaborateRoadmapItem = vi.fn(async () => proposal({ kind: 'elaborate', status: 'running', payload: null }));
    const anchor = document.body.appendChild(document.createElement('button'));
    const onChanged = vi.fn();
    openItemMenu(part, anchor, { projectId: 'p1', planVersion: 1, client: { elaborateRoadmapItem } as unknown as OrqestriaClient, items: [part], onChanged, openDetails: vi.fn() });
    buttonIn(document.body, 'Help me work it out')!.click();
    await flush();
    expect(elaborateRoadmapItem).toHaveBeenCalledWith('p1', 'i1');
    expect(onChanged).toHaveBeenCalled();
  });

  it('shows the proposal under the part and inserts what is ticked', async () => {
    const ctx = context({}, [part, { ...part, id: 'i2', title: 'Ügyfél jegyzetek' }]);
    const p = proposal({
      kind: 'elaborate', anchorItemId: 'i1',
      payload: { description: 'Egy ügyfél minden adata.', criteria: ['Az elérhetőség menthető'], children: [composed('c1', null, 'Elérhetőségek'), composed('c2', null, 'Jegyzetek')], similarItemId: 'i2' },
    });
    const box = document.body.appendChild(renderElaboration(part, p, ctx));
    expect(box.textContent).toContain('Egy ügyfél minden adata.');
    expect(box.textContent).toContain('Ügyfél jegyzetek');
    const check = (label: string) => [...box.querySelectorAll('label')].find((l) => l.textContent!.includes(label))!.querySelector('input') as HTMLInputElement;
    check('Jegyzetek').click();
    check('Put the new parts there').click();
    buttonIn(box, 'Insert')!.click();
    await flush();
    expect(ctx.client.applyRoadmapAi).toHaveBeenCalledWith('p1', 'ai1', { selection: ['c1'], edits: {}, description: true, criteria: true, target: 'similar' });
  });

  it('a running pass is a quiet line under the part', () => {
    const box = renderElaboration(part, proposal({ kind: 'elaborate', anchorItemId: 'i1', status: 'running', payload: null }), context());
    expect(box.textContent).toContain('Working it out');
  });
});

describe('on the page', () => {
  it('an empty plan with a ready draft opens the review in place of the tree', async () => {
    const root = document.body.appendChild(document.createElement('div'));
    const snap: RoadmapSnapshot = {
      plan: { projectId: 'p1', goal: '', audience: '', releaseGoal: '', release: 1, version: 0, updatedAt: null },
      items: [], notes: [], proposals: [], archived: [], goalSuggestion: null, criteria: [], links: [], thumbnails: {}, ai: [proposal()], progress: { total: { percent: null, verified: 0, count: 0, unassessed: [] }, items: {}, criteria: {}, lost: [] }, checking: { running: [], last: null }, live: {},
    };
    const client = { roadmap: vi.fn(async () => snap), roadmapLeftovers: vi.fn(async () => ({ branches: [], uncommitted: [], checkedAt: '' })) } as unknown as OrqestriaClient;
    await renderRoadmapPage(root, { client, projectId: 'p1', openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() });
    expect(root.querySelector('.rm-review')).not.toBeNull();
    expect((root.querySelector('.rm-tree') as HTMLElement).hidden).toBe(true);
  });
});
