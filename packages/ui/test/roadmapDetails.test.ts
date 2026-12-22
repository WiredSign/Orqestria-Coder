import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDetails, type DetailsContext } from '../app/roadmap/details';
import { renderThumbs } from '../app/roadmap/thumbnails';
import { renderTree } from '../app/roadmap/tree';
import type { OrqestriaClient, RoadmapCriterion, RoadmapItem, RoadmapLink } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 5; i++) await tick();
};

const part: RoadmapItem = {
  id: 'i1', projectId: 'p1', parentId: null, position: 0, title: 'Ügyféladatlap', description: '', kind: 'page', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null,
};
const criterion = (id: string, text: string): RoadmapCriterion => ({ id, projectId: 'p1', itemId: 'i1', position: 0, text, weight: 1, weightReason: '', version: 1, createdAt: '', updatedAt: '' });
const link: RoadmapLink = { itemId: 'i1', workItemId: 'w1', title: 'Ügyféladatlap mentése', state: 'in_progress', type: 'task', createdAt: '' };

function setup(criteria: RoadmapCriterion[] = [], links: RoadmapLink[] = [], over: Partial<OrqestriaClient> = {}) {
  let keys = 0;
  const client = {
    addRoadmapCriterion: vi.fn(async () => criterion('c9', 'x')),
    updateRoadmapCriterion: vi.fn(async () => criterion('c1', 'x')),
    archiveRoadmapCriterion: vi.fn(async () => ({ archived: true })),
    unlinkRoadmapWorkItem: vi.fn(async () => ({ unlinked: true })),
    updateRoadmapItem: vi.fn(),
    addRoadmapNote: vi.fn(),
    roadmapKey: () => `roadmap:k${(keys += 1)}`,
    attachmentUrl: vi.fn(async (id: string) => `blob:${id}`),
    ...over,
  } as unknown as OrqestriaClient;
  const ctx: DetailsContext = { projectId: 'p1', client, onChanged: vi.fn(), openWorkItem: vi.fn(), saveWaits: [0, 0] };
  const container = document.body.appendChild(document.createElement('div'));
  renderDetails(container, part, { notes: [], criteria, links }, ctx);
  const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement;
  return { container, client, ctx, button };
}

afterEach(() => document.body.replaceChildren());

describe('"Done when…" in the details', () => {
  it('lists the criteria and edits one in place: Enter saves with its version', async () => {
    const { container, client, ctx } = setup([criterion('c1', 'A jegyzet megmarad'), criterion('c2', 'Az elérhetőség menthető')]);
    expect(container.querySelector('.rm-criteria h3')?.textContent).toBe('Done when…');
    expect([...container.querySelectorAll('.rm-criterion__text')].map((t) => t.textContent)).toEqual(['A jegyzet megmarad', 'Az elérhetőség menthető']);
    (container.querySelector('.rm-criterion__text') as HTMLElement).click();
    const field = container.querySelector('.rm-criterion textarea') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(field);
    // What is typed replaces the text, as with a title.
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 'A jegyzet megmarad'.length]);
    expect(field.hasAttribute('data-editing')).toBe(true);
    field.value = 'A jegyzet újratöltés után is megmarad';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(client.updateRoadmapCriterion).toHaveBeenCalledWith('p1', 'c1', { text: 'A jegyzet újratöltés után is megmarad', expectedVersion: 1 });
    expect(ctx.onChanged).toHaveBeenCalled();
  });

  it('Escape puts the criterion back unsaved', () => {
    const { container, client } = setup([criterion('c1', 'A jegyzet megmarad')]);
    (container.querySelector('.rm-criterion__text') as HTMLElement).click();
    const field = container.querySelector('.rm-criterion textarea') as HTMLTextAreaElement;
    field.value = 'Más';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(container.querySelector('.rm-criterion__text')?.textContent).toBe('A jegyzet megmarad');
    expect(client.updateRoadmapCriterion).not.toHaveBeenCalled();
  });

  it('"+ Criterion" adds one with one Idempotency-Key per field, kept across a retry', async () => {
    let calls = 0;
    const addRoadmapCriterion = vi.fn(async (..._args: unknown[]) => {
      calls += 1;
      if (calls === 1) throw new TypeError('Failed to fetch');
      return criterion('c9', 'x');
    });
    const { container, button, ctx } = setup([], [], { addRoadmapCriterion } as unknown as Partial<OrqestriaClient>);
    expect(container.querySelector('.rm-criteria .rm-empty')).not.toBeNull();
    button('+ Criterion').click();
    const field = container.querySelector('.rm-criteria__new textarea') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(field);
    field.value = 'A telefonszám menthető';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(addRoadmapCriterion.mock.calls.map((c) => [c[1], c[2], c[3]])).toEqual([['i1', 'A telefonszám menthető', 'roadmap:k1'], ['i1', 'A telefonszám menthető', 'roadmap:k1']]);
    expect(ctx.onChanged).toHaveBeenCalled();
  });

  it('removes a criterion', async () => {
    const { container, client } = setup([criterion('c1', 'A jegyzet megmarad')]);
    (container.querySelector('[aria-label="Remove the criterion"]') as HTMLButtonElement).click();
    await flush();
    expect(client.archiveRoadmapCriterion).toHaveBeenCalledWith('p1', 'c1');
  });
});

describe('linked work in the details', () => {
  it('lists linked work items with their state, opens one and unlinks one', async () => {
    const { container, client, ctx, button } = setup([], [link]);
    expect(container.querySelector('.rm-links h3')?.textContent).toBe('Linked work');
    const open = container.querySelector('.rm-link-row__title') as HTMLButtonElement;
    expect(open.textContent).toBe('Ügyféladatlap mentése');
    expect(container.querySelector('.rm-link-row__state')?.textContent).toBeTruthy();
    open.click();
    expect(ctx.openWorkItem).toHaveBeenCalledWith('w1');
    button('Unlink').click();
    await flush();
    expect(client.unlinkRoadmapWorkItem).toHaveBeenCalledWith('p1', 'i1', 'w1');
  });

  it('says when nothing is linked', () => {
    const { container } = setup();
    expect(container.querySelector('.rm-links .rm-empty')?.textContent).toBe('No work linked yet.');
  });
});

describe('thumbnails', () => {
  it('shows up to three pictures at the end of a title; a click opens the picture large', async () => {
    const client = { attachmentUrl: vi.fn(async (id: string) => `blob:${id}`) } as unknown as OrqestriaClient;
    const thumbs = renderThumbs('Ügyféladatlap', ['a1', 'a2', 'a3'], client);
    document.body.append(thumbs);
    await flush();
    const imgs = [...thumbs.querySelectorAll('img')];
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual(['blob:a1', 'blob:a2', 'blob:a3']);
    (thumbs.querySelectorAll('button')[1] as HTMLButtonElement).click();
    await flush();
    const dialog = document.querySelector('dialog.cai-lightbox') as HTMLDialogElement;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe('blob:a2');
    expect(dialog.querySelector('.cai-lightbox__count')?.textContent).toBe('2 / 3');
    (dialog.querySelector('[aria-label="Next"]') as HTMLButtonElement).click();
    await flush();
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe('blob:a3');
    expect(dialog.querySelector('.cai-lightbox__count')?.textContent).toBe('3 / 3');
  });

  it('a row carries its thumbnails after the title; a click on them never edits the title', async () => {
    const client = { attachmentUrl: vi.fn(async (id: string) => `blob:${id}`), updateRoadmapItem: vi.fn() } as unknown as OrqestriaClient;
    const container = document.body.appendChild(document.createElement('div'));
    renderTree(container, { projectId: 'p1', items: [part], open: new Set(), client, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn(), thumbnails: { i1: ['a1'] } });
    const row = container.querySelector('[data-id="i1"] > .rm-row') as HTMLElement;
    const title = row.querySelector('.rm-title')!;
    expect(title.nextElementSibling?.classList.contains('rm-thumbs')).toBe(true);
    (row.querySelector('.rm-thumbs button') as HTMLButtonElement).click();
    expect(row.querySelector('textarea')).toBeNull();
    document.querySelector('dialog')?.remove();
  });
});

describe('Details notes', () => {
  it('two notes in one panel send two keys, and the field empties after the first', async () => {
    const addRoadmapNote = vi.fn(async (_p: string, _i: string, _t: string, _k: string) => ({}));
    const { container, button } = setup([], [], { addRoadmapNote } as never);
    const field = container.querySelector('.rm-details__new-note textarea') as HTMLTextAreaElement;
    field.value = 'Első';
    button('Add a note').click();
    await flush();
    expect(field.value).toBe('');
    field.value = 'Második';
    button('Add a note').click();
    await flush();
    expect(addRoadmapNote.mock.calls.map((c) => [c[2], c[3]])).toEqual([['Első', 'roadmap:k1'], ['Második', 'roadmap:k2']]);
  });
});

