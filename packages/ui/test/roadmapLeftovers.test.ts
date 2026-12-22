import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderLeftovers } from '../app/roadmap/leftovers';
import { renderTree } from '../app/roadmap/tree';
import { renderRoadmapIdeas } from '../app/hubRoadmapIdeas';
import type { ChatMessage, OrqestriaClient, RoadmapIdeaProposal, RoadmapItem, RoadmapLeftovers } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 6; i++) await tick();
};
const button = (root: ParentNode, label: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)!;

const leftovers = (): RoadmapLeftovers => ({
  checkedAt: '2026-10-25T10:00:00.000Z',
  branches: [
    { branch: 'orq/notes', ahead: 2, lastCommitAt: '2026-10-24T10:00:00.000Z', lastAuthor: 'Leo', worktreePath: null, workItem: { id: 'w1', title: 'Jegyzetek mentése', state: 'done', conversationId: 'c1' }, agents: ['Leo', 'Maya'], owner: 'orqestria', reason: 'done' },
    { branch: 'feature', ahead: 1, lastCommitAt: '2026-10-23T10:00:00.000Z', lastAuthor: 'someone', worktreePath: '/x/.codex/worktrees/a/repo', workItem: null, agents: [], owner: 'codex', reason: 'no_work_item' },
  ],
  uncommitted: [
    { path: '/repo', scope: 'checkout', branch: 'main', files: 2, incomplete: false, newestAt: '2026-10-25T09:00:00.000Z', workItem: null, agents: [], owner: 'person_or_tool' },
  ],
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('leftovers on the strip', () => {
  it('names the files outside the Roadmap, with how many more there are', () => {
    const strip = document.body.appendChild(document.createElement('section'));
    renderLeftovers(strip, { checkedAt: '', branches: [], uncommitted: [], unmapped: { files: ['src/shop.ts'], total: 3 } }, { openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() });
    const toggle = strip.querySelector('.rm-leftovers__toggle') as HTMLButtonElement;
    expect(toggle.textContent).toBe('3 files outside the Roadmap');
    toggle.click();
    const list = strip.querySelector('.rm-leftovers') as HTMLElement;
    expect(list.textContent).toContain('Files outside the Roadmap');
    expect(list.textContent).toContain('src/shop.ts');
    expect(list.textContent).toContain('and 2 more');
  });

  it('shows branches and places only when there are some, with owners and reasons', () => {
    const strip = document.body.appendChild(document.createElement('section'));
    const deps = { openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() };
    renderLeftovers(strip, leftovers(), deps);
    const toggle = strip.querySelector('.rm-leftovers__toggle') as HTMLButtonElement;
    expect(toggle.textContent).toBe('2 branches not merged · uncommitted changes in 1 place');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    const list = strip.querySelector('.rm-leftovers') as HTMLElement;
    expect(list.textContent).toContain('orq/notes');
    expect(list.textContent).toContain('Jegyzetek mentése');
    expect(list.textContent).toContain('Leo, Maya');
    expect(list.textContent).toContain('work item done');
    expect(list.textContent).toContain('Codex');
    expect(list.textContent).toContain('not Orqestria work');
    expect(list.textContent).toContain('the project folder');
    expect(list.textContent).toContain('not an Orqestria agent (you or another tool)');
    button(list, 'Work item').click();
    expect(deps.openWorkItem).toHaveBeenCalledWith('w1');
    button(list, 'Conversation').click();
    expect(deps.openConversation).toHaveBeenCalledWith('c1');
    expect([...list.querySelectorAll('button')].filter((b) => b.textContent === 'Version Control')).toHaveLength(3);
  });

  it('shows nothing when nothing is left over', () => {
    const strip = document.body.appendChild(document.createElement('section'));
    renderLeftovers(strip, { checkedAt: '', branches: [], uncommitted: [] }, { openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() });
    expect(strip.querySelector('.rm-leftovers__toggle')).toBeNull();
  });

  it('marks a count git cut short with a plus', () => {
    const strip = document.body.appendChild(document.createElement('section'));
    const l = leftovers();
    l.uncommitted[0]!.incomplete = true;
    renderLeftovers(strip, l, { openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() });
    (strip.querySelector('.rm-leftovers__toggle') as HTMLButtonElement).click();
    expect(strip.querySelector('.rm-leftovers')!.textContent).toContain('2+ files');
  });
});

const idea = (over: Partial<RoadmapIdeaProposal> = {}): RoadmapIdeaProposal => ({
  id: 'r1', projectId: 'p1', anchorItemId: 'i1', title: 'Excel import', description: '', reason: 'Kérted a beszélgetésben', status: 'pending',
  chatMessageId: 'm1', createdBy: 'Leo', createdAt: '', decidedBy: null, decidedAt: null, appliedItemId: null, ...over,
});

describe("agents' ideas in the tree", () => {
  it('a pending idea is a dashed row under its anchor; Felveszem accepts it', async () => {
    const parent: RoadmapItem = {
      id: 'i1', projectId: 'p1', parentId: null, position: 0, title: 'Ügyfelek', description: '', kind: 'group', route: null, committed: true,
      origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null,
    };
    const client = { acceptRoadmapIdea: vi.fn(async () => ({})), dismissRoadmapIdea: vi.fn(async () => ({})), roadmapKey: () => 'k' } as unknown as OrqestriaClient;
    const onChanged = vi.fn();
    const container = document.body.appendChild(document.createElement('div'));
    renderTree(container, { projectId: 'p1', items: [parent], open: new Set(), client, onChanged, onMenu: vi.fn(), onToggle: vi.fn(), proposals: [idea(), idea({ id: 'r2', anchorItemId: null, title: 'Sötét mód', createdBy: 'Cortex' })] });
    const rows = [...container.querySelectorAll<HTMLElement>('.rm-proposal')];
    expect(rows.map((r) => r.querySelector('.rm-proposal__title')!.textContent)).toEqual(['Excel import', 'Sötét mód']);
    expect(rows[0]!.closest('li[data-id]')!.getAttribute('data-id')).toBe('i1');
    expect(rows[0]!.textContent).toContain('Proposed by Leo');
    button(rows[0]!, 'Add').click();
    await flush();
    expect((client as unknown as { acceptRoadmapIdea: ReturnType<typeof vi.fn> }).acceptRoadmapIdea).toHaveBeenCalledWith('p1', 'r1');
    expect(onChanged).toHaveBeenCalled();
    button(rows[1]!, 'Dismiss').click();
    await flush();
    expect((client as unknown as { dismissRoadmapIdea: ReturnType<typeof vi.fn> }).dismissRoadmapIdea).toHaveBeenCalledWith('p1', 'r2');
  });
});

describe('ideas in the Agent Hub', () => {
  const message = (ideas: RoadmapIdeaProposal[]) => ({ id: 'm1', roadmapIdeas: ideas }) as unknown as ChatMessage;

  it("renders a message's ideas and accepts one", async () => {
    const acceptRoadmapIdea = vi.fn(async () => ({}));
    const onChange = vi.fn();
    const openRoadmap = vi.fn();
    const card = renderRoadmapIdeas(message([idea({ description: 'Import client rows from .xlsx files' })]), { client: { acceptRoadmapIdea, dismissRoadmapIdea: vi.fn() } as unknown as OrqestriaClient, projectId: 'p1', onChange, openRoadmap })!;
    document.body.append(card);
    expect(card.textContent).toContain('Proposed for the Roadmap');
    expect(card.textContent).toContain('Excel import');
    expect(card.textContent).toContain('Import client rows from .xlsx files');
    expect(card.textContent).toContain('Kérted a beszélgetésben');
    button(card, 'Add as an idea').click();
    await flush();
    expect(acceptRoadmapIdea).toHaveBeenCalledWith('p1', 'r1');
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ roadmapIdeas: [expect.objectContaining({ id: 'r1', status: 'applied' })] }));
  });

  it('offers a batch action when multiple ideas are pending and accepts them all', async () => {
    const acceptRoadmapIdea = vi.fn(async () => ({}));
    const onChange = vi.fn();
    const card = renderRoadmapIdeas(message([idea({ id: 'r1', title: 'Excel import' }), idea({ id: 'r2', title: 'Audit export' })]), { client: { acceptRoadmapIdea, dismissRoadmapIdea: vi.fn() } as unknown as OrqestriaClient, projectId: 'p1', onChange, openRoadmap: vi.fn() })!;
    document.body.append(card);
    const batch = card.querySelector<HTMLButtonElement>('[data-action="accept-all-roadmap-ideas"]')!;
    expect(batch).not.toBeNull();
    batch.click();
    await flush();
    expect(acceptRoadmapIdea).toHaveBeenCalledTimes(2);
    expect(acceptRoadmapIdea).toHaveBeenNthCalledWith(1, 'p1', 'r1');
    expect(acceptRoadmapIdea).toHaveBeenNthCalledWith(2, 'p1', 'r2');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      roadmapIdeas: [expect.objectContaining({ id: 'r1', status: 'applied' }), expect.objectContaining({ id: 'r2', status: 'applied' })],
    }));
  });

  it('says what became of a decided idea', () => {
    const openRoadmap = vi.fn();
    const card = renderRoadmapIdeas(message([idea({ status: 'applied' }), idea({ id: 'r2', status: 'dismissed', title: 'Sötét mód' })]), { client: {} as OrqestriaClient, projectId: 'p1', onChange: vi.fn(), openRoadmap })!;
    document.body.append(card);
    expect(card.textContent).toContain('Added to the Roadmap');
    expect(card.textContent).toContain('Dismissed');
    button(card, 'Open the Roadmap').click();
    expect(openRoadmap).toHaveBeenCalled();
  });

  it('renders nothing without ideas', () => {
    expect(renderRoadmapIdeas(message([]), { client: {} as OrqestriaClient, projectId: 'p1', onChange: vi.fn(), openRoadmap: vi.fn() })).toBeNull();
  });

  it('a branch says how many commits it is ahead', () => {
    const strip = document.body.appendChild(document.createElement('section'));
    renderLeftovers(strip, leftovers(), { openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() });
    (strip.querySelector('.rm-leftovers__toggle') as HTMLButtonElement).click();
    const text = strip.querySelector('.rm-leftovers')!.textContent!;
    expect(text).toContain('2 commits ahead');
    expect(text).toContain('1 commit ahead');
  });
});
