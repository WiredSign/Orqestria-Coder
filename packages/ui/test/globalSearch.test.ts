import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlobalSearch, matchMenus, readMenus, type GlobalSearchOptions, type MenuEntry, type SearchTarget } from '../app/globalSearch';
import { ApiError, type SearchResults } from '../src/client/api';
import { en } from '../src/i18n';

const tick = () => new Promise((r) => setTimeout(r, 0));

const MENUS: MenuEntry[] = [
  { title: 'Board', href: '#/board', icon: 'bx-columns' },
  { title: 'Skills', href: '#/skills', icon: 'bx-extension' },
  { title: 'Knowledge Base', href: '#/knowledge', icon: 'bx-book-content' },
];

const results = (over: Partial<SearchResults> = {}): SearchResults => ({
  query: 'pay', workItems: [], conversations: [], documents: [], skills: [], agents: [], ...over,
});

const FULL = results({
  workItems: [
    { id: 'w1', title: 'Payment form', snippet: null, type: 'bug', state: 'running', priority: 'high' },
    { id: 'w2', title: 'Checkout', snippet: '…the payment step…', type: 'task', state: 'backlog', priority: 'medium' },
  ],
  conversations: [
    { id: 'c1', title: 'Payment provider', snippet: null, agent: { id: 'a1', name: 'Leo', avatarUrl: '/portraits/leo.png' }, updatedAt: new Date().toISOString(), running: false },
    { id: 'c2', title: 'Pay later', snippet: null, agent: null, updatedAt: new Date().toISOString(), running: true },
  ],
  documents: [{ id: 'd1', title: 'Payment flow', snippet: null, docType: 'adr', status: 'approved' }],
  skills: [{ id: 's1', title: 'payment-testing', snippet: null, description: 'Tests payment providers', origin: 'manual', usable: true }],
  agents: [
    { id: 'a1', title: 'Leo', snippet: null, role: 'Payment reviewer', avatarUrl: null, active: true },
    { id: 'a2', title: 'Paula', snippet: null, role: 'Designer', avatarUrl: null, active: false },
  ],
});

let mounted: HTMLElement | null = null;
afterEach(() => {
  mounted?.remove();
  mounted = null;
});

function setup(over: Partial<GlobalSearchOptions> = {}) {
  const opened: SearchTarget[] = [];
  const search = vi.fn(async () => FULL);
  const search_ = new GlobalSearch({
    client: { search, knowledgeGraph: async () => ({ nodes: [], edges: [] }) as never },
    messages: en,
    projectId: () => 'p1',
    menus: () => MENUS,
    onOpen: (t) => opened.push(t),
    debounceMs: 0,
    ...over,
  });
  document.body.appendChild(search_.el);
  mounted = search_.el;
  return { gs: search_, opened, search: over.client?.search ?? search };
}

async function type(gs: GlobalSearch, text: string): Promise<void> {
  gs.input.focus();
  gs.input.value = text;
  gs.input.dispatchEvent(new Event('input'));
  await tick();
  await tick();
}

const key = (gs: GlobalSearch, k: string) => gs.input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
const headings = (gs: GlobalSearch) => [...gs.el.querySelectorAll('.gsearch-heading')].map((e) => e.textContent);
const titles = (gs: GlobalSearch) => [...gs.el.querySelectorAll('.gsearch-title')].map((e) => e.textContent);
const dropdown = (gs: GlobalSearch) => gs.el.querySelector<HTMLElement>('.gsearch-dropdown')!;

describe('menus', () => {
  it('reads the sidebar links with their icons', () => {
    const nav = document.createElement('ul');
    nav.innerHTML = '<li class="cai-nav__title">Main</li><li><a href="#/board"><i class="bx bx-columns"></i><span>Board</span></a></li><li><a href="https://example.com">Out</a></li>';
    expect(readMenus(nav)).toEqual([{ title: 'Board', href: '#/board', icon: 'bx-columns' }]);
    // A count pill next to the label is not part of the name.
    nav.querySelector('a')!.insertAdjacentHTML('beforeend', '<span class="cai-nav__badge">2<span class="visually-hidden"> blocked</span></span>');
    expect(readMenus(nav)[0]?.title).toBe('Board');
  });

  it('matches every word, without accents or case', () => {
    expect(matchMenus(MENUS, 'KNOWLEDGE bá').map((m) => m.title)).toEqual(['Knowledge Base']);
    expect(matchMenus(MENUS, 'xyz')).toEqual([]);
  });
});

describe('GlobalSearch (ContentTrail global search)', () => {
  it('waits for two characters, then asks the runtime for the active project', async () => {
    const { gs, search } = setup();
    await type(gs, 'p');
    expect(search).not.toHaveBeenCalled();
    expect(dropdown(gs).hidden).toBe(true);
    await type(gs, 'pay');
    expect(search).toHaveBeenCalledWith('pay', 'p1');
    expect(dropdown(gs).hidden).toBe(false);
    expect(gs.input.getAttribute('aria-expanded')).toBe('true');
  });

  it('groups the results in ContentTrail order with the menu items last', async () => {
    const { gs } = setup();
    await type(gs, 'k');
    await type(gs, 'kno');
    expect(headings(gs)).toEqual(['Work items', 'Conversations', 'Knowledge Base', 'Skills', 'AI team', 'Menu items']);
    expect(titles(gs).at(-1)).toBe('Knowledge Base');
  });

  it('shows each row with its picture and subtitle', async () => {
    const { gs } = setup();
    await type(gs, 'pay');
    const options = [...gs.el.querySelectorAll<HTMLElement>('[role="option"]')];
    const row = (title: string) => options.find((o) => o.querySelector('.gsearch-title')!.textContent === title)!;
    const subtitle = (title: string) => row(title).querySelector('.gsearch-subtitle')!.textContent;

    expect(subtitle('Payment form')).toBe('Bug · Running');
    expect(row('Payment form').querySelector<HTMLElement>('.gsearch-thumb')!.getAttribute('style')).toContain('#f97316');
    expect(subtitle('Checkout')).toBe('…the payment step…');
    expect(row('Payment provider').querySelector('.gsearch-thumb img')!.getAttribute('src')).toBe('/portraits/leo.png');
    expect(row('Pay later').querySelector('.gsearch-thumb--cortex')).not.toBeNull();
    expect(subtitle('Pay later')).toBe('Cortex · answering now');
    expect(subtitle('Payment flow')).toBe('ADR · approved');
    expect(row('Payment flow').querySelector('.bx-check-square')).not.toBeNull();
    expect(subtitle('payment-testing')).toBe('Written here · Tests payment providers');
    expect(row('Leo').querySelector('.gsearch-thumb--face')!.textContent).toBe('L');
    expect(subtitle('Paula')).toBe('Designer · inactive');
  });

  it('opens a result by click, and the second action by its button', async () => {
    const { gs, opened } = setup();
    await type(gs, 'pay');
    const option = (title: string) => [...gs.el.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.querySelector('.gsearch-title')!.textContent === title)!;

    option('Leo').querySelector<HTMLButtonElement>('.gsearch-action')!.click();
    expect(opened.at(-1)).toEqual({ kind: 'agent', id: 'a1', edit: true });
    // Picking a result empties and closes the bar, as ContentTrail's page load did.
    expect(gs.input.value).toBe('');
    expect(dropdown(gs).hidden).toBe(true);

    await type(gs, 'pay');
    option('Leo').click();
    expect(opened.at(-1)).toEqual({ kind: 'agent', id: 'a1', edit: false });
    await type(gs, 'pay');
    // An inactive agent cannot chat: it opens to edit and has no second action.
    expect(option('Paula').querySelector('.gsearch-action')).toBeNull();
    option('Paula').click();
    expect(opened.at(-1)).toEqual({ kind: 'agent', id: 'a2', edit: true });
    await type(gs, 'pay');
    option('Payment flow').querySelector<HTMLButtonElement>('.gsearch-action')!.click();
    expect(opened.at(-1)).toEqual({ kind: 'document', id: 'd1', graph: true });
  });

  it('moves through the results with the arrow keys and opens with Enter', async () => {
    const { gs, opened } = setup();
    await type(gs, 'pay');
    key(gs, 'ArrowDown');
    key(gs, 'ArrowDown');
    const active = gs.el.querySelector('[aria-selected="true"]')!;
    expect(active.querySelector('.gsearch-title')!.textContent).toBe('Checkout');
    expect(gs.input.getAttribute('aria-activedescendant')).toBe(active.id);
    key(gs, 'ArrowUp');
    key(gs, 'ArrowUp');
    // Wraps from the first to the last result.
    expect(gs.el.querySelector('[aria-selected="true"] .gsearch-title')!.textContent).toBe('Paula');
    key(gs, 'Enter');
    expect(opened).toEqual([{ kind: 'agent', id: 'a2', edit: true }]);
  });

  it('opens the first result on Enter when none is highlighted, and closes on Escape', async () => {
    const { gs, opened } = setup();
    await type(gs, 'pay');
    key(gs, 'Escape');
    expect(dropdown(gs).hidden).toBe(true);
    key(gs, 'Enter');
    expect(opened).toEqual([]);
    gs.input.dispatchEvent(new Event('focus'));
    expect(dropdown(gs).hidden).toBe(false);
    key(gs, 'Enter');
    expect(opened).toEqual([{ kind: 'work_item', id: 'w1' }]);
  });

  it('says when nothing matched, and keeps the menu matches when the runtime is unreachable', async () => {
    const { gs } = setup({ client: { search: async () => results(), knowledgeGraph: async () => null as never } });
    await type(gs, 'zzz');
    expect(gs.el.querySelector('.gsearch-status')!.textContent).toBe('No results for “zzz”');

    const failing = setup({ client: { search: async () => { throw new Error('down'); }, knowledgeGraph: async () => null as never } });
    await type(failing.gs, 'skill');
    expect(failing.gs.el.querySelector('[role="alert"]')!.textContent).toMatch(/could not reach/);
    expect(titles(failing.gs)).toEqual(['Skills']);
  });

  it('asks for a restart when the running runtime predates the search', async () => {
    const outdated = setup({ client: { search: async () => { throw new ApiError(404, 'not_found', 'No such route', null); }, knowledgeGraph: async () => null as never } });
    await type(outdated.gs, 'board');
    expect(outdated.gs.el.querySelector('[role="alert"]')!.textContent).toMatch(/^Restart the Orqestria runtime/);
    expect(titles(outdated.gs)).toEqual(['Board']);
  });

  it('drops an answer that arrives after a newer search', async () => {
    let release!: (r: SearchResults) => void;
    const slow = new Promise<SearchResults>((r) => { release = r; });
    const search = vi.fn().mockReturnValueOnce(slow).mockResolvedValue(results({ skills: FULL.skills }));
    const { gs } = setup({ client: { search, knowledgeGraph: async () => null as never } });
    await type(gs, 'pa');
    await type(gs, 'pay');
    release(FULL);
    await tick();
    expect(titles(gs)).toEqual(['payment-testing']);
  });

  it('focuses the bar on Ctrl or Command K', () => {
    const { gs } = setup();
    gs.bindShortcut(document);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }));
    expect(document.activeElement).toBe(gs.input);
  });
});
