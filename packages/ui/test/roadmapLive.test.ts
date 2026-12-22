import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDetails } from '../app/roadmap/details';
import { renderStrip } from '../app/roadmap/strip';
import { renderTree } from '../app/roadmap/tree';
import { renderWorkItemParts } from '../app/roadmap/workItemParts';
import { en } from '../src/i18n';
import { renderCard } from '../src/render/card';
import type { OrqestriaClient, RoadmapItem } from '../src/client/api';

let n = 0;
const item = (title: string, parentId: string | null, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id: `i${(n += 1)}`, projectId: 'p1', parentId, position: 0, title, description: '', kind: 'page', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over,
});

afterEach(() => document.body.replaceChildren());

describe('live states on rows', () => {
  it('who works on a part, and what waits for the person, before the progress chip', () => {
    n = 0;
    const a = item('Adatlap', null);
    const b = item('Lista', null);
    const c = item('Export', null);
    const container = document.body.appendChild(document.createElement('div'));
    renderTree(container, {
      projectId: 'p1', items: [a, b, c], open: new Set(), client: {} as OrqestriaClient, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn(),
      progress: { [a.id]: { percent: 0, verified: 0, count: 1, chip: 'planned' }, [b.id]: { percent: 0, verified: 0, count: 1, chip: 'planned' }, [c.id]: { percent: 0, verified: 0, count: 1, chip: 'planned' } },
      live: {
        [a.id]: { working: 'Leo', waiting: null, workTitle: 'Adatlap mentése' },
        [b.id]: { working: null, waiting: 'unmerged', workTitle: 'Lista szűrése' },
        [c.id]: { working: null, waiting: 'blocked', workTitle: 'CSV export' },
      },
    });
    const row = (id: string) => container.querySelector(`[data-id="${id}"] > .rm-row`)!;
    expect(row(a.id).querySelector('.rm-chip')?.textContent).toBe('In progress');
    expect(row(a.id).querySelector('.rm-agent')?.textContent).toBe('Leo is working on it');
    expect(row(b.id).querySelector('.rm-chip')?.textContent).toBe('Waits for you: not merged');
    expect(row(b.id).querySelector('.rm-chip')?.getAttribute('title')).toBe('Lista szűrése');
    expect(row(c.id).querySelector('.rm-chip')?.textContent).toBe('Waits for you: stuck');
  });
});

describe('a bug on a part', () => {
  it('marks its criteria and the strip says why proof stopped counting', () => {
    const part = item('Adatlap', null);
    const container = document.body.appendChild(document.createElement('div'));
    renderDetails(container, part, {
      notes: [], links: [],
      criteria: [{ id: 'c1', projectId: 'p1', itemId: part.id, position: 0, text: 'A jegyzet megmarad', weight: 1, weightReason: '', version: 1, createdAt: '', updatedAt: '' }],
      states: { c1: { state: 'bug', by: null, at: null, evidence: null } },
    }, { projectId: 'p1', client: {} as OrqestriaClient, onChanged: vi.fn() });
    expect(container.querySelector('.rm-criterion__mark')?.textContent).toBe('⚠');
    expect(container.querySelector('.rm-criterion__why')?.textContent).toBe('A bug is open on this part; it counts again once the bug is fixed and a check passes');

    const strip = document.body.appendChild(document.createElement('section'));
    renderStrip(strip, {
      projectId: 'p1', client: {} as OrqestriaClient, items: [part], planVersion: 3, onChanged: vi.fn(), checking: { running: [], last: null },
      progress: { total: { percent: 0, verified: 0, count: 1, unassessed: [] }, items: {}, criteria: {}, lost: [{ reason: 'bug', count: 1 }] },
    });
    expect(strip.querySelector('.rm-strip__lost')?.textContent).toBe('1 proof stopped counting: a bug was reported on it');
  });
});

describe('the work item side', () => {
  it("a work item's Roadmap parts, each opening the Roadmap", () => {
    const open = vi.fn();
    const line = renderWorkItemParts([{ itemId: 'i1', path: ['Ügyfelek', 'Adatlap'] }], open)!;
    expect(line.querySelector('.td-roadmap__label')?.textContent).toBe('Roadmap');
    expect(line.querySelector('.td-roadmap__link')?.textContent).toBe('Ügyfelek › Adatlap');
    expect(line.querySelector('.td-roadmap__part')?.textContent).toBe('Adatlap');
    expect(line.querySelector('button')?.getAttribute('aria-label')).toBe('Open Ügyfelek › Adatlap on the Roadmap');
    line.querySelector('button')!.click();
    expect(open).toHaveBeenCalledWith('i1');
    expect(renderWorkItemParts([], open)).toBeNull();
  });

  it('groups multiple Roadmap parts under shared ancestors into summary rows that reveal their subparts', () => {
    const open = vi.fn();
    const box = renderWorkItemParts([
      { itemId: 's1', path: ['Security', 'Authentication', 'Passkeys'] },
      { itemId: 's2', path: ['Security', 'Authentication', 'Session rotation'] },
      { itemId: 's3', path: ['Security', 'Authentication'] },
      { itemId: 'b1', path: ['Billing', 'Invoices'] },
    ], open)!;
    const groups = box.querySelectorAll<HTMLElement>('.td-roadmap__group');
    expect(groups).toHaveLength(1);
    const firstGroup = groups[0]!;
    const summary = firstGroup.querySelector<HTMLButtonElement>('.td-roadmap__summary')!;
    expect(summary.querySelector('.td-roadmap__summary-path')?.textContent).toBe('Security › Authentication');
    expect(summary.querySelector('.td-roadmap__count')?.textContent).toBe('3 parts');
    expect(summary.getAttribute('aria-expanded')).toBe('false');

    summary.click();
    expect(firstGroup.classList.contains('is-open')).toBe(true);
    expect(summary.getAttribute('aria-expanded')).toBe('true');

    const childLinks = [...firstGroup.querySelectorAll<HTMLButtonElement>('.td-roadmap__children .td-roadmap__link')];
    expect(childLinks.map(btn => btn.textContent)).toEqual(['Passkeys', 'Session rotation', 'Authentication']);
    expect(childLinks[0]!.getAttribute('aria-label')).toBe('Open Security › Authentication › Passkeys on the Roadmap');
    childLinks[0]!.click();
    expect(open).toHaveBeenCalledWith('s1');

    const singleLinks = [...box.querySelectorAll<HTMLButtonElement>(':scope > .td-roadmap__links > .td-roadmap__link')];
    expect(singleLinks).toHaveLength(1);
    expect(singleLinks[0]!.textContent).toBe('Billing › Invoices');
    singleLinks[0]!.click();
    expect(open).toHaveBeenCalledWith('b1');
  });

  it('a board card that builds a Roadmap part carries the mark', () => {
    const card = renderCard({ id: 'w1', title: 'Jegyzetek', type: 'task', priority: 'medium', state: 'running', lead: null, reviewers: [], phase: null, roadmap: true }, { messages: en, stateColor: () => '#000' });
    expect(card.querySelector('.chip--roadmap')?.textContent).toBe('Roadmap');
  });
});

describe('the board, live', () => {
  it('a card linked to a Roadmap part while the board is open gets the mark', async () => {
    const { EventMapper } = await import('../src/client/mapping');
    const mapper = new EventMapper([{ id: 'w1', title: 'Notes', type: 'task', priority: 'medium', state: 'ready', phase: null, parent: null, lead: null, reviewers: [], commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [] } as never], []);
    const [mapped] = mapper.map({ type: 'roadmap.link_created', payload: { itemId: 'i1', workItemId: 'w1' }, actor: 'gabor', projectId: 'p', createdAt: '' } as never);
    expect(mapped).toMatchObject({ type: 'task.updated', card: { id: 'w1', roadmap: true } });
    expect(mapper.map({ type: 'roadmap.link_created', payload: { itemId: 'i1', workItemId: 'nope' }, actor: 'gabor', projectId: 'p', createdAt: '' } as never)).toEqual([]);
  });
});
