import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDetails } from '../app/roadmap/details';
import { openItemMenu } from '../app/roadmap/menu';
import { renderStrip, type StripContext } from '../app/roadmap/strip';
import { renderTree } from '../app/roadmap/tree';
import type { OrqestriaClient, RoadmapCriterion, RoadmapItem, RoadmapProgress } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 6; i++) await tick();
};

let n = 0;
const item = (title: string, parentId: string | null, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id: `i${(n += 1)}`, projectId: 'p1', parentId, position: 0, title, description: '', kind: 'page', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over,
});
const criterion = (id: string, itemId: string, text: string, over: Partial<RoadmapCriterion> = {}): RoadmapCriterion => ({
  id, projectId: 'p1', itemId, position: 0, text, weight: 1, weightReason: '', version: 1, createdAt: '', updatedAt: '', ...over,
});

const evidence = { log: ['3. expectText "Mentve": the text "Mentve" is not on the page'], pictures: [], failedStep: 2, reason: 'the text "Mentve" is not on the page', commit: 'abc', workItemId: null };

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe('the strip', () => {
  function strip(over: Partial<StripContext> = {}) {
    const el = document.body.appendChild(document.createElement('section'));
    const a = item('Ügyfelek', null);
    const b = item('Naptár', null);
    const ctx: StripContext = {
      projectId: 'p1',
      client: { checkRoadmap: vi.fn(async () => ({ started: true, itemIds: [a.id] })) } as unknown as OrqestriaClient,
      items: [a, b],
      planVersion: 12,
      progress: {
        total: { percent: 60, verified: 3, count: 5, unassessed: [b.id] },
        items: { [a.id]: { percent: 60, verified: 3, count: 5, chip: 'awaiting' }, [b.id]: { percent: null, verified: 0, count: 0, chip: 'unassessed' } },
        criteria: {},
        lost: [{ reason: 'changed', count: 2 }],
      },
      checking: { running: [], last: null },
      onChanged: vi.fn(),
      ...over,
    };
    renderStrip(el, ctx);
    return { el, ctx, a, b };
  }

  it('says how much is proven, what is not assessed and what stopped counting', () => {
    const { el } = strip();
    expect(el.querySelector('.rm-strip__title')?.textContent).toBe('First version · 60% verified');
    expect(el.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('60');
    expect(el.querySelector('.rm-strip__line')?.textContent).toBe('3 / 5 criteria proven · 1 part not assessed yet');
    expect(el.querySelector('.rm-strip__lost')?.textContent).toBe('2 proofs stopped counting: the code or criterion changed');
  });

  it('"How do we count?" explains the formula, the plan version and the parts not assessed', () => {
    const { el } = strip();
    const how = [...el.querySelectorAll('button')].find((b) => b.textContent === 'How do we count?')!;
    how.click();
    const panel = el.querySelector('.rm-strip__how')!;
    expect(panel.textContent).toContain('version 12');
    expect(panel.textContent).toContain('Naptár');
    expect(how.getAttribute('aria-expanded')).toBe('true');
  });

  it('"Check now" checks every part with unproven criteria; a running check says so', async () => {
    const { el, ctx, a } = strip();
    [...el.querySelectorAll('button')].find((b) => b.textContent === 'Check now')!.click();
    await flush();
    expect(ctx.client.checkRoadmap).toHaveBeenCalledWith('p1', [a.id]);
    expect(ctx.onChanged).toHaveBeenCalled();
    const running = strip({ checking: { running: [a.id], last: null } });
    expect(running.el.textContent).toContain('Checking');
    expect([...running.el.querySelectorAll('button')].some((b) => b.textContent === 'Check now')).toBe(false);
  });

  it('before any criterion it says the plan is not measured', () => {
    const { el } = strip({ progress: { total: { percent: null, verified: 0, count: 0, unassessed: [] }, items: {}, criteria: {}, lost: [] } });
    expect(el.querySelector('.rm-strip__title')?.textContent).toBe('First version · not measured yet');
    expect(el.querySelector('[role="progressbar"]')).toBeNull();
  });

  it('announces when every criterion of the release is proven and ready for the next release', () => {
    const { el } = strip({ progress: { total: { percent: 100, verified: 5, count: 5, unassessed: [] }, items: {}, criteria: {}, lost: [] } });
    expect(el.querySelector('.rm-strip__title')?.textContent).toBe('First version · 100% verified');
    expect(el.querySelector('.rm-strip__complete')?.textContent).toContain('Every criterion of this release is proven');
  });
});

describe('rows', () => {
  it('show the chip the progress gives, with a mini bar and the percentage', () => {
    n = 0;
    const a = item('Ügyfelek', null, { kind: 'group' });
    const b = item('Adatlap', a.id);
    const c = item('Export', a.id, { committed: false });
    const progress: RoadmapProgress['items'] = {
      [a.id]: { percent: 50, verified: 1, count: 2, chip: 'awaiting' },
      [b.id]: { percent: 100, verified: 1, count: 1, chip: 'confirmed' },
      [c.id]: { percent: null, verified: 0, count: 0, chip: 'idea' },
    };
    const container = document.body.appendChild(document.createElement('div'));
    renderTree(container, { projectId: 'p1', items: [a, b, c], open: new Set([a.id]), client: {} as OrqestriaClient, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn(), progress, checking: [b.id] });
    const row = (id: string) => container.querySelector(`[data-id="${id}"] > .rm-row`)!;
    expect(row(a.id).querySelector('.rm-chip')?.textContent).toBe('Waiting for a check');
    expect(row(a.id).querySelector('.rm-mini__pct')?.textContent).toBe('50%');
    expect(row(b.id).querySelector('.rm-chip')?.textContent).toBe('✓✓ You tried it');
    expect(row(c.id).querySelector('.rm-chip')?.textContent).toBe('Idea');
    expect(row(c.id).querySelector('.rm-mini')).toBeNull();
    expect(container.querySelector(`[data-id="${b.id}"] .rm-checking`)?.textContent).toContain('Checking');
  });
});

describe('the menu', () => {
  it('offers Check now and "I tried it, it works" for a part with criteria', async () => {
    const part = item('Adatlap', null);
    const confirmRoadmapItem = vi.fn(async () => ({ confirmed: 2 }));
    const checkRoadmap = vi.fn(async () => ({ started: true, itemIds: [part.id] }));
    const onChanged = vi.fn();
    const anchor = document.body.appendChild(document.createElement('button'));
    const ctx = { projectId: 'p1', planVersion: 12, client: { confirmRoadmapItem, checkRoadmap } as unknown as OrqestriaClient, items: [part], onChanged, openDetails: vi.fn(), progress: { [part.id]: { percent: 0, verified: 0, count: 2, chip: 'planned' as const } } };
    openItemMenu(part, anchor, ctx);
    const labels = [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
    expect(labels).toEqual(['Details', 'Check now', 'I tried it, it works', 'Make it', 'Help me work it out', 'Move…', 'Archive']);
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === 'I tried it, it works')!.click();
    expect(confirmRoadmapItem).not.toHaveBeenCalled();
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent === 'I tried it, it works')!.click();
    await flush();
    expect(confirmRoadmapItem).toHaveBeenCalledWith('p1', part.id, 12);
    openItemMenu(part, anchor, ctx);
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === 'Check now')!.click();
    await flush();
    expect(checkRoadmap).toHaveBeenCalledWith('p1', [part.id]);
  });
});

describe('criteria in the details', () => {
  function details(over: { states?: Parameters<typeof renderDetails>[2]['states']; effect?: Parameters<typeof renderDetails>[2]['effect']; client?: Partial<OrqestriaClient> } = {}) {
    const part = item('Adatlap', null);
    const criteria = [criterion('c1', part.id, 'A jegyzet megmarad'), criterion('c2', part.id, 'A név menthető'), criterion('c3', part.id, 'Törölhető'), criterion('c4', part.id, 'Exportálható')];
    const client = { updateRoadmapCriterion: vi.fn(async () => criteria[0]), roadmapKey: () => 'roadmap:k1', ...over.client } as unknown as OrqestriaClient;
    const container = document.body.appendChild(document.createElement('div'));
    renderDetails(container, part, { notes: [], criteria, links: [], ...(over.states ? { states: over.states } : {}), ...(over.effect ? { effect: over.effect } : {}) }, { projectId: 'p1', client, onChanged: vi.fn(), saveWaits: [0] });
    return { container, client };
  }

  it('marks each criterion and says why', () => {
    const { container } = details({
      states: {
        c1: { state: 'verified', by: 'runtime', at: '2026-10-25T10:00:00.000Z', evidence: { ...evidence, failedStep: null, reason: null } },
        c2: { state: 'confirmed', by: 'gabor', at: '2026-10-25T10:00:00.000Z', evidence: null },
        c3: { state: 'failed', by: 'runtime', at: '2026-10-25T10:00:00.000Z', evidence },
        c4: { state: 'changed', by: 'runtime', at: '2026-10-24T10:00:00.000Z', evidence: null },
      },
    });
    const rows = [...container.querySelectorAll('.rm-criterion')];
    expect(rows.map((r) => r.querySelector('.rm-criterion__mark')!.textContent)).toEqual(['✓', '✓✓', '✗', '!']);
    expect(rows[2]!.querySelector('.rm-criterion__why')?.textContent).toBe('Could not prove it: the text "Mentve" is not on the page');
    expect(rows[3]!.querySelector('.rm-criterion__why')?.textContent).toBe('The code or criterion changed since it was proven');
  });

  it('says why a check did not run', () => {
    const part = item('Adatlap', null);
    const container = document.body.appendChild(document.createElement('div'));
    renderDetails(container, part, { notes: [], criteria: [criterion('c1', part.id, 'A jegyzet megmarad')], links: [], notRun: { c1: 'this project has no recipe to start it with' } }, { projectId: 'p1', client: {} as OrqestriaClient, onChanged: vi.fn() });
    expect(container.querySelector('.rm-criterion__why')?.textContent).toBe('Not run: this project has no recipe to start it with');
  });

  it('edits the weight with its reason', async () => {
    const { container, client } = details();
    (container.querySelector('.rm-criterion__weight') as HTMLButtonElement).click();
    const weight = container.querySelector('.rm-weight input[type="number"]') as HTMLInputElement;
    const reason = container.querySelector('.rm-weight input[type="text"]') as HTMLInputElement;
    weight.value = '2';
    reason.value = 'Ez a lényeg';
    [...container.querySelectorAll('.rm-weight button')].find((b) => b.textContent === 'Save')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();
    expect(client.updateRoadmapCriterion).toHaveBeenCalledWith('p1', 'c1', { weight: 2, weightReason: 'Ez a lényeg', expectedVersion: 1 });
  });

  it('shows what a new criterion does to the percentage before it is saved', () => {
    const { container } = details({ effect: { verified: 3, count: 5, verifiedWeight: 3, totalWeight: 5 } });
    [...container.querySelectorAll('button')].find((b) => b.textContent === '+ Criterion')!.click();
    const field = container.querySelector('.rm-criteria__new textarea') as HTMLTextAreaElement;
    field.value = 'Új feltétel';
    field.dispatchEvent(new Event('input'));
    expect(container.querySelector('.rm-criteria__effect')?.textContent).toBe('3/5 → 3/6 (60% → 50%)');
  });
});
