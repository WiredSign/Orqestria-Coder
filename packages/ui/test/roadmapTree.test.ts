import { afterEach, describe, expect, it, vi } from 'vitest';
import { openBranches } from '../app/roadmap/state';
import { renderTree, type TreeContext } from '../app/roadmap/tree';
import { ApiError, type OrqestriaClient, type RoadmapItem } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 5; i++) await tick();
};

let n = 0;
const item = (title: string, parentId: string | null, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id: `i${(n += 1)}`, projectId: 'p1', parentId, position: 0, title, description: '', kind: 'capability', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over,
});

function plan() {
  n = 0;
  const clients = item('Ügyfelek', null, { kind: 'group' });
  const sheet = item('Ügyféladatlap', clients.id, { kind: 'page' });
  const notes = item('Jegyzetek', sheet.id);
  const list = item('Ügyféllista', clients.id, { kind: 'page' });
  return { clients, sheet, notes, list, items: [clients, sheet, notes, list] };
}

function setup(items: RoadmapItem[], open: string[], over: Partial<OrqestriaClient> = {}) {
  const container = document.createElement('div');
  document.body.append(container);
  const updateRoadmapItem = vi.fn(async (_p: string, id: string, patch: { title?: string; expectedVersion: number }) => ({ ...items.find((i) => i.id === id)!, ...patch, version: patch.expectedVersion + 1 }));
  const createRoadmapItem = vi.fn(async (_p: string, input: { parentId: string | null; title: string }) => item(input.title, input.parentId));
  const addRoadmapNote = vi.fn(async () => ({}));
  const client = { updateRoadmapItem, createRoadmapItem, addRoadmapNote, roadmapKey: () => 'roadmap:k1', ...over } as unknown as OrqestriaClient;
  const onChanged = vi.fn();
  const onToggle = vi.fn();
  const ctx: TreeContext = { projectId: 'p1', items, open: new Set(open), client, onChanged, onMenu: vi.fn(), onToggle };
  renderTree(container, ctx);
  const row = (id: string) => container.querySelector(`[data-id="${id}"] > .rm-row`) as HTMLElement;
  const visibleTitles = () => [...container.querySelectorAll('.rm-title')].map((t) => t.textContent);
  return { container, ctx, client, row, visibleTitles, updateRoadmapItem, createRoadmapItem, addRoadmapNote, onChanged, onToggle };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe('Roadmap tree', () => {
  it('nests Ügyfelek → Ügyféladatlap → Jegyzetek with lines, each branch folds on its own', () => {
    const p = plan();
    const { container, row, visibleTitles } = setup(p.items, [p.clients.id, p.sheet.id]);
    expect(visibleTitles()).toEqual(['Ügyfelek', 'Ügyféladatlap', 'Jegyzetek', 'Ügyféllista']);
    // Each level's children sit in their own list, which draws the line along them.
    expect(container.querySelector(`[data-id="${p.notes.id}"]`)!.closest('ul')!.closest('li')!.dataset.id).toBe(p.sheet.id);
    expect(container.querySelector(`[data-id="${p.clients.id}"]`)!.classList).toContain('rm-item--l1');
    expect(container.querySelector(`[data-id="${p.notes.id}"]`)!.classList).toContain('rm-item--l3');

    const sheetArrow = row(p.sheet.id).querySelector('.rm-chev') as HTMLButtonElement;
    expect(sheetArrow.getAttribute('aria-expanded')).toBe('true');
    sheetArrow.click();
    expect(visibleTitles()).toEqual(['Ügyfelek', 'Ügyféladatlap', 'Ügyféllista']);
    expect((row(p.sheet.id).querySelector('.rm-chev') as HTMLButtonElement).getAttribute('aria-expanded')).toBe('false');

    row(p.clients.id).click();
    expect(visibleTitles()).toEqual(['Ügyfelek']);
    expect(row(p.notes.id)).toBeNull();
  });

  it('editing the title never folds; Enter saves, Escape restores; empty shows the message', async () => {
    const p = plan();
    const { row, updateRoadmapItem, visibleTitles } = setup(p.items, [p.clients.id]);
    (row(p.clients.id).querySelector('.rm-title') as HTMLElement).click();
    expect(visibleTitles()).toEqual(['Ügyféladatlap', 'Ügyféllista']);
    const field = row(p.clients.id).querySelector('input') as HTMLInputElement;
    expect(document.activeElement).toBe(field);

    field.value = 'Kliensek';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(row(p.clients.id).querySelector('.rm-title')!.textContent).toBe('Ügyfelek');
    expect(updateRoadmapItem).not.toHaveBeenCalled();

    (row(p.clients.id).querySelector('.rm-title') as HTMLElement).click();
    const empty = row(p.clients.id).querySelector('input') as HTMLInputElement;
    empty.value = '   ';
    empty.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(updateRoadmapItem).not.toHaveBeenCalled();
    expect(row(p.clients.id).textContent).toContain('Give this part a name.');

    const again = row(p.clients.id).querySelector('input') as HTMLInputElement;
    again.value = 'Kliensek';
    again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(updateRoadmapItem).toHaveBeenCalledWith('p1', p.clients.id, { title: 'Kliensek', expectedVersion: 1 });
    expect(row(p.clients.id).querySelector('.rm-title')!.textContent).toBe('Kliensek');
    expect(visibleTitles()).toEqual(['Kliensek', 'Ügyféladatlap', 'Ügyféllista']);
  });

  it('starting to edit selects the whole title, so typing replaces it', () => {
    const p = plan();
    const { row } = setup(p.items, []);
    (row(p.clients.id).querySelector('.rm-title') as HTMLElement).click();
    const field = row(p.clients.id).querySelector('input') as HTMLInputElement;
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 'Ügyfelek'.length]);
  });

  it('Enter then blur saves once', async () => {
    const p = plan();
    const { row, updateRoadmapItem } = setup(p.items, []);
    (row(p.clients.id).querySelector('.rm-title') as HTMLElement).click();
    const field = row(p.clients.id).querySelector('input') as HTMLInputElement;
    field.value = 'Kliensek';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    field.dispatchEvent(new FocusEvent('blur'));
    await flush();
    expect(updateRoadmapItem).toHaveBeenCalledTimes(1);
  });

  it('+ Ide írok saves an idea under that parent, focused at once', async () => {
    const p = plan();
    const { container, createRoadmapItem, onChanged } = setup(p.items, [p.clients.id, p.sheet.id]);
    const addButtons = [...container.querySelectorAll<HTMLButtonElement>('.rm-add')];
    const underSheet = addButtons.find((b) => b.closest('li[data-id]')?.getAttribute('data-id') === p.sheet.id)!;
    expect(underSheet.textContent).toBe('+ Add here');
    underSheet.click();
    const box = container.querySelector('.rm-addbox textarea') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(box);
    expect(box.placeholder).toBe('What would you like here?');
    box.value = 'Jó lenne Excelből ügyfeleket importálni';
    ([...container.querySelectorAll<HTMLButtonElement>('.rm-addbox button')].find((b) => b.textContent === 'Add') as HTMLButtonElement).click();
    await flush();
    expect(createRoadmapItem).toHaveBeenCalledWith('p1', { parentId: p.sheet.id, title: 'Jó lenne Excelből ügyfeleket importálni', committed: false }, 'roadmap:k1');
    expect(onChanged).toHaveBeenCalled();
  });

  it("a leaf's + adds a child and the leaf keeps its title", async () => {
    const p = plan();
    const { container, row, createRoadmapItem } = setup(p.items, [p.clients.id, p.sheet.id]);
    (row(p.list.id).querySelector('.rm-add-child') as HTMLButtonElement).click();
    const box = container.querySelector('.rm-addbox textarea') as HTMLTextAreaElement;
    box.value = 'Keresés';
    ([...container.querySelectorAll<HTMLButtonElement>('.rm-addbox button')].find((b) => b.textContent === 'Add') as HTMLButtonElement).click();
    await flush();
    expect(createRoadmapItem).toHaveBeenCalledWith('p1', { parentId: p.list.id, title: 'Keresés', committed: false }, 'roadmap:k1');
    expect(row(p.list.id).querySelector('.rm-title')!.textContent).toBe('Ügyféllista');
  });

  it('at depth four the + offers a sibling or a note', async () => {
    n = 0;
    const one = item('One', null);
    const two = item('Two', one.id);
    const three = item('Three', two.id);
    const four = item('Four', three.id);
    const { container, row, addRoadmapNote } = setup([one, two, three, four], [one.id, two.id, three.id]);
    (row(four.id).querySelector('.rm-add-child') as HTMLButtonElement).click();
    expect(container.textContent).toContain('Four levels is the most');
    const note = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Write a note')!;
    note.click();
    const box = container.querySelector('.rm-addbox textarea') as HTMLTextAreaElement;
    box.value = 'Csak egy gondolat';
    ([...container.querySelectorAll<HTMLButtonElement>('.rm-addbox button')].find((b) => b.textContent === 'Add') as HTMLButtonElement).click();
    await flush();
    expect(addRoadmapNote).toHaveBeenCalledWith('p1', four.id, 'Csak egy gondolat', 'roadmap:k1');
  });

  it('remembers open branches per project', () => {
    const p = plan();
    const { row, onToggle } = setup(p.items, []);
    (row(p.clients.id).querySelector('.rm-chev') as HTMLButtonElement).click();
    expect(onToggle).toHaveBeenLastCalledWith(new Set([p.clients.id]));
    expect(openBranches('p1')).toEqual(new Set([p.clients.id]));
    document.body.replaceChildren();
    const fresh = setup(p.items, [...openBranches('p1')]);
    expect(fresh.visibleTitles()).toEqual(['Ügyfelek', 'Ügyféladatlap', 'Ügyféllista']);
  });

  it('a failed save keeps the text and retries; a conflict keeps the text and offers both choices', async () => {
    const p = plan();
    const down = vi.fn(async () => {
      throw new ApiError(0, 'runtime_unreachable', 'down', null);
    });
    const failing = setup(p.items, [], { updateRoadmapItem: down } as unknown as Partial<OrqestriaClient>);
    failing.ctx.saveWaits = [1, 1];
    (failing.row(p.clients.id).querySelector('.rm-title') as HTMLElement).click();
    const field = failing.row(p.clients.id).querySelector('input') as HTMLInputElement;
    field.value = 'Kliensek';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(down).toHaveBeenCalledTimes(3);
    expect((failing.row(p.clients.id).querySelector('input') as HTMLInputElement).value).toBe('Kliensek');
    expect(failing.row(p.clients.id).textContent).toContain("Couldn't save.");
    expect([...failing.row(p.clients.id).querySelectorAll('button')].some((b) => b.textContent === 'Try again')).toBe(true);
    document.body.replaceChildren();

    const conflict = vi.fn()
      .mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'changed', { currentVersion: 4 }))
      .mockResolvedValueOnce({ ...p.clients, title: 'Kliensek', version: 5 });
    const clash = setup(p.items, [], { updateRoadmapItem: conflict } as unknown as Partial<OrqestriaClient>);
    (clash.row(p.clients.id).querySelector('.rm-title') as HTMLElement).click();
    const typed = clash.row(p.clients.id).querySelector('input') as HTMLInputElement;
    typed.value = 'Kliensek';
    typed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect((clash.row(p.clients.id).querySelector('input') as HTMLInputElement).value).toBe('Kliensek');
    expect(clash.row(p.clients.id).textContent).toContain('This changed in the meantime.');
    ([...clash.row(p.clients.id).querySelectorAll('button')].find((b) => b.textContent === 'Save mine') as HTMLButtonElement).click();
    await flush();
    expect(conflict).toHaveBeenLastCalledWith('p1', p.clients.id, { title: 'Kliensek', expectedVersion: 4 });
    expect(clash.row(p.clients.id).querySelector('.rm-title')!.textContent).toBe('Kliensek');
  });

  it('shows Ötlet for ideas and Tervezett for committed parts', () => {
    n = 0;
    const idea = item('Excel import', null, { committed: false });
    const planned = item('Naptár', null);
    const { row } = setup([idea, planned], []);
    expect(row(idea.id).querySelector('.rm-chip')!.textContent).toBe('Idea');
    expect(row(planned.id).querySelector('.rm-chip')!.textContent).toBe('Planned');
  });

  it('adds a committed main part from the bottom', async () => {
    const { container, createRoadmapItem } = setup([], []);
    expect(container.textContent).toContain('No parts yet. Start with a main part.');
    (container.querySelector('.rm-newmain') as HTMLButtonElement).click();
    const box = container.querySelector('.rm-addbox textarea') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(box);
    box.value = 'Ügyfelek';
    ([...container.querySelectorAll<HTMLButtonElement>('.rm-addbox button')].find((b) => b.textContent === 'Add') as HTMLButtonElement).click();
    await flush();
    expect(createRoadmapItem).toHaveBeenCalledWith('p1', { parentId: null, title: 'Ügyfelek', committed: true, kind: 'group' }, 'roadmap:k1');
  });

  it('blur on an empty title says Adj nevet… and saves nothing', async () => {
    const p = plan();
    const { row, updateRoadmapItem } = setup(p.items, [p.clients.id]);
    (row(p.list.id).querySelector('.rm-title') as HTMLElement).click();
    const field = row(p.list.id).querySelector('input') as HTMLInputElement;
    field.value = '  ';
    field.dispatchEvent(new Event('blur'));
    await flush();
    expect(row(p.list.id).querySelector('.rm-field-error')!.textContent).toBe('Give this part a name.');
    expect(updateRoadmapItem).not.toHaveBeenCalled();
  });

  it("the add box shows the runtime's refusal and keeps the text", async () => {
    const p = plan();
    const createRoadmapItem = vi.fn(async () => {
      throw new ApiError(400, 'validation_error', 'A plan holds at most 2000 parts.', null);
    });
    const { container } = setup(p.items, [p.clients.id], { createRoadmapItem } as never);
    const add = [...container.querySelectorAll('button')].find((b) => b.textContent === '+ Add here')!;
    add.click();
    const field = container.querySelector('.rm-addbox textarea') as HTMLTextAreaElement;
    field.value = 'Export';
    [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add')!.click();
    await flush();
    expect(container.querySelector('.rm-addbox .rm-save')!.textContent).toBe('A plan holds at most 2000 parts.');
    expect(field.value).toBe('Export');
  });

  it('a multi-line main part keeps its first line as the title', async () => {
    const p = plan();
    const { container, createRoadmapItem } = setup(p.items, []);
    (container.querySelector('.rm-newmain') as HTMLButtonElement).click();
    const field = container.querySelector('.rm-addbox textarea') as HTMLTextAreaElement;
    field.value = 'Számlázás\nminden számla egy helyen';
    [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add')!.click();
    await flush();
    expect(createRoadmapItem).toHaveBeenCalledWith('p1', { parentId: null, title: 'Számlázás', description: 'Számlázás\nminden számla egy helyen', committed: true, kind: 'group' }, 'roadmap:k1');
  });
});

