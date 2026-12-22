import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDevelopmentCard, renderManualCommitCard } from '../app/gitPanel';
import type { GitCommitAttribution, GitDevelopmentCard, GitLogCommit, GitTokenTotals } from '../src/client/api';

const text = (el: Element) => el.textContent?.replace(/\s+/g, ' ').trim() ?? '';
/** What a card states for a label: the <dd> after its <dt>. */
const fact = (el: Element, label: string) => {
  const term = [...el.querySelectorAll('dt')].find((dt) => text(dt) === label);
  return term?.nextElementSibling ? text(term.nextElementSibling) : undefined;
};

/** `reported` of `runs` runs reported every token figure, none a cost unless `extra` says so. */
const totals = (inputTokens: number, outputTokens: number, runs = 1, reported = runs, extra: Partial<GitTokenTotals> = {}): GitTokenTotals => ({
  inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs, reported,
  inputReported: reported, outputReported: reported, cacheReadReported: reported, cacheWriteReported: reported, costReported: 0,
  ...extra,
});
const leo = { id: 'a1', name: 'Leo', avatarUrl: null, provider: 'claude-code' };
const maya = { id: 'a2', name: 'Maya', avatarUrl: null, provider: 'codex' };

/** Leo led one run, Maya reviewed once without a report, and the chat that planned it replied once: 2 of 3 runs reported. */
const card = (extra: Partial<GitDevelopmentCard> = {}): GitDevelopmentCard => ({
  workItemId: 'wi-1',
  known: true,
  title: 'Login form',
  parentTitle: 'Accounts',
  type: 'subtask',
  state: 'done',
  agents: [leo, maya],
  tokens: totals(2500, 500, 3, 2),
  chatConversationId: 'c1',
  description: 'Lets people sign in with their e-mail.\n\nThe second paragraph is for the agents.',
  chat: { conversationId: 'c1', title: 'Sign-in planning' },
  byAgent: [
    { agent: leo, role: 'lead', provider: 'claude-code', model: 'opus', tokens: totals(2000, 400, 1, 1, { cacheReadTokens: 9000 }) },
    { agent: maya, role: 'reviewer', provider: 'codex', model: null, tokens: totals(0, 0, 1, 0) },
  ],
  chatTokens: totals(500, 100),
  chatShared: false,
  knowledge: {
    wrote: [{ documentId: 'd1', title: 'Login spec', docType: 'spec', version: 3, stale: false }],
    builtOn: [{ documentId: 'd2', title: 'Auth ADR', docType: 'adr', version: 1, stale: true }],
  },
  ...extra,
});

const deps = () => ({ openWorkItem: vi.fn(), openConversation: vi.fn(), openDocument: vi.fn(), openAgent: vi.fn() });

const checkpoint = (): GitCommitAttribution => ({
  sha: 'F1',
  kind: 'checkpoint',
  executions: [
    { agent: leo, role: 'lead', provider: 'claude-code', model: 'opus', usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0, costUsd: 0.12 } },
    // Codex reports no cache writes and no cost.
    { agent: maya, role: 'reviewer', provider: 'codex', model: null, usage: { inputTokens: 300, outputTokens: 30, cacheReadTokens: 100 } },
  ],
  tokens: totals(1300, 230, 2, 2, { cacheReadTokens: 5100, cacheWriteReported: 1, costUsd: 0.12, costReported: 1 }),
});

const commit = (extra: Partial<GitLogCommit> = {}): GitLogCommit => ({
  sha: '0123456789abcdef0123456789abcdef01234567',
  parents: [],
  refs: [],
  author: 'Gábor',
  authorEmail: 'gabor@example.com',
  date: '2026-10-19T10:00:00+02:00',
  subject: 'Fix the footer by hand',
  workItemId: null,
  actor: null,
  coAuthors: [],
  ...extra,
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('development card', () => {
  it('keeps Done and Live as separate badges on the development card', () => {
    const rendered = renderDevelopmentCard(card({ live: true }), null, deps());
    expect([...rendered.querySelectorAll('.git-card__state')].map(el => el.textContent)).toEqual(['Done', 'Live']);
    const unpublished = renderDevelopmentCard(card({ live: false }), null, deps());
    expect([...unpublished.querySelectorAll('.git-card__state')].map(el => el.textContent)).toEqual(['Done']);
  });
  it('names the development, its state, the first paragraph of its description and the chat it came from', () => {
    const d = deps();
    const el = renderDevelopmentCard(card(), null, d);
    expect(text(el.querySelector('.git-card__title')!)).toBe('Accounts › Login form');
    expect(text(el.querySelector('.git-card__state')!)).toBe('Done');
    expect(text(el.querySelector('.git-card__summary')!)).toBe('Lets people sign in with their e-mail.');
    expect(text(el)).not.toContain('second paragraph');
    const chat = [...el.querySelectorAll('button')].find((b) => text(b) === 'Sign-in planning')!;
    chat.click();
    expect(d.openConversation).toHaveBeenCalledWith('c1');
    [...el.querySelectorAll('button')].find((b) => text(b) === 'Open task')!.click();
    expect(d.openWorkItem).toHaveBeenCalledWith('wi-1');
  });

  it('opens an agent\'s profile from its name, a button, or its head, on the card and under "This commit"', () => {
    const d = deps();
    const el = renderDevelopmentCard(card(), checkpoint(), d);
    const people = el.querySelector('.git-card__people')!;
    const name = people.querySelector<HTMLButtonElement>('.git-card__agent button.git-card__agent-link')!;
    expect([name.textContent, name.title]).toEqual(['Leo', 'Open the profile of Leo']);
    name.click();
    expect(d.openAgent).toHaveBeenLastCalledWith('a1');
    people.querySelectorAll<HTMLElement>('.git-card__agent .avatar')[1]!.click();
    expect(d.openAgent).toHaveBeenLastCalledWith('a2');
    el.querySelector('.git-card__commit')!.querySelector<HTMLButtonElement>('button.git-card__agent-link')!.click();
    expect(d.openAgent).toHaveBeenCalledTimes(3);
  });

  it('counts the runs that reported nothing instead of filling them in, and shows no cost when none was reported', () => {
    const el = renderDevelopmentCard(card(), null, deps());
    const total = el.querySelector<HTMLElement>('.git-card__total')!;
    expect(fact(total, 'Total tokens')).toBe('3.0k · 2 of 3 runs reported');
    expect(text(el)).not.toMatch(/cost/i);
    expect(text(el)).not.toContain('$');
    // Every run reported: no note.
    expect(text(renderDevelopmentCard(card({ tokens: totals(2500, 500, 3, 3) }), null, deps()))).not.toContain('runs reported');
  });

  it('shows the cost only as the CLIs reported it, saying how many runs reported one', () => {
    const all = renderDevelopmentCard(card({ tokens: totals(2500, 500, 3, 3, { costUsd: 0.42, costReported: 3 }) }), null, deps());
    expect(text(all.querySelector('.git-card__cost')!)).toBe('Reported cost: $0.42');
    // Every run reported its tokens, but Codex reports no cost: the cost is one run's, and says so.
    const some = renderDevelopmentCard(card({ tokens: totals(2500, 500, 3, 3, { costUsd: 0.42, costReported: 1 }) }), null, deps());
    expect(text(some.querySelector('.git-card__cost')!)).toBe('Reported cost: $0.42 · 1 of 3 runs reported a cost');
    expect(renderDevelopmentCard(card({ tokens: totals(2500, 500, 3, 3) }), null, deps()).querySelector('.git-card__cost')).toBeNull();
  });

  it('lists who worked on it with role, CLI, model and tokens, n/a for a run without a report', () => {
    const el = renderDevelopmentCard(card(), null, deps());
    const [lead, reviewer] = [...el.querySelectorAll<HTMLElement>('.git-card__agent')];
    expect(text(lead!)).toContain('Leo');
    expect(text(lead!)).toContain('Lead');
    expect(text(lead!)).toContain('Claude Code');
    expect(text(lead!)).toContain('opus');
    expect(text(lead!)).toContain('2.4k');
    expect(text(lead!)).toContain('2.0k in · 400 out · 9.0k cache read · 0 cache write');
    expect(lead!.querySelector('.avatar')).not.toBeNull();
    expect(text(reviewer!)).toContain('Reviewer');
    expect(text(reviewer!)).toContain('Codex CLI');
    expect(text(reviewer!)).toContain('default model');
    expect(text(reviewer!.querySelector('.git-card__figure')!)).toBe('n/a');
    expect(text(reviewer!)).toContain('0 of 1 run reported');
    // Said once for the whole card.
    expect(el.querySelectorAll('.git-card__cache-note')).toHaveLength(1);
    expect(text(el.querySelector('.git-card__cache-note')!)).toContain('count cached tokens differently');
  });

  it('counts an agent\'s runs that reported nothing as the totals do, and a figure no run reported is n/a', () => {
    const el = renderDevelopmentCard(card({
      byAgent: [{ agent: maya, role: 'reviewer', provider: 'codex', model: null, tokens: totals(1000, 200, 2, 1, { cacheWriteReported: 0 }) }],
    }), null, deps());
    const reviewer = el.querySelector<HTMLElement>('.git-card__agent')!;
    expect(text(reviewer.querySelector('.git-card__figure')!)).toBe('1.2k');
    expect(text(reviewer)).toContain('1 of 2 runs reported');
    expect(text(reviewer)).toContain('1.0k in · 200 out · 0 cache read · n/a cache write');
  });

  it('labels the chat\'s tokens "Planning in chat", "(shared)" with its reason when the chat produced more than one development', () => {
    const own = renderDevelopmentCard(card(), null, deps());
    expect(fact(own, 'Planning in chat')).toBe('600');
    const shared = renderDevelopmentCard(card({ chatShared: true }), null, deps());
    // Visible text, so the keyboard and a screen reader reach it too.
    expect(fact(shared, 'Planning in chat (shared)')).toBe('600 The chat produced more than one development; its replies count on the card of each.');
    expect(fact(shared, 'Planning in chat')).toBeUndefined();
    expect(renderDevelopmentCard(card({ chatTokens: null }), null, deps()).querySelector('.git-card__chat-tokens')).toBeNull();
  });

  it('lists the documents it wrote and built on as links, marking one built on an older version', () => {
    const d = deps();
    const el = renderDevelopmentCard(card(), null, d);
    const docs = el.querySelector<HTMLElement>('.git-card__docs')!;
    expect(text(docs)).toContain('Wrote or updated');
    expect(text(docs)).toContain('Built on');
    const [spec, adr] = [...docs.querySelectorAll<HTMLElement>('li')];
    expect(text(spec!)).toContain('Login spec');
    expect(text(spec!)).not.toContain('older version');
    expect(text(adr!)).toContain('Auth ADR');
    expect(adr!.querySelector('.git-card__stale')?.textContent).toBe('built on an older version');
    adr!.querySelector('button')!.click();
    expect(d.openDocument).toHaveBeenCalledWith('d2');
  });

  it('highlights the agents and tokens of the commit it is opened on, with the full breakdown and the reported cost', () => {
    const nova = { id: 'a3', name: 'Nova', avatarUrl: null, provider: 'antigravity' };
    const novaReview = { agent: nova, role: 'reviewer' as const, provider: 'antigravity', model: null, tokens: totals(10, 1) };
    const el = renderDevelopmentCard(card({ byAgent: [...card().byAgent, novaReview] }), checkpoint(), deps());
    const [lead, reviewer, other] = [...el.querySelectorAll<HTMLElement>('.git-card__people .git-card__agent')];
    expect(lead!.classList.contains('is-focus')).toBe(true);
    expect(text(lead!)).toContain('in this commit');
    expect(reviewer!.classList.contains('is-focus')).toBe(true);
    // Nova reviewed another attempt.
    expect(other!.classList.contains('is-focus')).toBe(false);
    expect(text(other!)).not.toContain('in this commit');
    const own = el.querySelector<HTMLElement>('.git-card__commit')!;
    expect(text(own)).toContain('This commit');
    const [leads, reviews] = [...own.querySelectorAll<HTMLElement>('.git-card__agent')];
    expect(text(leads!)).toContain('1.2k');
    expect(text(leads!)).toContain('1.0k in · 200 out · 5.0k cache read · 0 cache write');
    expect(text(leads!)).toContain('$0.12');
    // What the CLI did not report is n/a, not 0, and it reported no cost.
    expect(text(reviews!)).toContain('300 in · 30 out · 100 cache read · n/a cache write');
    expect(text(reviews!)).not.toContain('$');
    expect(fact(own, 'Total tokens')).toBe('1.5k');
    expect(text(own.querySelector('.git-card__cost')!)).toBe('Reported cost: $0.12 · 1 of 2 runs reported a cost');
  });

  it('says that Orqestria integrated a merge or merged in a dependency, and that a person made a commit no agent ran for', () => {
    const merge = renderDevelopmentCard(card(), { sha: 'M', kind: 'merge', executions: [], tokens: null }, deps());
    expect(text(merge.querySelector('.git-card__commit')!)).toContain('Integrated by Orqestria');
    const dependency = renderDevelopmentCard(card(), { sha: 'D', kind: 'merge', executions: [], tokens: null, dependency: true }, deps());
    expect(text(dependency.querySelector('.git-card__commit')!)).toContain('Merged by Orqestria');
    expect(text(dependency)).not.toContain('Integrated');
    const manual = renderDevelopmentCard(card(), { sha: 'P', kind: 'manual', executions: [], tokens: null }, deps());
    const own = manual.querySelector<HTMLElement>('.git-card__commit')!;
    expect(text(own)).toContain('Made by a person, not by an agent');
    expect(text(own)).toContain('n/a');
    expect(manual.querySelector('.git-card__agent.is-focus')).toBeNull();
  });

  it('never says a person made a commit of another Orqestria', () => {
    const el = renderDevelopmentCard(card(), { sha: 'X', kind: 'foreign', executions: [], tokens: null }, deps());
    const own = el.querySelector<HTMLElement>('.git-card__commit')!;
    expect(text(own)).toContain('Made in another Orqestria');
    expect(fact(own, 'Tokens')).toBe('n/a');
    expect(text(el)).not.toContain('by a person');
  });

  it('says a development of another Orqestria is not known here: its agents and tokens are n/a', () => {
    const el = renderDevelopmentCard(card({ known: false, title: 'Imported work', parentTitle: null, state: null, agents: [], byAgent: [], chat: null, chatTokens: null, description: '' }), null, deps());
    expect(text(el)).toContain('Imported work');
    expect(text(el)).toContain('Made in another Orqestria');
    expect(fact(el, 'Total tokens')).toBe('n/a');
    expect(fact(el, 'Who worked on it')).toBe('n/a');
    expect([...el.querySelectorAll('button')].some((b) => text(b) === 'Open task')).toBe(false);
  });

  it('shows up to three screenshot thumbnails with a +n tile on the card and opens a screenshot in the lightbox modal', () => {
    const shot = (index: number) => ({
      position: index,
      title: `Screen ${index}`,
      path: `/s${index}`,
      viewport: 'desktop' as const,
      url: `http://localhost/s${index}.png`,
      status: 200,
      error: null,
      attachment: {
        id: `att-${index}`,
        projectId: 'p1',
        name: `screen-${index}.png`,
        mime: 'image/png',
        size: 1024,
        kind: 'image' as const,
        textChars: 0,
        createdBy: 'preview',
        createdAt: '2026-10-19T10:00:00Z',
      },
    });
    const el = renderDevelopmentCard(card({ screenshots: [shot(1), shot(2), shot(3), shot(4), shot(5)] }), null, deps());
    const section = el.querySelector<HTMLElement>('.git-card__shots')!;
    expect(section).not.toBeNull();
    const thumbs = [...section.querySelectorAll<HTMLButtonElement>('button.git-card__shot:not(.git-card__shot--more)')];
    expect(thumbs).toHaveLength(3);
    const more = section.querySelector<HTMLButtonElement>('button.git-card__shot--more')!;
    expect([more.textContent, more.title]).toEqual(['+2', 'Screen 4, Screen 5']);
    thumbs[0]!.click();
    const dialog = document.querySelector<HTMLDialogElement>('dialog.cai-lightbox')!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-label')).toBe('screen-1.png');
    expect(dialog.querySelector('.cai-lightbox__count')?.textContent).toBe('1 / 5');
    (dialog.querySelector('[aria-label="Next"]') as HTMLButtonElement).click();
    expect(dialog.getAttribute('aria-label')).toBe('screen-2.png');
    dialog.remove();
  });
});

describe('manual commit card', () => {
  it('shows author, co-authors, date and message, says it was made outside Orqestria, and has no tokens', () => {
    const el = renderManualCommitCard(commit({ coAuthors: ['Claude Opus 5.5'] }));
    expect(text(el.querySelector('.git-card__title')!)).toBe('Fix the footer by hand');
    expect(text(el)).toContain('Made outside Orqestria');
    expect(fact(el, 'Author')).toBe('Gábor');
    expect(fact(el, 'Co-authors')).toBe('Claude Opus 5.5');
    expect(el.querySelector('time[datetime="2026-10-19T10:00:00+02:00"][data-time]')).not.toBeNull();
    expect(fact(el, 'Tokens')).toBe('n/a');
    expect(fact(renderManualCommitCard(commit()), 'Co-authors')).toBeUndefined();
    expect(el.querySelector('code[data-volatile]')?.textContent).toBe('0123456');
  });

  it('says a person made it when it was committed from the Git page, in a task worktree or the project folder', () => {
    expect(text(renderManualCommitCard(commit({ workItemId: 'wi-1', actor: 'Gábor' })))).toContain('Made by a person, not by an agent');
    expect(text(renderManualCommitCard(commit({ actor: 'Gábor' })))).toContain('Made by a person, not by an agent');
  });
});

