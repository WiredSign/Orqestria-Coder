import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { headsRight, headsX, loopPath } from '../app/gitGraphSvg';
import { layoutGraph } from '../app/gitLayout';
import { gitFocus } from '../app/gitLinks';
import { ACCENT, GitPage, graphNodes, reservedRow } from '../app/gitPage';
import { buildRows, developmentColor } from '../app/gitRows';
import { ApiError, type GitCommitAttribution, type GitCommitDetail, type GitDevelopmentCard, type GitDevelopmentSummary, type GitGraphPage, type GitLogCommit, type GitTokenTotals, type GitWorkingChanges, type IntegrationResult, type OrqestriaClient } from '../src/client/api';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const integrationResult = (state: IntegrationResult['state']): IntegrationResult => ({
  id: 'integration-1', state, targetBranch: 'main', mergeSha: state === 'completed' ? 'M' : null,
  details: {}, createdAt: '2026-11-08T03:00:00Z',
});

const commit = (sha: string, parents: string[], extra: Partial<GitLogCommit> = {}): GitLogCommit => ({
  sha,
  parents,
  refs: [],
  author: 'Gábor',
  authorEmail: 'gabor@example.com',
  date: '2026-10-19T10:00:00+02:00',
  subject: `Commit ${sha}`,
  workItemId: null,
  actor: null,
  coAuthors: [],
  ...extra,
});
const work = (sha: string, parents: string[], workItemId: string) => commit(sha, parents, { workItemId, actor: 'Leo', subject: `Implement: ${sha} (attempt 1)` });
const integrate = (sha: string, parents: string[], workItemId: string) => commit(sha, parents, { workItemId, actor: 'Orqestria', subject: `Integrate: ${workItemId}` });

const tokens = (inputTokens: number, outputTokens: number, runs = 1, reported = runs): GitTokenTotals => ({
  inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs, reported,
  inputReported: reported, outputReported: reported, cacheReadReported: 0, cacheWriteReported: 0, costReported: 0,
});
const leo = { id: 'a1', name: 'Leo', avatarUrl: null, provider: 'claude-code' };
const maya = { id: 'a2', name: 'Maya', avatarUrl: null, provider: 'codex' };

const development = (workItemId: string, extra: Partial<GitDevelopmentSummary> = {}): GitDevelopmentSummary => ({
  workItemId,
  known: true,
  title: `Item ${workItemId}`,
  parentTitle: null,
  type: 'task',
  state: 'done',
  agents: [leo, maya],
  tokens: tokens(3000, 600, 3),
  chatConversationId: null,
  branch: `cai/${workItemId}`,
  tip: null,
  integrated: true,
  ...extra,
});

const checkpoint = (sha: string, usage: GitTokenTotals | null): GitCommitAttribution => ({
  sha,
  kind: 'checkpoint',
  executions: [
    { agent: maya, role: 'reviewer', provider: 'codex', model: null, usage: null },
    { agent: leo, role: 'lead', provider: 'claude-code', model: 'opus', usage: null },
  ],
  tokens: usage,
});
const plain = (sha: string, kind: GitCommitAttribution['kind']): GitCommitAttribution => ({ sha, kind, executions: [], tokens: null });

/** wi-1's three commits were merged into main by M, after the manual commit A2. */
function mergedPage(extra: Partial<GitGraphPage> = {}): GitGraphPage {
  return {
    defaultBranch: 'main',
    defaultTip: 'M',
    tips: ['M'],
    commits: [
      integrate('M', ['A2', 'F3'], 'wi-1'),
      work('F3', ['F2'], 'wi-1'),
      work('F2', ['F1'], 'wi-1'),
      work('F1', ['A1'], 'wi-1'),
      commit('A2', ['A1'], { coAuthors: ['Claude Opus 5.5'] }),
      commit('A1', []),
    ],
    hasMore: false,
    developments: { 'wi-1': development('wi-1') },
    attribution: {
      M: plain('M', 'merge'),
      F3: checkpoint('F3', tokens(1000, 200)),
      F2: checkpoint('F2', tokens(0, 0, 1, 0)),
      F1: checkpoint('F1', tokens(500, 100)),
      A2: plain('A2', 'manual'),
      A1: plain('A1', 'manual'),
    },
    branches: {},
    ...extra,
  };
}

/** wi-1 was integrated, wi-2 on top of it, then wi-1 again: wi-1 cannot fold. */
const interleavedPage = (): GitGraphPage => mergedPage({
  defaultTip: 'M1b',
  commits: [
    integrate('M1b', ['M2', 'G1'], 'wi-1'),
    integrate('M2', ['M1', 'B1'], 'wi-2'),
    work('G1', ['F1'], 'wi-1'),
    work('B1', ['A1'], 'wi-2'),
    integrate('M1', ['A1', 'F1'], 'wi-1'),
    work('F1', ['A1'], 'wi-1'),
    commit('A1', []),
  ],
  developments: { 'wi-1': development('wi-1'), 'wi-2': development('wi-2') },
  attribution: {},
});

/** A straight history c<from>…c<to - 1>, newest first, of manual commits. */
const linear = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => commit(`c${from + i}`, from + i + 1 < 400 ? [`c${from + i + 1}`] : []));

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const changes = (scope: string, extra: Partial<GitWorkingChanges> = {}): GitWorkingChanges => ({
  scope,
  workItemId: null,
  branch: 'main',
  head: 'M',
  files: [{ status: ' M', path: 'a.ts' }],
  activity: null,
  forgotten: false,
  mergeInProgress: false,
  incomplete: false,
  ...extra,
});

/** A development's card as the server sends it: Leo led, Maya reviewed. */
const developmentCard = (summary: GitDevelopmentSummary): GitDevelopmentCard => ({
  ...summary,
  description: `What ${summary.title} does.`,
  chat: null,
  byAgent: [
    { agent: leo, role: 'lead', provider: 'claude-code', model: 'opus', tokens: tokens(2000, 400, 2) },
    { agent: maya, role: 'reviewer', provider: 'codex', model: null, tokens: tokens(1000, 200) },
  ],
  chatTokens: null,
  chatShared: false,
  knowledge: { wrote: [], builtOn: [] },
});

function setup(options: { page?: GitGraphPage; changes?: GitWorkingChanges[]; more?: GitGraphPage } = {}) {
  const graph = () => options.page ?? mergedPage();
  const client = {
    integrate: vi.fn(async (_id: string) => ({ state: 'completed' })),
    resolveMerge: vi.fn(async (_id: string, _integrationId: string) => ({ id: 'resolution-run' })),
    gitGraph: vi.fn(async (_projectId: string, query: { skip?: number; tips?: string[] } = {}) => (query.tips && options.more ? options.more : graph())),
    gitChanges: vi.fn(async () => options.changes ?? []),
    gitDevelopment: vi.fn(async (_projectId: string, workItemId: string) => developmentCard({ ...development(workItemId), title: `Fresh ${workItemId}` })),
    gitCommit: vi.fn(async (_projectId: string, sha: string): Promise<GitCommitDetail> => {
      const found = graph().commits.find((c) => c.sha === sha)!;
      const summary = found.workItemId === null ? undefined : graph().developments[found.workItemId];
      return {
        commit: found,
        files: [{ status: 'M', path: `src/${sha}.ts` }],
        attribution: graph().attribution[sha] ?? plain(sha, 'manual'),
        development: summary?.known ? developmentCard(summary) : null,
        knowledge: { wrote: [], builtOn: [] },
      };
    }),
    gitCommitDiff: vi.fn(async () => ({ patch: '@@ -1 +1 @@\n-old\n+new', truncated: false })),
    gitChangesDiff: vi.fn(async () => ({ patch: '@@ -0,0 +1 @@\n+draft', truncated: false })),
    gitCommitFiles: vi.fn(async (_projectId: string, _input: { scope: string; paths: string[]; seen: Array<{ status: string; path: string; from?: string }>; message: string }) => ({ sha: 'P1', files: 1 })),
    gitPush: vi.fn(async (_projectId: string) => ({ ok: true as const })),
    gitPull: vi.fn(async (_projectId: string) => ({ ok: true as const })),
    gitHostingProviders: vi.fn(async () => [{ provider: 'github' as const, configured: false, account: null }]),
    previews: vi.fn(async (_workItemId: string) => [] as Array<{ shots: Array<{ attachmentId: string; title: string; route: string; viewport: 'desktop' | 'mobile'; url: string; attachment: { id: string; projectId: string; workItemId: string | null; conversationId: string | null; messageId: string | null; name: string; mimeType: string; sizeBytes: number; width: number | null; height: number | null; createdAt: string } }> }>),
  };
  const opened = { workItem: vi.fn(), conversation: vi.fn(), document: vi.fn(), agent: vi.fn() };
  const page = new GitPage({
    client: client as unknown as OrqestriaClient,
    openWorkItem: opened.workItem,
    openConversation: opened.conversation,
    openDocument: opened.document,
    openAgent: opened.agent,
  });
  document.body.appendChild(page.el);
  const rows = () => [...page.el.querySelectorAll<HTMLElement>('.git-row')];
  const row = (id: string) => page.el.querySelector<HTMLElement>(`.git-row[data-row-id="${id}"]`)!;
  const cell = (id: string, name: string) => row(id).querySelector<HTMLElement>(`.git-cell--${name}`)!.textContent;
  const key = (target: HTMLElement, name: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  const button = (label: string) => [...page.el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label || b.firstElementChild?.textContent === label)!;
  const panel = () => page.el.querySelector<HTMLElement>('.git-panel')!;
  return { page, client, opened, rows, row, cell, key, button, panel };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  localStorage.clear();
});

describe('Git page', () => {
  it('shows Live next to Done only for deployed work', async () => {
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { live: true }) } });
    const { page } = setup({ page: data });
    await page.show('p1');
    const states = [...page.el.querySelectorAll('.git-row--development .git-state')].map(el => el.textContent);
    expect(states).toEqual(['Done', 'Live']);
    expect(page.el.querySelector('[data-merge-work-item]')).toBeNull();
  });

  it('refreshes deployment badges after publishing and rollback events', async () => {
    vi.useFakeTimers();
    const data = mergedPage();
    const { page } = setup({ page: data });
    await page.show('p1');
    data.developments['wi-1']!.live = true;
    page.onEvent({ type: 'publish.run_state_changed', projectId: 'p1', payload: {}, createdAt: '' });
    await vi.advanceTimersByTimeAsync(600);
    expect(page.el.querySelector('.git-row--development')?.textContent).toContain('Live');
    data.developments['wi-1']!.live = false;
    page.onEvent({ type: 'golive.waiting', projectId: 'p1', payload: {}, createdAt: '' });
    await vi.advanceTimersByTimeAsync(600);
    expect(page.el.querySelector('.git-row--development')?.textContent).not.toContain('Live');
    page.hide();
  });

  it('requests merge once from the commit cell and refreshes the graph', async () => {
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { integrated: false, canMerge: true }) } });
    const { page, client } = setup({ page: data });
    await page.show('p1');
    let complete!: (value: {state: string}) => void;
    client.integrate.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const button = page.el.querySelector<HTMLButtonElement>('.git-cell--sha [data-merge-work-item]')!;
    expect(button).not.toBeNull();
    button.click(); button.click();
    expect(client.integrate).toHaveBeenCalledExactlyOnceWith('wi-1');
    expect(button.disabled).toBe(true);
    data.developments['wi-1']!.integrated = true;
    data.developments['wi-1']!.canMerge = false;
    complete({state: 'completed'});
    await tick(); await tick();
    expect(client.gitGraph.mock.calls.length).toBeGreaterThan(1);
    expect(page.el.querySelector('[data-merge-work-item]')).toBeNull();
  });

  it('shows a failed merge and leaves the branch available for retry', async () => {
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { integrated: false, canMerge: true }) } });
    const { page, client } = setup({ page: data });
    client.integrate.mockResolvedValueOnce({state: 'conflict'});
    await page.show('p1');
    page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.click();
    await tick(); await tick();
    expect(page.el.textContent).toContain('Merge conflicts');
    expect(page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.disabled).toBe(false);
  });

  it.each([
    ['conflict', 'Merge conflicts'],
    ['tests_failed', 'Checks failed'],
    ['checkout_dirty', 'uncommitted changes'],
  ] as const)('keeps the %s merge failure above the graph when selecting rows and refreshing', async (state, message) => {
    vi.useFakeTimers();
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { title: 'Verify database migrations', integrated: false, canMerge: true }) } });
    const { page, client, opened } = setup({ page: data });
    client.integrate.mockResolvedValueOnce(integrationResult(state));
    await page.show('p1');
    page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    page.select('dev:wi-1');
    page.onEvent({ type: `integration.${state}`, projectId: 'p1', payload: {}, createdAt: '' });
    await vi.advanceTimersByTimeAsync(600);
    const feedback = [...page.el.querySelectorAll<HTMLElement>('[role="alert"]')].find(el => el.textContent?.includes(message));
    expect(feedback?.textContent).toContain('Verify database migrations');
    expect(feedback!.compareDocumentPosition(page.el.querySelector('.git-body')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const open = feedback!.querySelector<HTMLButtonElement>('button:not([data-resolve-merge])')!;
    expect(open.textContent).toBe('Open task');
    open.click();
    expect(opened.workItem).toHaveBeenCalledWith('wi-1');
    await page.show('p2');
    expect(page.el.textContent).not.toContain(message);
    page.hide();
  });

  it('shows a rejected merge immediately while the graph refresh is still pending', async () => {
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { integrated: false, canMerge: true }) } });
    const { page, client } = setup({ page: data });
    await page.show('p1');
    client.integrate.mockRejectedValueOnce(new Error('Review approval is missing'));
    let finish!: (value: GitGraphPage) => void;
    client.gitGraph.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.click();
    await tick();
    expect(page.el.querySelector('[role="alert"]:not(:empty)')?.textContent).toContain('Review approval is missing');
    await page.show('p2');
    finish(data);
    await tick();
    expect(page.el.textContent).not.toContain('Review approval is missing');
    page.hide();
  });

  it.each([
    ['completed', 'Merged into main.'],
    ['nothing_to_integrate', 'This task branch is already included in main.'],
  ] as const)('reports %s even if the following graph refresh fails', async (state, message) => {
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { integrated: false, canMerge: true }) } });
    const { page, client } = setup({ page: data });
    await page.show('p1');
    client.integrate.mockResolvedValueOnce(integrationResult(state));
    client.gitGraph.mockRejectedValueOnce(new Error('offline'));
    page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.click();
    await tick(); await tick();
    expect([...page.el.querySelectorAll('[role="status"]')].some(el => el.textContent?.includes(message))).toBe(true);
    page.hide();
  });

  it('starts agent resolution once for the reported conflict and opens its task', async () => {
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { integrated: false, canMerge: true }) } });
    const { page, client, opened } = setup({ page: data });
    client.integrate.mockResolvedValueOnce(integrationResult('conflict'));
    await page.show('p1');
    page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.click();
    await tick(); await tick();
    const resolve = page.el.querySelector<HTMLButtonElement>('[data-resolve-merge]');
    expect(resolve?.textContent).toBe('Resolve with agent');
    let finish!: (value: { id: string }) => void;
    client.resolveMerge.mockImplementationOnce(() => new Promise(done => { finish = done; }));
    resolve!.click(); resolve!.click();
    expect(client.resolveMerge).toHaveBeenCalledExactlyOnceWith('wi-1', 'integration-1');
    expect(resolve!.disabled).toBe(true);
    expect(page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.disabled).toBe(true);
    data.developments['wi-1']!.state = 'running';
    data.developments['wi-1']!.canMerge = false;
    finish({ id: 'resolution-run' });
    await tick(); await tick();
    expect(opened.workItem).toHaveBeenCalledWith('wi-1');
    expect(page.el.textContent).toContain('Agent conflict resolution has started');
    expect(page.el.querySelector('[data-resolve-merge]')).toBeNull();
    page.hide();
  });

  it('keeps a refused resolution visible and retryable without reopening another project', async () => {
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { integrated: false, canMerge: true }) } });
    const { page, client, opened } = setup({ page: data });
    client.integrate.mockResolvedValueOnce(integrationResult('conflict'));
    await page.show('p1');
    page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.click();
    await tick(); await tick();
    client.resolveMerge.mockRejectedValueOnce(new Error('Project paused'));
    const resolve = page.el.querySelector<HTMLButtonElement>('[data-resolve-merge]');
    expect(resolve).not.toBeNull();
    resolve!.click();
    await tick(); await tick();
    expect(page.el.querySelector('.git-merge-feedback [role="alert"]')?.textContent).toContain('Project paused');
    const retry = page.el.querySelector<HTMLButtonElement>('[data-resolve-merge]')!;
    expect(retry.disabled).toBe(false);
    let finish!: (value: { id: string }) => void;
    client.resolveMerge.mockImplementationOnce(() => new Promise(done => { finish = done; }));
    retry.click();
    await page.show('p2');
    finish({ id: 'resolution-run' });
    await tick();
    expect(opened.workItem).not.toHaveBeenCalled();
    expect(page.el.querySelector('.git-merge-feedback__item')).toBeNull();
    page.hide();
  });

  it.each(['tests_failed', 'checkout_dirty', 'completed', 'nothing_to_integrate'] as const)('does not offer conflict resolution for %s', async state => {
    const data = mergedPage({ developments: { 'wi-1': development('wi-1', { integrated: false, canMerge: true }) } });
    const { page, client } = setup({ page: data });
    client.integrate.mockResolvedValueOnce(integrationResult(state));
    await page.show('p1');
    page.el.querySelector<HTMLButtonElement>('[data-merge-work-item]')!.click();
    await tick(); await tick();
    expect(page.el.querySelector('[data-resolve-merge]')).toBeNull();
    page.hide();
  });

  it('offers one repository connection action when a project is selected', async () => {
    const { page, button } = setup();
    await page.show('p1');
    expect(button('Connect repository')).toBeDefined();
    expect(button('Connect repository').disabled).toBe(false);
    await page.show(null);
    expect(button('Connect repository').disabled).toBe(true);
  });

  it('opens the connection assistant from its typed deep link and closes it on project changes', async () => {
    const { page, client, button } = setup();
    await page.show('p1', { connect: true });
    await tick();
    expect(document.querySelectorAll('dialog.git-connect')).toHaveLength(1);
    await page.show('p1', { connect: true });
    expect(document.querySelectorAll('dialog.git-connect')).toHaveLength(1);
    expect(client.gitHostingProviders).toHaveBeenCalledOnce();
    expect(client.gitCommit).not.toHaveBeenCalled();
    await page.show('p2');
    expect(document.querySelector('dialog.git-connect')).toBeNull();
    button('Connect repository').click(); await tick();
    expect(document.querySelector('dialog.git-connect')).not.toBeNull();
    page.hide();
    expect(document.querySelector('dialog.git-connect')).toBeNull();
  });

  it('shows a merged three-commit task as one development row and expands it on Enter, remembering it', async () => {
    const { page, rows, row, key } = setup();
    await page.show('p1');
    expect(rows().map((r) => r.dataset.rowId)).toEqual(['dev:wi-1', 'A2', 'A1']);
    expect(page.el.querySelectorAll('.git-row--development')).toHaveLength(1);
    const dev = row('dev:wi-1');
    expect(dev.textContent).toContain('Item wi-1');
    expect(dev.textContent).toContain('4 commits');
    expect(dev.textContent).toContain('integrated');

    page.select('dev:wi-1');
    key(row('dev:wi-1'), 'Enter');
    expect(rows().map((r) => r.dataset.rowId)).toEqual(['dev:wi-1', 'M', 'F3', 'F2', 'F1', 'A2', 'A1']);
    expect(row('F3').classList.contains('git-row--indent')).toBe(true);
    expect(row('dev:wi-1').getAttribute('aria-selected')).toBe('true');
    expect(JSON.parse(localStorage.getItem('orqestria.git.expanded.p1')!)).toEqual(['wi-1']);

    key(row('dev:wi-1'), ' ');
    expect(rows()).toHaveLength(3);
    expect(JSON.parse(localStorage.getItem('orqestria.git.expanded.p1')!)).toEqual([]);
  });

  it('opens with the developments this browser left expanded', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const { page, rows, row } = setup();
    await page.show('p1');
    expect(rows()).toHaveLength(7);
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(rows()).toHaveLength(3);
  });

  it('expands a development when its merge point is clicked', async () => {
    const { page, rows, row } = setup();
    await page.show('p1');
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(rows()).toHaveLength(7);
    expect(row('dev:wi-1').getAttribute('aria-selected')).toBe('true');
  });

  it('keeps open, with a toggle that says why, a development that other work interleaves', async () => {
    const { page: git, rows, row, key } = setup({ page: interleavedPage() });
    await git.show('p1');
    const toggle = row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!;
    expect(toggle.classList.contains('git-toggle--fixed')).toBe(true);
    expect(toggle.title).toBe('Other work is interleaved here, so this development stays open');
    const before = rows().length;
    toggle.click();
    git.select('dev:wi-1');
    key(row('dev:wi-1'), 'Enter');
    expect(rows()).toHaveLength(before);
    expect(localStorage.getItem('orqestria.git.expanded.p1')).toBeNull();
  });

  it('holds open only what folding would leave open, also after a stored expansion', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1', 'wi-2']));
    const { page: git, rows, row } = setup({ page: interleavedPage() });
    await git.show('p1');
    const fixed = (id: string) => row(id).querySelector('.git-toggle')!.classList.contains('git-toggle--fixed');
    expect(fixed('dev:wi-1')).toBe(true);
    expect(fixed('dev:wi-2')).toBe(false);
    const before = rows().length;
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(rows()).toHaveLength(before);
    expect(JSON.parse(localStorage.getItem('orqestria.git.expanded.p1')!)).toEqual(['wi-1', 'wi-2']);
    row('dev:wi-2').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(row('dev:wi-2').classList.contains('git-row--header')).toBe(false);
    expect(JSON.parse(localStorage.getItem('orqestria.git.expanded.p1')!)).toEqual(['wi-1']);
    expect(fixed('dev:wi-1')).toBe(true);
  });

  it('calls the leftovers of a stopped or finished task "left over", with what can be done', async () => {
    const ended = { ...changes('wt-1', { workItemId: 'wi-1', branch: 'cai/wi-1', head: 'F3', forgotten: true }), taskEnded: true } as GitWorkingChanges;
    const { page, row } = setup({ changes: [ended] });
    await page.show('p1');
    await tick();
    const badge = row('wip:wt-1').querySelector<HTMLElement>('.git-badge--forgotten')!;
    expect(badge.textContent).toContain('left over');
    expect(badge.title).toContain('discard them');
  });

  it('marks forgotten uncommitted changes with a warning and the word "forgotten"', async () => {
    const wip = [
      changes('wt-1', { workItemId: 'wi-1', branch: 'cai/wi-1', head: 'F3', forgotten: true, files: [{ status: ' M', path: 'a.ts' }, { status: '??', path: 'b.ts' }] }),
      changes('wt-2', { workItemId: 'wi-2', branch: 'cai/wi-2', head: 'A1', activity: { runState: 'active', agent: leo } }),
    ];
    const { page, row, client } = setup({ changes: wip });
    await page.show('p1');
    await tick();
    const forgotten = row('wip:wt-1');
    expect(forgotten.classList.contains('git-row--forgotten')).toBe(true);
    expect(forgotten.textContent).toContain('Uncommitted changes · 2 files');
    expect(forgotten.textContent).toContain('forgotten');
    expect(row('wip:wt-2').classList.contains('git-row--forgotten')).toBe(false);
    expect(row('wip:wt-2').textContent).toContain('Leo is working');
    // wi-2 has no commit on the page: its title comes from its development card.
    expect(client.gitDevelopment).toHaveBeenCalledWith('p1', 'wi-2');
    expect(row('wip:wt-2').textContent).toContain('Fresh wi-2');
    // The development row counts its uncommitted files.
    expect(row('dev:wi-1').textContent).toContain('2 uncommitted files');
  });

  it('names the project folder\'s changes without a development', async () => {
    const { page, row } = setup({ changes: [changes('checkout', { files: [{ status: ' M', path: 'a.ts' }] })] });
    await page.show('p1');
    expect(row('wip:checkout').textContent).toContain('Uncommitted changes in the project folder · 1 file');
  });

  it('shows tokens as reported: 1.2k for 1 000 + 200, n/a for a manual commit or an unreported run, a dash for a merge', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const { page, cell } = setup();
    await page.show('p1');
    expect(cell('F3', 'tokens')).toBe('1.2k');
    expect(cell('F2', 'tokens')).toBe('n/a');
    expect(cell('A2', 'tokens')).toBe('n/a');
    expect(cell('M', 'tokens')).toBe('—');
    // The development row sums the development, and says when not every run reported.
    expect(cell('dev:wi-1', 'tokens')).toBe('3.6k');
  });

  it('names who made each commit: the lead agent with its head, Orqestria with its mark, the author with the AI co-author\'s CLI as a chip', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const { page, row } = setup();
    await page.show('p1');
    const who = (id: string) => row(id).querySelector<HTMLElement>('.git-cell--who')!;
    const name = (id: string) => who(id).querySelector('.git-who__name')?.textContent;
    const chips = (id: string) => [...who(id).querySelectorAll('.git-who__cli')].map((chip) => chip.textContent);
    expect([name('F3'), who('F3').querySelector('.avatar')?.getAttribute('title')]).toEqual(['Leo', 'Leo']);
    expect(name('M')).toBe('Orqestria');
    expect(who('M').querySelector<HTMLImageElement>('img.git-who__mark')!.getAttribute('src')).toBe('/brand/orqestria-mark.png');
    expect([name('A2'), chips('A2')]).toEqual(['Gábor', ['Claude Code']]);
    expect([name('A1'), chips('A1')]).toEqual(['Gábor', []]);
    // The cell ends in an ellipsis where it is too narrow; its title holds the whole text.
    expect(['F3', 'M', 'A2', 'A1'].map((id) => who(id).title)).toEqual(['Leo', 'Orqestria', 'Gábor · Claude Code', 'Gábor']);
    // An expanded development's header shows the heads of its agents there, a collapsed one on its line.
    expect(row('dev:wi-1').querySelectorAll('.git-cell--who .avatar')).toHaveLength(2);
  });

  it('says n/a for the agents and tokens of a development made in another Orqestria', async () => {
    const page = mergedPage({
      developments: { 'wi-1': development('wi-1', { known: false, title: 'Imported work', state: null, agents: [], branch: null }) },
      attribution: { ...mergedPage().attribution, F3: plain('F3', 'foreign') },
    });
    const { page: git, cell, row } = setup({ page });
    await git.show('p1');
    expect(row('dev:wi-1').textContent).toContain('made in another Orqestria');
    expect(cell('dev:wi-1', 'who')).toBe('n/a');
    expect(cell('dev:wi-1', 'tokens')).toBe('n/a');
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(cell('F3', 'who')).toBe('n/a');
    expect(cell('F3', 'tokens')).toBe('n/a');
  });

  it('shows at most three heads on a collapsed development\'s line, and lists its agents in the Who column with links to their profiles', async () => {
    const agents = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, name: id.toUpperCase(), avatarUrl: null, provider: 'codex' }));
    const { page, row, opened } = setup({ page: mergedPage({ developments: { 'wi-1': development('wi-1', { agents }) } }) });
    await page.show('p1');
    const line = row('dev:wi-1').querySelector('.git-cell--graph .git-line-heads')!;
    expect([...line.querySelectorAll('.avatar')].map((a) => a.getAttribute('aria-label'))).toEqual(['A', 'B', 'C']);
    expect(line.querySelector<HTMLElement>('.git-line-heads__more')!.title).toBe('D, E, F');
    expect(line.textContent).toContain('+3');
    const collapsedWho = row('dev:wi-1').querySelector<HTMLElement>('.git-cell--who')!;
    expect(collapsedWho.querySelectorAll('.avatar')).toHaveLength(4);
    expect([...collapsedWho.querySelectorAll('.git-who__link')].map((el) => el.textContent)).toEqual(['A', 'B', 'C', 'D']);
    expect(collapsedWho.textContent).toContain('+2');
    collapsedWho.querySelector<HTMLElement>('.git-who__link[data-agent-id="b"]')!.click();
    expect(opened.agent).toHaveBeenLastCalledWith('b');
    expect(row('dev:wi-1').getAttribute('aria-selected')).toBe('false');
    // Open, the header lists them in its Who column too, and a checkpoint row's agent opens its profile.
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    const who = row('dev:wi-1').querySelector('.git-cell--who')!;
    expect(who.querySelectorAll('.avatar')).toHaveLength(4);
    expect(who.textContent).toContain('+2');
    row('F3').querySelector<HTMLElement>('.git-cell--who [data-agent-id="a1"]')!.click();
    expect(opened.agent).toHaveBeenLastCalledWith('a1');
  });

  it('shows a task branch with no commit of its own as its development\'s title, read once per project, never as cai/…', async () => {
    const base = mergedPage();
    const page = mergedPage({
      commits: base.commits.map((c) => (c.sha === 'A2' ? { ...c, refs: ['cai/wi-9-waiting'] } : c)),
      branches: { 'cai/wi-1': 'wi-1', 'cai/wi-9-waiting': 'wi-9' },
    });
    const { page: git, client, row } = setup({ page });
    await git.show('p1');
    await tick();
    const pill = row('A2').querySelector<HTMLElement>('.git-pill')!;
    expect(pill.textContent).toBe('Fresh wi-9');
    expect(pill.getAttribute('style')).toContain(developmentColor('wi-9'));
    expect(client.gitDevelopment.mock.calls).toEqual([['p1', 'wi-9']]);
    await git.show('p1');
    await tick();
    expect(client.gitDevelopment).toHaveBeenCalledTimes(1);
    expect(git.el.textContent).not.toContain('cai/');
  });

  it('shows the branches by name on a page from a server that names no task branches (the interface rebuilt before a restart)', async () => {
    const base = mergedPage();
    const { branches: _older, ...page } = mergedPage({ commits: base.commits.map((c) => (c.sha === 'A2' ? { ...c, refs: ['cai/wi-9-waiting'] } : c)) });
    const { page: git, row } = setup({ page: page as GitGraphPage });
    await git.show('p1');
    expect(row('A2').querySelector('.git-pill')!.textContent).toBe('cai/wi-9-waiting');
  });

  it('shows branches as pills: the default branch by name, a task branch as its development\'s title, never cai/…', async () => {
    const base = mergedPage();
    const refs: Record<string, string[]> = { M: ['main'], F3: ['cai/wi-1'], A2: ['cai/wi-2'], A1: ['feature'] };
    const page = mergedPage({
      commits: base.commits.map((c) => ({ ...c, refs: refs[c.sha] ?? [] })),
      developments: { ...base.developments, 'wi-2': development('wi-2', { title: 'Login', parentTitle: 'Accounts' }) },
    });
    const { page: git, row } = setup({ page });
    await git.show('p1');
    const pills = (id: string) => [...row(id).querySelectorAll('.git-pill')].map((p) => p.textContent);
    // Folded, the development row names itself by its title, not as a pill, and leaves the branches pointing into it to its commit rows.
    expect(row('dev:wi-1').querySelector('.git-row__title')!.textContent).toBe('Item wi-1');
    expect(pills('dev:wi-1')).toEqual([]);
    expect(pills('A2')).toEqual(['Accounts › Login']);
    expect(pills('A1')).toEqual(['feature']);
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(pills('dev:wi-1')).toEqual([]);
    expect(row('dev:wi-1').querySelector('.git-row__title')!.textContent).toBe('Item wi-1');
    expect(pills('M')).toEqual(['Item wi-1', 'main']);
    expect(pills('F3')).toEqual(['Item wi-1']);
    expect(row('F3').querySelector('.git-pill .bx-git-branch')).not.toBeNull();
    expect(git.el.textContent).not.toContain('cai/');
  });

  it('marks dates as time values and short commit ids as volatile', async () => {
    const { page, row } = setup();
    await page.show('p1');
    const time = row('A2').querySelector('time')!;
    expect(time.hasAttribute('data-time')).toBe(true);
    expect(time.getAttribute('datetime')).toBe('2026-10-19T10:00:00+02:00');
    const sha = row('A2').querySelector('.git-cell--sha [data-volatile]')!;
    expect(sha.textContent).toBe('A2');
    const long = setup({ page: mergedPage({ commits: [commit('0123456789abcdef', [])], defaultTip: '0123456789abcdef', developments: {}, attribution: {} }) });
    await long.page.show('p1');
    expect(long.row('0123456789abcdef').querySelector('.git-cell--sha [data-volatile]')!.textContent).toBe('0123456');
  });

  it('is a tree grid of rows: Up and Down move the selection, Home and End jump to the ends', async () => {
    const { page, rows, row, key, button } = setup();
    await page.show('p1');
    expect(page.el.querySelector('.git-rows')!.getAttribute('role')).toBe('treegrid');
    expect(rows().every((r) => r.getAttribute('role') === 'row')).toBe(true);
    expect(rows().every((r) => [...r.children].every((cell) => cell.getAttribute('role') === 'gridcell'))).toBe(true);
    // A development is a parent row; its commits, once open, are its children.
    expect([row('dev:wi-1').getAttribute('aria-expanded'), row('dev:wi-1').getAttribute('aria-level'), row('A2').getAttribute('aria-level')]).toEqual(['false', '1', '1']);
    expect(row('A2').hasAttribute('aria-expanded')).toBe(false);
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect([row('dev:wi-1').getAttribute('aria-expanded'), row('F3').getAttribute('aria-level')]).toEqual(['true', '2']);
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    const selected = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.rowId);

    row('dev:wi-1').click();
    expect(selected()).toEqual(['dev:wi-1']);
    key(row('dev:wi-1'), 'ArrowDown');
    expect(selected()).toEqual(['A2']);
    expect(document.activeElement).toBe(row('A2'));
    expect(row('A2').tabIndex).toBe(0);
    expect(row('dev:wi-1').tabIndex).toBe(-1);
    key(row('A2'), 'ArrowUp');
    expect(selected()).toEqual(['dev:wi-1']);
    key(row('dev:wi-1'), 'End');
    expect(selected()).toEqual(['A1']);
    key(row('A1'), 'ArrowDown');
    expect(selected()).toEqual(['A1']);
    key(row('A1'), 'Home');
    expect(selected()).toEqual(['dev:wi-1']);
  });

  it('opens a development with Right and closes it with Left, Left on a commit under it going to its header, as a tree grid does', async () => {
    const { page, rows, row, key } = setup();
    await page.show('p1');
    const selected = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.rowId);
    row('dev:wi-1').click();
    key(row('dev:wi-1'), 'ArrowRight');
    expect(row('dev:wi-1').getAttribute('aria-expanded')).toBe('true');
    expect([selected(), document.activeElement]).toEqual([['dev:wi-1'], row('dev:wi-1')]);
    expect(localStorage.getItem('orqestria.git.expanded.p1')).toBe('["wi-1"]');
    // Right on an open one, Left on a row that is no child: nothing changes.
    key(row('dev:wi-1'), 'ArrowRight');
    expect(row('dev:wi-1').getAttribute('aria-expanded')).toBe('true');
    key(row('A2'), 'ArrowLeft');
    expect(selected()).toEqual(['dev:wi-1']);
    // From a commit of the open development, Left goes to its header; Left there closes it.
    key(row('dev:wi-1'), 'ArrowDown');
    key(row('M'), 'ArrowDown');
    expect([selected(), row('F3').getAttribute('aria-level')]).toEqual([['F3'], '2']);
    key(row('F3'), 'ArrowLeft');
    expect([selected(), document.activeElement]).toEqual([['dev:wi-1'], row('dev:wi-1')]);
    key(row('dev:wi-1'), 'ArrowLeft');
    expect(row('dev:wi-1').getAttribute('aria-expanded')).toBe('false');
    expect([selected(), document.activeElement]).toEqual([['dev:wi-1'], row('dev:wi-1')]);
    expect(localStorage.getItem('orqestria.git.expanded.p1')).toBe('[]');
  });

  it('keeps the arrow keys moving through the rows while the focus is on a row\'s button', async () => {
    const documents = [{ documentId: 'd1', title: 'Layers' }];
    const { page, rows, row, key, opened } = setup({ page: mergedPage({ developments: { 'wi-1': development('wi-1', { documents }) } }) });
    await page.show('p1');
    const selected = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.rowId);
    row('dev:wi-1').click();
    const toggle = row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!;
    toggle.focus();
    key(toggle, 'ArrowRight');
    expect(row('dev:wi-1').getAttribute('aria-expanded')).toBe('true');
    key(row('dev:wi-1').querySelector<HTMLElement>('.git-doc')!, 'ArrowDown');
    expect([selected(), document.activeElement]).toEqual([['M'], row('M')]);
    key(row('M'), 'ArrowUp');
    const chip = row('dev:wi-1').querySelector<HTMLElement>('.git-doc')!;
    chip.focus();
    key(chip, 'ArrowLeft');
    expect(row('dev:wi-1').getAttribute('aria-expanded')).toBe('false');
    // Enter and Space stay the button's own: the row does not toggle as well.
    key(row('dev:wi-1').querySelector<HTMLElement>('.git-doc')!, 'Enter');
    expect(row('dev:wi-1').getAttribute('aria-expanded')).toBe('false');
    expect(opened.document).not.toHaveBeenCalled();
  });

  it('shows Pull and dark Push buttons with commit counts on the right of the toolbar, and runs push / pull', async () => {
    const options = { page: mergedPage() };
    const { page, client, button } = setup(options);
    await page.show('p1');
    // Without an upstream branch, both Pull and Push are disabled.
    const pull = button('Pull');
    const push = button('Push');
    expect(push.classList.contains('cai-button--dark')).toBe(true);
    expect(pull.disabled).toBe(true);
    expect(pull.title).toBe('This branch has no upstream configured');
    expect(push.disabled).toBe(true);
    expect(push.title).toBe('This branch has no upstream configured');
    expect(push.querySelector<HTMLElement>('.git-toolbar__count')!.hidden).toBe(true);

    // With an upstream and 3 commits ahead / 1 behind, both show their counts and are enabled.
    options.page = mergedPage({ sync: { branch: 'main', upstream: 'origin/main', ahead: 3, behind: 1 } });
    await page.show('p1');
    expect(pull.disabled).toBe(false);
    expect(pull.title).toBe('1 commit behind origin/main — pull (fast-forward only)');
    expect(pull.querySelector<HTMLElement>('.git-toolbar__count')!.hidden).toBe(false);
    expect(pull.querySelector<HTMLElement>('.git-toolbar__count')!.textContent).toBe('1');
    expect(push.disabled).toBe(false);
    expect(push.title).toBe('Push 3 commits to origin/main');
    expect(push.querySelector<HTMLElement>('.git-toolbar__count')!.hidden).toBe(false);
    expect(push.querySelector<HTMLElement>('.git-toolbar__count')!.textContent).toBe('3');

    // Clicking Push calls gitPush and reloads the graph.
    options.page = mergedPage({ sync: { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 } });
    push.click();
    await tick();
    await tick();
    expect(client.gitPush).toHaveBeenCalledWith('p1');
    expect(push.disabled).toBe(true);
    expect(push.title).toBe('Nothing to push to origin/main');
    expect(push.querySelector<HTMLElement>('.git-toolbar__count')!.hidden).toBe(true);
    expect(pull.disabled).toBe(false);
    expect(pull.title).toBe('Pull from origin/main (fast-forward only)');

    // Clicking Pull calls gitPull; if it fails, the toolbar shows the error.
    client.gitPull.mockRejectedValueOnce(new Error('Not possible to fast-forward'));
    pull.click();
    await tick();
    await tick();
    expect(client.gitPull).toHaveBeenCalledWith('p1');
    expect(page.el.querySelector('.git-toolbar__error')?.textContent).toBe('Not possible to fast-forward');
  });

  it('selects through select() alone: commit:<sha> as an alias, null for none, and every change the page makes itself', async () => {
    const { page, rows, row, key } = setup();
    await page.show('p1');
    const selected = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.rowId);
    page.select('commit:A2');
    expect(selected()).toEqual(['A2']);
    page.select('nothing-here');
    expect(selected()).toEqual(['A2']);
    page.select(null);
    expect(selected()).toEqual([]);

    const select = vi.spyOn(page, 'select');
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    page.select('F3');
    select.mockClear();
    // F3 folds into its development when collapsed, which takes the selection.
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(select).toHaveBeenCalledWith('dev:wi-1');
    expect(selected()).toEqual(['dev:wi-1']);
    select.mockClear();
    key(row('dev:wi-1'), 'Enter');
    expect(select).toHaveBeenCalledWith('dev:wi-1');
    select.mockClear();
    row('A1').click();
    expect(select).toHaveBeenCalledWith('A1');
    select.mockClear();
    await page.show(null);
    expect(select).toHaveBeenCalledWith(null);
  });

  it('loads more commits with the first page\'s tips and appends them', async () => {
    const more = mergedPage({ tips: [], commits: [commit('Z1', [])], hasMore: false, developments: {}, attribution: { Z1: plain('Z1', 'manual') } });
    const first = mergedPage({
      hasMore: true,
      tips: ['M', 'X'],
      commits: mergedPage().commits.map((c) => (c.sha === 'A1' ? { ...c, parents: ['Z1'] } : c)),
    });
    const { page, client, rows, button } = setup({ page: first, more });
    await page.show('p1');
    button('Load more').click();
    await tick();
    expect(client.gitGraph).toHaveBeenLastCalledWith('p1', { skip: 6, tips: ['M', 'X'] });
    expect(rows().map((r) => r.dataset.rowId)).toEqual(['dev:wi-1', 'A2', 'A1', 'Z1']);
    expect(page.el.querySelector('.git-more')).toBeNull();
  });

  describe('Load more while a reload is on its way', () => {
    const morePage = (commits: GitLogCommit[]) => mergedPage({ tips: [], commits, hasMore: false, developments: {}, attribution: {} });

    it('drops the next page when the reload lands first: it continues a graph that is gone', async () => {
      const first = mergedPage({ hasMore: true, commits: mergedPage().commits.map((c) => (c.sha === 'A1' ? { ...c, parents: ['Z1'] } : c)) });
      const { page, client, rows, button } = setup({ page: first });
      await page.show('p1');
      const reload = deferred<GitGraphPage>();
      const more = deferred<GitGraphPage>();
      client.gitGraph.mockImplementationOnce(() => reload.promise).mockImplementationOnce(() => more.promise);
      const reloading = page.show('p1');
      button('Load more').click();
      reload.resolve({ ...first, commits: [commit('N1', ['M']), ...first.commits] });
      await reloading;
      more.resolve(morePage([commit('Z1', [])]));
      await tick();
      expect(rows().map((r) => r.dataset.rowId)).toEqual(['N1', 'dev:wi-1', 'A2', 'A1']);
      expect(button('Load more').disabled).toBe(false);
    });

    it('asks again, for as many commits, when the next page lands first', async () => {
      const first = mergedPage({ defaultTip: 'c0', tips: ['c0'], commits: linear(0, 300), hasMore: true, developments: {}, attribution: {} });
      const { page, client, rows, button } = setup({ page: first });
      await page.show('p1');
      const reload = deferred<GitGraphPage>();
      const more = deferred<GitGraphPage>();
      const again = deferred<GitGraphPage>();
      client.gitGraph
        .mockImplementationOnce(() => reload.promise)
        .mockImplementationOnce(() => more.promise)
        .mockImplementationOnce(() => again.promise);
      const reloading = page.show('p1');
      button('Load more').click();
      more.resolve(morePage(linear(300, 301)));
      await tick();
      expect(rows()).toHaveLength(301);
      // The reload was sized for 300 commits: shown, it would cut the list back.
      reload.resolve(first);
      await tick();
      expect(rows()).toHaveLength(301);
      expect(client.gitGraph).toHaveBeenLastCalledWith('p1', { limit: 301 });
      again.resolve({ ...first, commits: linear(0, 301), hasMore: false });
      await reloading;
      expect(rows()).toHaveLength(301);
      expect(page.el.querySelector('.git-more')).toBeNull();
    });
  });

  it('keeps the list where it is on a refresh: the focused row keeps the focus without scrolling', async () => {
    vi.useFakeTimers();
    const { page, client, row, key } = setup({ changes: [changes('checkout')] });
    await page.show('p1');
    row('A2').click();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    try {
      key(row('A2'), 'ArrowDown');
      expect(focus).toHaveBeenLastCalledWith({ preventScroll: false });
      // The 10 s status read finds something new.
      client.gitChanges.mockResolvedValue([changes('checkout', { files: [{ status: ' M', path: 'a.ts' }, { status: ' M', path: 'b.ts' }] })]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(row('wip:checkout').textContent).toContain('2 files');
      expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
      expect(document.activeElement).toBe(row('A1'));
      // So does a live event's reload.
      page.onEvent({ type: 'git.committed', projectId: 'p1', payload: {}, createdAt: '' });
      await vi.advanceTimersByTimeAsync(600);
      expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
      expect(document.activeElement).toBe(row('A1'));
      // A toggle the person makes brings its row into view.
      key(row('A1'), 'Home');
      key(row('dev:wi-1'), 'Enter');
      expect(focus).toHaveBeenLastCalledWith({ preventScroll: false });
    } finally {
      focus.mockRestore();
    }
  });

  it('reads the changes one request at a time', async () => {
    vi.useFakeTimers();
    const { page, client } = setup();
    await page.show('p1');
    const slow = deferred<GitWorkingChanges[]>();
    client.gitChanges.mockImplementationOnce(() => slow.promise);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(client.gitChanges).toHaveBeenCalledTimes(2);
    slow.resolve([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.gitChanges).toHaveBeenCalledTimes(3);
  });

  it('never shows older uncommitted changes over newer ones', async () => {
    vi.useFakeTimers();
    const { page, client, row } = setup({ changes: [changes('checkout')] });
    await page.show('p1');
    const graph = deferred<GitGraphPage>();
    const older = deferred<GitWorkingChanges[]>();
    client.gitGraph.mockImplementationOnce(() => graph.promise);
    client.gitChanges.mockImplementationOnce(() => older.promise);
    // A reload asks first and hangs; the status read asks later and answers first.
    page.onEvent({ type: 'git.committed', projectId: 'p1', payload: {}, createdAt: '' });
    await vi.advanceTimersByTimeAsync(600);
    client.gitChanges.mockResolvedValueOnce([changes('checkout', { files: [{ status: ' M', path: 'a.ts' }, { status: ' M', path: 'b.ts' }] })]);
    await vi.advanceTimersByTimeAsync(9_400);
    expect(row('wip:checkout').textContent).toContain('2 files');
    older.resolve([changes('checkout')]);
    graph.resolve(mergedPage({ commits: [commit('N1', ['M']), ...mergedPage().commits] }));
    await vi.advanceTimersByTimeAsync(0);
    // The reload's graph shows, its older changes do not.
    expect(row('N1')).not.toBeNull();
    expect(row('wip:checkout').textContent).toContain('2 files');
  });

  it('re-reads the uncommitted changes every 10 seconds while shown, and stops when hidden', async () => {
    vi.useFakeTimers();
    const { page, client } = setup();
    await page.show('p1');
    expect(client.gitChanges).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.gitChanges).toHaveBeenCalledTimes(2);
    page.hide();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.gitChanges).toHaveBeenCalledTimes(2);
  });

  it('reloads on events that change commits, worktrees or runs of its project, and not on others', async () => {
    vi.useFakeTimers();
    const { page, client } = setup();
    await page.show('p1');
    const event = (type: string, projectId = 'p1') => page.onEvent({ type, projectId, payload: {}, createdAt: '' });
    event('chat.message_completed');
    event('execution.activity');
    event('worktree.checkpointed', 'p2');
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.gitGraph).toHaveBeenCalledTimes(1);
    // A burst is one reload.
    event('run.started');
    event('worktree.checkpointed');
    await vi.advanceTimersByTimeAsync(600);
    expect(client.gitGraph).toHaveBeenCalledTimes(2);
    // A document written (a development log after its integration) shows in the row's document chips.
    for (const type of ['integration.completed', 'git.committed', 'run.paused', 'approval.requested', 'artifact.frozen', 'work_item.state_changed', 'knowledge.revised']) {
      event(type);
      await vi.advanceTimersByTimeAsync(600);
    }
    // Within the 10 seconds of the status poll, so every read of the changes came with a reload.
    expect(client.gitGraph).toHaveBeenCalledTimes(9);
    expect(client.gitChanges).toHaveBeenCalledTimes(9);
    page.hide();
    event('git.committed');
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.gitGraph).toHaveBeenCalledTimes(9);
  });

  it('asks for a project without one, and says when there are no commits', async () => {
    const none = setup();
    await none.page.show(null);
    expect(none.page.el.textContent).toContain('Choose a project');
    expect(none.client.gitGraph).not.toHaveBeenCalled();

    const empty = setup({ page: mergedPage({ commits: [], defaultTip: null, tips: [], developments: {}, attribution: {} }) });
    await empty.page.show('p1');
    expect(empty.page.el.textContent).toContain('No commits yet');
  });

  it('drops an answer for the project it has left', async () => {
    const { page, client, rows } = setup();
    let answer: (value: GitGraphPage) => void = () => undefined;
    client.gitGraph.mockImplementationOnce(() => new Promise<GitGraphPage>((resolve) => { answer = resolve; }));
    const loading = page.show('p1');
    await page.show(null);
    answer(mergedPage());
    await loading;
    expect(rows()).toHaveLength(0);
    expect(page.el.textContent).toContain('Choose a project');
  });

  it('says why a first load failed and tries again on request', async () => {
    const { page, client, rows, button } = setup();
    client.gitGraph.mockRejectedValueOnce(new Error('The repository folder is gone'));
    await page.show('p1');
    expect(page.el.textContent).toContain('The Git page could not load');
    expect(page.el.textContent).toContain('The repository folder is gone');
    button('Try again').click();
    await tick();
    expect(rows()).toHaveLength(3);
  });

  describe('links', () => {
    const selected = (rows: () => HTMLElement[]) => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.rowId);
    /** mergedPage with commit ids as git writes them, which a link can name: e0… merged wi-1's f3…, f2…, f1… after a2…. */
    const hexPage = (extra: Partial<GitGraphPage> = {}) => mergedPage({
      defaultTip: 'e0e0e0e0',
      tips: ['e0e0e0e0'],
      commits: [
        integrate('e0e0e0e0', ['a2a2a2a2', 'f3f3f3f3'], 'wi-1'),
        work('f3f3f3f3', ['f2f2f2f2'], 'wi-1'),
        work('f2f2f2f2', ['f1f1f1f1'], 'wi-1'),
        work('f1f1f1f1', ['a1a1a1a1'], 'wi-1'),
        commit('a2a2a2a2', ['a1a1a1a1']),
        commit('a1a1a1a1', []),
      ],
      attribution: {},
      ...extra,
    });
    /** Older commits d0000, d0001, …, newest first, each the child of the next. */
    const older = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => commit(`d${String(from + i).padStart(4, '0')}`, [`d${String(from + i + 1).padStart(4, '0')}`]));
    const olderPage = (from: number, to: number) => mergedPage({ tips: [], commits: older(from, to), hasMore: true, developments: {}, attribution: {} });
    /** hexPage with more to load; `next` gives each further page, by default ten older commits with more after them. */
    const paged = (next: (index: number) => GitGraphPage | Promise<GitGraphPage> = (index) => olderPage(index * 10, index * 10 + 10)) => {
      const first = hexPage({ hasMore: true, commits: hexPage().commits.map((c) => (c.sha === 'a1a1a1a1' ? { ...c, parents: ['d0000'] } : c)) });
      const harness = setup({ page: first });
      let asked = 0;
      harness.client.gitGraph.mockImplementation(async (_projectId: string, query: { tips?: string[] } = {}) => (query.tips ? next(asked++) : first));
      return { ...harness, first };
    };

    it('selects and expands the commit or development a link points at, by a whole or short id in any case, and a later link on the page reads nothing again', async () => {
      const { page, client, row, rows } = setup({ page: hexPage() });
      await page.show('p1', { sha: 'f2f2f2f2' });
      expect(rows()).toHaveLength(7);
      expect(selected(rows)).toEqual(['f2f2f2f2']);
      await page.show('p1', gitFocus('#/git/commit/F3F3'));
      expect(selected(rows)).toEqual(['f3f3f3f3']);
      await page.show('p1', { workItemId: 'wi-1' });
      expect(row('dev:wi-1').getAttribute('aria-selected')).toBe('true');
      expect(client.gitGraph).toHaveBeenCalledTimes(1);
      expect(client.gitChanges).toHaveBeenCalledTimes(1);
      // Coming back from another page reads everything again.
      page.hide();
      await page.show('p1', { sha: 'a2a2' });
      expect(client.gitGraph).toHaveBeenCalledTimes(2);
      expect(selected(rows)).toEqual(['a2a2a2a2']);
    });

    it('says at once that a link names no commit when its id cannot be one, without looking further', async () => {
      const { page, client, rows, panel } = paged();
      for (const sha of ['nowhere', 'abc', 'a'.repeat(41)]) {
        await page.show('p1', { sha });
        expect(selected(rows), sha).toEqual([]);
        expect(panel().querySelector('[role="status"]')!.textContent, sha).toBe('This link does not name a commit.');
      }
      expect(client.gitGraph).toHaveBeenCalledTimes(1);
    });

    it('keeps a link through a failed first load, says nothing about it, and follows it once a retry loads the commits', async () => {
      const { page, client, rows, panel, button } = setup({ page: hexPage() });
      client.gitGraph.mockRejectedValueOnce(new Error('The repository folder is gone'));
      await page.show('p1', { sha: 'f2f2' });
      expect(page.el.textContent).toContain('The Git page could not load');
      expect(panel().textContent).toBe('');
      button('Try again').click();
      await tick();
      expect(selected(rows)).toEqual(['f2f2f2f2']);
      expect(panel().querySelector('[role="status"]')).toBeNull();
    });

    it('drops a link still waiting for the commits once the person chooses a row, by mouse or by keyboard', async () => {
      vi.useFakeTimers();
      for (const [choose, chosen] of [['click', 'a2a2a2a2'], ['key', 'a1a1a1a1']] as const) {
        const { page, client, rows, row, key } = setup({ page: hexPage() });
        await page.show('p1');
        page.hide();
        // A reload that fails keeps the rows shown, and the link waits for the next one.
        client.gitGraph.mockRejectedValueOnce(new Error('The repository is busy'));
        await page.show('p1', { sha: 'f2f2' });
        expect(selected(rows), choose).toEqual([]);
        if (choose === 'click') row('a2a2a2a2').click();
        else key(row('a2a2a2a2'), 'ArrowDown');
        expect(selected(rows), choose).toEqual([chosen]);
        page.onEvent({ type: 'git.committed', projectId: 'p1', payload: {}, createdAt: '' });
        await vi.advanceTimersByTimeAsync(600);
        expect(client.gitGraph, choose).toHaveBeenCalledTimes(3);
        expect(selected(rows), choose).toEqual([chosen]);
        page.hide();
      }
    });

    it('selects the uncommitted changes of a development that has no commit yet, else says it has none', async () => {
      vi.useFakeTimers();
      const { page, client, rows, row, panel } = setup({ changes: [changes('wt-9', { workItemId: 'wi-9', branch: 'cai/wi-9', forgotten: true })] });
      await page.show('p1', { workItemId: 'wi-9' });
      expect(selected(rows)).toEqual(['wip:wt-9']);
      await page.show('p1', { workItemId: 'wi-8' });
      expect(selected(rows)).toEqual([]);
      expect(panel().querySelector('[role="status"]')!.textContent).toBe('This development has no commits yet.');
      // A refresh keeps the notice; choosing a row replaces it, and so does the next visit.
      page.onEvent({ type: 'git.committed', projectId: 'p1', payload: {}, createdAt: '' });
      await vi.advanceTimersByTimeAsync(600);
      expect(client.gitGraph).toHaveBeenCalledTimes(2);
      expect(panel().textContent).toBe('This development has no commits yet.');
      row('A2').click();
      await vi.advanceTimersByTimeAsync(0);
      expect(panel().textContent).not.toContain('no commits yet');
      await page.show('p1', { workItemId: 'wi-8' });
      page.hide();
      await page.show('p1');
      expect(panel().textContent).toBe('');
    });

    it('looks for a linked commit in up to three more pages, opening its development', async () => {
      const { page, client, row, rows } = paged((index) => (index === 0
        ? mergedPage({ tips: [], commits: [commit('d0000', ['b2b2b2b2'])], hasMore: true, developments: {}, attribution: {} })
        : mergedPage({ tips: [], commits: [work('b2b2b2b2', ['b1b1b1b1'], 'wi-2'), work('b1b1b1b1', [], 'wi-2')], hasMore: true, developments: { 'wi-2': development('wi-2') }, attribution: {} })));
      await page.show('p1', { sha: 'b1b1b1b1' });
      expect(client.gitGraph).toHaveBeenCalledTimes(3);
      expect(client.gitGraph).toHaveBeenLastCalledWith('p1', { skip: 7, tips: ['e0e0e0e0'] });
      expect(selected(rows)).toEqual(['b1b1b1b1']);
      expect(row('dev:wi-2').classList.contains('git-row--header')).toBe(true);
    });

    it('says a linked commit is not in the recent history after three more pages', async () => {
      const { page, client, rows, panel } = paged();
      await page.show('p1', { sha: 'f'.repeat(40) });
      expect(client.gitGraph).toHaveBeenCalledTimes(4);
      expect(rows()).toHaveLength(3 + 30);
      expect(selected(rows)).toEqual([]);
      expect(panel().textContent).toBe('This commit is not in the recent history.');
    });

    it('looks further back for a linked development too, and says when the recent history has none of its commits', async () => {
      const found = paged((index) => (index === 1
        ? mergedPage({ tips: [], commits: [work('b1b1b1b1', [], 'wi-2')], hasMore: true, developments: { 'wi-2': development('wi-2') }, attribution: {} })
        : olderPage(0, 1)));
      await found.page.show('p1', { workItemId: 'wi-2' });
      expect(selected(found.rows)).toEqual(['dev:wi-2']);

      const missing = paged();
      await missing.page.show('p1', { workItemId: 'wi-9' });
      expect(missing.client.gitGraph).toHaveBeenCalledTimes(4);
      expect(missing.panel().textContent).toBe('This development has no commits in the recent history.');
    });

    it('stops looking when another link is followed or the person chooses a row meanwhile', async () => {
      const next = deferred<GitGraphPage>();
      const { page, client, rows, row, panel } = paged(() => next.promise);
      const looking = page.show('p1', { sha: 'd0005' });
      await tick();
      expect(panel().textContent).toBe('Looking further back in the history…');
      await page.show('p1', { workItemId: 'wi-1' });
      expect(selected(rows)).toEqual(['dev:wi-1']);
      next.resolve(olderPage(0, 10));
      await looking;
      expect(selected(rows)).toEqual(['dev:wi-1']);
      expect(client.gitGraph).toHaveBeenCalledTimes(2);

      const again = deferred<GitGraphPage>();
      client.gitGraph.mockImplementation(async (_projectId: string, query: { tips?: string[] } = {}) => (query.tips ? again.promise : hexPage()));
      const searching = page.show('p1', { sha: 'b'.repeat(40) });
      await tick();
      row('a2a2a2a2').click();
      again.resolve(olderPage(10, 20));
      await searching;
      expect(selected(rows)).toEqual(['a2a2a2a2']);
      expect(client.gitGraph).toHaveBeenCalledTimes(3);
    });

    it('drops a link that is still looking when another project shows', async () => {
      const next = deferred<GitGraphPage>();
      const { page, client, rows, panel, first } = paged();
      client.gitGraph.mockImplementation(async (projectId: string, query: { tips?: string[] } = {}) => (projectId === 'p2' ? mergedPage() : query.tips ? next.promise : first));
      const looking = page.show('p1', { sha: 'd0005' });
      await tick();
      expect(panel().textContent).toBe('Looking further back in the history…');
      await page.show('p2');
      next.resolve(olderPage(0, 10));
      await looking;
      expect(rows().map((r) => r.dataset.rowId)).toEqual(['dev:wi-1', 'A2', 'A1']);
      expect(selected(rows)).toEqual([]);
      expect(panel().textContent).toBe('');
      expect(client.gitGraph.mock.calls.map(([projectId, query]) => [projectId, Boolean(query?.tips)])).toEqual([['p1', false], ['p1', true], ['p2', false]]);
    });
  });

  it('says in the Tokens title how many of the runs reported, reported first', async () => {
    const { page, row } = setup({ page: mergedPage({ developments: { 'wi-1': development('wi-1', { tokens: tokens(3000, 600, 3, 2) }) } }) });
    await page.show('p1');
    const cell = row('dev:wi-1').querySelector<HTMLElement>('.git-cell--tokens')!;
    expect(cell.textContent).toBe('3.6k');
    expect(cell.title).toBe('3.0k in, 600 out · reported by 2 of 3 runs');
  });
});

describe('Git page development rows', () => {
  const toggleOf = (row: HTMLElement) => row.querySelector<HTMLButtonElement>('.git-cell--graph button.git-toggle')!;

  it('draws a development that came back into the default branch as a loop with its heads; its merge point is a button that opens and closes it', async () => {
    const { page, rows, row } = setup();
    await page.show('p1');
    const dev = row('dev:wi-1');
    expect(dev.querySelector('.git-graph')!.getAttribute('height')).toBe('44');
    expect([...dev.querySelectorAll('.git-graph path')].map((p) => p.getAttribute('d'))).toContain(loopPath(1));
    expect(dev.querySelector('.git-graph circle')).toBeNull();
    expect([...dev.querySelectorAll('.git-line-heads .avatar')].map((a) => a.getAttribute('aria-label'))).toEqual(['Leo', 'Maya']);
    expect(row('A2').querySelector('.git-graph')!.getAttribute('height')).toBe('34');
    const point = toggleOf(dev);
    expect([point.getAttribute('aria-expanded'), point.getAttribute('aria-label'), point.textContent]).toEqual(['false', 'Open Item wi-1', '▸']);
    point.click();
    expect(rows()).toHaveLength(7);
    const header = toggleOf(row('dev:wi-1'));
    expect([header.getAttribute('aria-expanded'), header.getAttribute('aria-label'), header.textContent]).toEqual(['true', 'Close Item wi-1', '▾']);
    // It stays on the merge point, now the header's, and the row is selected.
    expect(document.activeElement).toBe(header);
    expect(row('dev:wi-1').getAttribute('aria-selected')).toBe('true');
    header.click();
    expect(rows()).toHaveLength(3);
    expect(document.activeElement).toBe(toggleOf(row('dev:wi-1')));
  });

  it('keeps a development that is not integrated on its own lane, its heads in place of its dot and its toggle above them', async () => {
    const open = mergedPage({
      defaultTip: 'A1',
      tips: ['T2', 'A1'],
      commits: [work('T2', ['T1'], 'wi-2'), work('T1', ['A1'], 'wi-2'), commit('A1', [])],
      developments: { 'wi-2': development('wi-2', { integrated: false, agents: [leo] }) },
      attribution: {},
    });
    const { page, rows, row } = setup({ page: open });
    await page.show('p1');
    const dev = row('dev:wi-2');
    expect([...dev.querySelectorAll('.git-graph path')].map((p) => p.getAttribute('d'))).not.toContain(loopPath(1));
    expect(dev.querySelector('.git-graph circle')).toBeNull();
    expect(dev.querySelector('.git-line-heads')!.getAttribute('style')).toBe('left: 24px; top: 28px');
    expect(toggleOf(dev).getAttribute('style')).toBe('left: 24px; top: 12px');
    toggleOf(dev).click();
    expect(rows().map((r) => r.dataset.rowId)).toEqual(['dev:wi-2', 'T2', 'T1', 'A1']);
  });

  it('reaches a row\'s controls from the row: only the row Tab reaches has them in the tab order, and Enter on one acts once', async () => {
    const two = mergedPage({
      commits: [...mergedPage().commits.slice(0, 4), work('B1', ['A1'], 'wi-2'), ...mergedPage().commits.slice(4)],
      developments: { 'wi-1': development('wi-1'), 'wi-2': development('wi-2', { integrated: false }) },
    });
    const { page, rows, row, key } = setup({ page: two });
    await page.show('p1');
    const order = (id: string) => [row(id).tabIndex, toggleOf(row(id)).tabIndex];
    // Nothing selected: the first row is the one Tab reaches.
    expect(order(rows()[0]!.dataset.rowId!)).toEqual([0, 0]);
    page.select('dev:wi-2');
    expect(order('dev:wi-2')).toEqual([0, 0]);
    expect(order('dev:wi-1')).toEqual([-1, -1]);
    // The browser turns Enter on a button into a click: the list leaves the key alone.
    const before = rows().length;
    key(toggleOf(row('dev:wi-2')), 'Enter');
    key(toggleOf(row('dev:wi-2')), ' ');
    expect(rows()).toHaveLength(before);
  });

  it('keeps the toggle of a development held open disabled, saying why', async () => {
    const { page: git, row } = setup({ page: interleavedPage() });
    await git.show('p1');
    const toggle = toggleOf(row('dev:wi-1'));
    expect([toggle.getAttribute('aria-disabled'), toggle.getAttribute('aria-expanded'), toggle.title]).toEqual(['true', 'true', 'Other work is interleaved here, so this development stays open']);
  });

  it('shows a collapsed development\'s title in bold, its state, its counts and one Knowledge Base document; a document opens without toggling the row', async () => {
    const documents = [{ documentId: 'd1', title: 'Layers' }, { documentId: 'd2', title: 'Storage and caching of the build status' }, { documentId: 'd3', title: 'Caching' }];
    const base = mergedPage();
    const graph = mergedPage({
      commits: base.commits.map((c) => (c.sha === 'M' ? { ...c, refs: ['main'] } : c)),
      developments: { 'wi-1': development('wi-1', { parentTitle: 'Accounts', documents }) },
    });
    const wip = [changes('wt-1', { workItemId: 'wi-1', branch: 'cai/wi-1', head: 'F3', files: [{ status: ' M', path: 'a.ts' }, { status: '??', path: 'b.ts' }] })];
    const { page, opened, rows, row, button } = setup({ page: graph, changes: wip });
    await page.show('p1');
    const dev = row('dev:wi-1');
    const description = dev.querySelector('.git-cell--description')!;
    expect(description.querySelector('strong.git-row__title')!.textContent).toBe('Accounts › Item wi-1');
    const state = description.querySelector<HTMLElement>('.git-state')!;
    expect(state.textContent).toBe('Done');
    expect(state.getAttribute('style')).toContain('--status-dot');
    expect(description.querySelector('.git-row__meta')!.textContent).toBe('4 commits · 2 uncommitted files');
    // No branch pills and no "integrated" in view: the loop shows it, a screen reader hears it.
    expect(description.querySelector('.git-pill')).toBeNull();
    expect(description.querySelector('.visually-hidden')!.textContent).toBe('integrated');
    const docs = [...description.querySelectorAll<HTMLButtonElement>('button.git-doc')];
    expect(docs.map((d) => d.textContent)).toEqual(['Layers']);
    expect(docs[0]!.querySelector('.bx-book')).not.toBeNull();
    expect(docs[0]!.title).toBe('Open Layers');
    const more = description.querySelector<HTMLElement>('.git-doc-more')!;
    expect([more.textContent, more.title]).toEqual(['+2', 'Storage and caching of the build status, Caching']);
    const before = rows().length;
    docs[0]!.click();
    expect(opened.document).toHaveBeenCalledWith('d1');
    expect(rows()).toHaveLength(before);
    expect(dev.getAttribute('aria-selected')).toBe('false');

    // Open, the header has room for "integrated" and two documents; the branches show on the commits.
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    const header = row('dev:wi-1').querySelector('.git-cell--description')!;
    expect(header.querySelector('.git-row__meta')!.textContent).toBe('4 commits · integrated · 2 uncommitted files');
    expect([...header.querySelectorAll('button.git-doc')].map((d) => d.textContent)).toEqual(['Layers', 'Storage and caching of the build status']);
    expect(header.querySelector('.git-doc-more')!.textContent).toBe('+1');
    expect(header.querySelector('.git-pill')).toBeNull();
    expect([...row('M').querySelectorAll('.git-pill')].map((p) => p.textContent)).toEqual(['Accounts › Item wi-1', 'main']);
  });

  it('counts every document a development wrote in "+n", also those the server does not name', async () => {
    const documents = [{ documentId: 'd1', title: 'Layers' }, { documentId: 'd2', title: 'Storage' }, { documentId: 'd3', title: 'Caching' }];
    const { page, row, button } = setup({ page: mergedPage({ developments: { 'wi-1': development('wi-1', { documents, documentCount: 6 }) } }) });
    await page.show('p1');
    const more = () => row('dev:wi-1').querySelector<HTMLElement>('.git-doc-more')!;
    expect([more().textContent, more().title]).toEqual(['+5', 'Storage, Caching and 3 more']);
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect([more().textContent, more().title]).toEqual(['+4', 'Caching and 3 more']);
  });

  it('keeps the graph column as wide whether a development is open or not, wide enough for the loop and its heads', async () => {
    const agents = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: id.toUpperCase(), avatarUrl: null, provider: 'codex' }));
    const graph = mergedPage({ developments: { 'wi-1': development('wi-1', { agents }) } });
    const { page, row } = setup({ page: graph });
    await page.show('p1');
    const width = (git: GitPage) => git.el.querySelector<HTMLElement>('.git-body')!.style.getPropertyValue('--git-graph-width');
    const collapsed = width(page);
    // The loop sits in column 1, its heads beside it: three and "+2", and a margin before the description.
    expect(parseInt(collapsed, 10)).toBeGreaterThanOrEqual(headsRight(headsX(1, true), agents.length));
    toggleOf(row('dev:wi-1')).click();
    expect(width(page)).toBe(collapsed);
    toggleOf(row('dev:wi-1')).click();
    expect(width(page)).toBe(collapsed);
    // Opening the page with the development open gives the same width.
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const open = setup({ page: graph });
    await open.page.show('p1');
    expect(open.row('dev:wi-1').classList.contains('git-row--header')).toBe(true);
    expect(width(open.page)).toBe(collapsed);
  });
});

describe('Git page search', () => {
  const tools = (page: GitPage) => ({
    input: page.el.querySelector<HTMLInputElement>('input.git-search__input')!,
    count: () => page.el.querySelector<HTMLElement>('.git-search__count')!.textContent,
    next: page.el.querySelector<HTMLButtonElement>('button.git-search__next')!,
    previous: page.el.querySelector<HTMLButtonElement>('button.git-search__prev')!,
    clear: page.el.querySelector<HTMLButtonElement>('button.git-search__clear')!,
    note: () => page.el.querySelector<HTMLElement>('.git-search__note'),
  });
  const search = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const press = (input: HTMLInputElement, key: string, shiftKey = false) => input.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }));

  it('dims the rows that do not match, counts the matches and moves through them, wrapping, with Enter, Shift+Enter and the arrows', async () => {
    const { page, rows, row } = setup();
    await page.show('p1');
    const { input, count, next, previous } = tools(page);
    expect([input.placeholder, input.getAttribute('aria-label')]).toEqual(['Search commits', 'Search commits']);
    search(input, 'commit a');
    expect(count()).toBe('2 matches');
    expect(rows().map((r) => [r.dataset.rowId, r.hasAttribute('data-match'), r.classList.contains('git-row--dim')])).toEqual([
      ['dev:wi-1', false, true], ['A2', true, false], ['A1', true, false],
    ]);
    // Dimmed rows stay in the graph and to assistive technology.
    expect(rows().some((r) => r.hasAttribute('aria-hidden'))).toBe(false);
    const selected = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.rowId);
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    try {
      input.focus();
      press(input, 'Enter');
      expect(selected()).toEqual(['A2']);
      expect(scrolled.mock.contexts.at(-1)).toBe(row('A2'));
      expect(document.activeElement).toBe(input);
      press(input, 'Enter');
      expect(selected()).toEqual(['A1']);
      press(input, 'Enter');
      expect(selected()).toEqual(['A2']);
      press(input, 'Enter', true);
      expect(selected()).toEqual(['A1']);
      next.click();
      expect(selected()).toEqual(['A2']);
      previous.click();
      expect(selected()).toEqual(['A1']);
    } finally {
      scrolled.mockRestore();
    }
    search(input, 'nothing like it');
    expect(count()).toBe('No matches');
    expect(rows().every((r) => r.classList.contains('git-row--dim'))).toBe(true);
  });

  it('matches without case or accents the subject, a commit id from four characters, the author and co-authors, and a development by its title or its commits', async () => {
    const hex = mergedPage({
      commits: [...mergedPage().commits.slice(0, 4), commit('a2a2a2a2', ['A1'], { subject: 'Fix the footer', author: 'Zoë' }), commit('A1', [], { subject: 'Start' })],
    });
    const { page, row, button } = setup({ page: hex });
    await page.show('p1');
    const { input, count } = tools(page);
    const matching = () => [...page.el.querySelectorAll<HTMLElement>('.git-row[data-match]')].map((r) => r.dataset.rowId);
    search(input, 'FOOTER');
    expect(matching()).toEqual(['a2a2a2a2']);
    search(input, 'zoe');
    expect(matching()).toEqual(['a2a2a2a2']);
    search(input, 'a2a2');
    expect(matching()).toEqual(['a2a2a2a2']);
    search(input, 'a2a');
    expect(count()).toBe('No matches');
    search(input, 'gabor');
    expect(matching()).toEqual(['dev:wi-1', 'A1']);
    search(input, 'item WI-1');
    expect(matching()).toEqual(['dev:wi-1']);
    // A folded development matches by any of its commits; open, the commit matches and the header by its title only.
    search(input, 'implement: f2');
    expect(matching()).toEqual(['dev:wi-1']);
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(matching()).toEqual(['F2']);
    expect(count()).toBe('1 match');
    expect(row('dev:wi-1').classList.contains('git-row--dim')).toBe(true);
  });

  it('finds a co-author', async () => {
    const { page } = setup();
    await page.show('p1');
    const { input } = tools(page);
    search(input, 'opus');
    expect([...page.el.querySelectorAll<HTMLElement>('.git-row[data-match]')].map((r) => r.dataset.rowId)).toEqual(['A2']);
  });

  it('clears with Escape or its button, and keeps the search through a refresh', async () => {
    vi.useFakeTimers();
    const { page, rows } = setup();
    await page.show('p1');
    const { input, count, clear, next, previous } = tools(page);
    // The clear button and the arrows show while searching.
    expect([clear.hidden, next.hidden, previous.hidden]).toEqual([true, true, true]);
    search(input, 'commit a');
    expect([clear.hidden, next.hidden, previous.hidden]).toEqual([false, false, false]);
    press(input, 'Escape');
    expect([input.value, count(), clear.hidden, next.hidden]).toEqual(['', '', true, true]);
    expect(rows().some((r) => r.classList.contains('git-row--dim') || r.hasAttribute('data-match'))).toBe(false);
    search(input, 'commit a');
    clear.click();
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    search(input, 'commit a');
    page.onEvent({ type: 'git.committed', projectId: 'p1', payload: {}, createdAt: '' });
    await vi.advanceTimersByTimeAsync(600);
    expect(count()).toBe('2 matches');
    expect(rows().filter((r) => r.hasAttribute('data-match')).map((r) => r.dataset.rowId)).toEqual(['A2', 'A1']);
    page.hide();
  });

  it('says it searches the loaded commits while more history can be loaded', async () => {
    const { page } = setup({ page: mergedPage({ hasMore: true }) });
    await page.show('p1');
    const { input, note } = tools(page);
    expect(note()?.hidden ?? true).toBe(true);
    search(input, 'commit');
    expect(note()!.hidden).toBe(false);
    expect(note()!.textContent).toBe('Searching the loaded commits — load more to search further');
    const all = setup();
    await all.page.show('p1');
    search(tools(all.page).input, 'commit');
    expect(tools(all.page).note()?.hidden ?? true).toBe(true);
  });

  it('marks the matches with a tint and a bar and mutes the other rows\' text, every text at 4.5:1 or more (git.css, tokens.css)', () => {
    const read = (file: string) => readFileSync(join(__dirname, '../src', file), 'utf8');
    const git = read('git.css');
    const tokens = read('tokens.css');
    const value = (css: string, name: string) => {
      const found = new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(css);
      if (!found) throw new Error(`${name} is not a hex colour`);
      return found[1]!;
    };
    const rule = (selector: string) => {
      const at = git.indexOf(`${selector} {`);
      if (at === -1) throw new Error(`no rule for ${selector}`);
      return git.slice(at, git.indexOf('}', at));
    };
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((at) => {
        const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
      return (light + 0.05) / (dark + 0.05);
    };
    // Rows that do not match keep their full opacity and take the muted text colour.
    const dim = rule('.git-row--dim > .git-cell:not(.git-cell--graph)');
    expect(dim).not.toMatch(/opacity/);
    expect(dim).toMatch(/color: var\(--cai-text-muted\)/);
    // Matches: a tint and a bar on the left.
    const match = rule('.git-row[data-match]');
    expect(match).toMatch(/background: var\(--git-match-bg\)/);
    expect(match).toMatch(/box-shadow: inset 3px 0 0 var\(--git-match-bar\)/);
    const surfaces = { surface: value(tokens, '--cai-surface'), hover: value(tokens, '--cai-surface-subtle'), selected: value(tokens, '--cai-accent-soft'), match: value(git, '--git-match-bg') };
    for (const text of ['--cai-text-strong', '--cai-text', '--cai-text-muted']) {
      for (const [name, background] of Object.entries(surfaces)) {
        expect(contrast(value(tokens, text), background), `${text} on ${name}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    // The bar is a graphic: 3:1 against the row and the tint.
    expect(contrast(value(git, '--git-match-bar'), surfaces.surface)).toBeGreaterThanOrEqual(3);
    expect(contrast(value(git, '--git-match-bar'), surfaces.match)).toBeGreaterThanOrEqual(3);
  });
});

describe('Git page branch filter', () => {
  const heads = [
    { name: 'cai/wi-1', sha: 'F3', workItemId: 'wi-1', title: 'Item wi-1', parentTitle: null },
    { name: 'feature', sha: 'A2', workItemId: null, title: null, parentTitle: null },
    { name: 'main', sha: 'M', workItemId: null, title: null, parentTitle: null },
  ];
  /** The whole history, or what the chosen branch reaches: `feature` is A2 and A1. */
  const filtered = (branch?: string): GitGraphPage => {
    const base = mergedPage({ heads, branch: branch ?? null });
    if (branch !== 'feature') return base;
    return { ...base, tips: ['A2'], commits: base.commits.slice(4), developments: {}, branch };
  };
  const filterSetup = (options: { changes?: GitWorkingChanges[] } = {}) => {
    const harness = setup({ page: filtered(), ...options });
    harness.client.gitGraph.mockImplementation(async (_projectId: string, query: { branch?: string; tips?: string[] } = {}) => {
      if (query.branch !== undefined && !heads.some((head) => head.name === query.branch)) throw new ApiError(404, 'not_found', 'This project has no local branch of that name', { branch: query.branch });
      return filtered(query.branch);
    });
    const filter = () => harness.page.el.querySelector<HTMLButtonElement>('button.git-branches__button')!;
    const menu = () => harness.page.el.querySelector<HTMLElement>('.git-branches__menu')!;
    const options_ = () => [...menu().querySelectorAll<HTMLElement>('[role="option"]')];
    const label = (option: HTMLElement) => option.textContent?.replace(/\s+/g, ' ').trim();
    return { ...harness, filter, menu, options: options_, label };
  };

  it('lists all branches, then the default branch, then the others, a task branch by its development', async () => {
    const { page, filter, menu, options, label } = filterSetup();
    await page.show('p1');
    expect(filter().textContent).toContain('All branches');
    expect([filter().getAttribute('aria-haspopup'), filter().getAttribute('aria-expanded'), filter().getAttribute('aria-controls')]).toEqual(['listbox', 'false', menu().id]);
    expect(menu().hidden).toBe(true);
    filter().click();
    expect([menu().hidden, filter().getAttribute('aria-expanded'), menu().getAttribute('role')]).toEqual([false, 'true', 'listbox']);
    expect(options().map(label)).toEqual(['All branches', 'main', 'Item wi-1 cai/wi-1', 'feature']);
    expect(options().map((o) => o.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false']);
    expect(options()[2]!.querySelector<HTMLElement>('.git-branches__swatch')!.getAttribute('style')).toContain(developmentColor('wi-1'));
    expect(document.activeElement).toBe(options()[0]);
  });

  it('reads the chosen branch, remembers it for the project, and keeps it through Load more and live refreshes', async () => {
    vi.useFakeTimers();
    const { page, client, filter, menu, options } = filterSetup();
    await page.show('p1');
    filter().click();
    options()[3]!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.gitGraph).toHaveBeenLastCalledWith('p1', { branch: 'feature' });
    expect([menu().hidden, filter().textContent?.includes('feature'), document.activeElement]).toEqual([true, true, filter()]);
    expect(localStorage.getItem('orqestria.git.branch.p1')).toBe('feature');
    expect([...page.el.querySelectorAll<HTMLElement>('.git-row')].map((r) => r.dataset.rowId)).toEqual(['A2', 'A1']);
    page.onEvent({ type: 'git.committed', projectId: 'p1', payload: {}, createdAt: '' });
    await vi.advanceTimersByTimeAsync(600);
    expect(client.gitGraph).toHaveBeenLastCalledWith('p1', { branch: 'feature' });
    page.hide();

    // Another visit, in a new page, starts from it.
    const again = filterSetup();
    await again.page.show('p1');
    expect(again.client.gitGraph).toHaveBeenLastCalledWith('p1', { branch: 'feature' });
    expect(again.filter().textContent).toContain('feature');
    // Back to everything.
    again.filter().click();
    again.options()[0]!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(again.client.gitGraph).toHaveBeenLastCalledWith('p1', {});
    expect(localStorage.getItem('orqestria.git.branch.p1')).toBeNull();
    again.page.hide();
  });

  it('continues the chosen branch with Load more from the tips it returned', async () => {
    const { page, client, filter, options, button } = filterSetup();
    client.gitGraph.mockImplementation(async (_projectId: string, query: { branch?: string; tips?: string[] } = {}) => {
      if (query.tips) return mergedPage({ tips: [], commits: [commit('Z1', [])], hasMore: false, developments: {}, attribution: {} });
      return { ...filtered(query.branch), hasMore: true, commits: filtered(query.branch).commits.map((c) => (c.sha === 'A1' ? { ...c, parents: ['Z1'] } : c)) };
    });
    await page.show('p1');
    filter().click();
    options()[3]!.click();
    await tick();
    button('Load more').click();
    await tick();
    expect(client.gitGraph).toHaveBeenLastCalledWith('p1', { skip: 2, tips: ['A2'] });
    expect([...page.el.querySelectorAll<HTMLElement>('.git-row')].map((r) => r.dataset.rowId)).toEqual(['A2', 'A1', 'Z1']);
  });

  it('shows only the uncommitted changes of the chosen branch', async () => {
    const wip = [changes('checkout', { branch: 'main' }), changes('wt-1', { workItemId: 'wi-1', branch: 'cai/wi-1', head: 'F3' })];
    const { page, filter, options } = filterSetup({ changes: wip });
    await page.show('p1');
    const shown = () => [...page.el.querySelectorAll<HTMLElement>('.git-row--wip')].map((r) => r.dataset.rowId);
    expect(shown()).toEqual(['wip:checkout', 'wip:wt-1']);
    filter().click();
    options()[1]!.click();
    await tick();
    expect(shown()).toEqual(['wip:checkout']);
    filter().click();
    options()[2]!.click();
    await tick();
    expect(shown()).toEqual(['wip:wt-1']);
  });

  it('follows a link the chosen branch does not reach on all branches, keeping that choice, and only then says it is not there', async () => {
    // Commit ids a link can name: e0… merged wi-1's f3… after a2…; `feature` is a2… and a1….
    const all = mergedPage({
      heads,
      defaultTip: 'e0e0e0e0',
      tips: ['e0e0e0e0'],
      commits: [integrate('e0e0e0e0', ['a2a2a2a2', 'f3f3f3f3'], 'wi-1'), work('f3f3f3f3', ['a1a1a1a1'], 'wi-1'), commit('a2a2a2a2', ['a1a1a1a1']), commit('a1a1a1a1', [])],
      attribution: {},
    });
    const feature: GitGraphPage = { ...all, tips: ['a2a2a2a2'], commits: all.commits.slice(2), developments: {}, branch: 'feature' };
    localStorage.setItem('orqestria.git.branch.p1', 'feature');
    const { page, client, filter, rows, panel } = filterSetup({ changes: [changes('wt-9', { workItemId: 'wi-9', branch: 'cai/wi-9', head: 'a1a1a1a1' })] });
    client.gitGraph.mockImplementation(async (_projectId: string, query: { branch?: string; tips?: string[] } = {}) => (query.branch === 'feature' ? feature : all));
    const queries = () => client.gitGraph.mock.calls.map(([, query]) => query);
    const selected = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.rowId);

    // What the branch reaches is found on it: the filter stays.
    await page.show('p1', { sha: 'a2a2' });
    expect(queries()).toEqual([{ branch: 'feature' }]);
    expect(selected()).toEqual(['a2a2a2a2']);

    // A commit it does not reach: every branch is read, and stays chosen, as if the person had chosen it.
    await page.show('p1', { sha: 'f3f3' });
    expect(queries()).toEqual([{ branch: 'feature' }, {}]);
    expect(selected()).toEqual(['f3f3f3f3']);
    expect(filter().textContent).toContain('All branches');
    expect(localStorage.getItem('orqestria.git.branch.p1')).toBeNull();

    // The same for a development and for the uncommitted changes of one with no commit; not found on any branch, it says so.
    for (const [focus, expected] of [[{ workItemId: 'wi-1' }, ['dev:wi-1']], [{ workItemId: 'wi-9' }, ['wip:wt-9']], [{ workItemId: 'wi-8' }, []]] as const) {
      localStorage.setItem('orqestria.git.branch.p1', 'feature');
      const before = queries().length;
      await page.show('p2');
      await page.show('p1', focus);
      expect(queries().slice(before + 1), focus.workItemId).toEqual([{ branch: 'feature' }, {}]);
      expect(selected(), focus.workItemId).toEqual(expected);
      expect(filter().textContent, focus.workItemId).toContain('All branches');
    }
    expect(panel().querySelector('[role="status"]')!.textContent).toBe('This development has no commits yet.');
  });

  it('falls back to all branches when the remembered branch is gone', async () => {
    localStorage.setItem('orqestria.git.branch.p1', 'gone');
    const { page, client, filter } = filterSetup();
    await page.show('p1');
    expect(client.gitGraph.mock.calls.map(([, query]) => query)).toEqual([{ branch: 'gone' }, {}]);
    expect(filter().textContent).toContain('All branches');
    expect(localStorage.getItem('orqestria.git.branch.p1')).toBeNull();
    expect([...page.el.querySelectorAll('.git-row')]).toHaveLength(3);
  });

  it('works by keyboard: Down opens it on the chosen branch, the arrows move, Enter chooses, Escape and a click elsewhere close it', async () => {
    const { page, client, filter, menu, options } = filterSetup();
    await page.show('p1');
    const keyOn = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    filter().focus();
    keyOn(filter(), 'ArrowDown');
    expect(menu().hidden).toBe(false);
    expect(document.activeElement).toBe(options()[0]);
    keyOn(options()[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(options()[1]);
    keyOn(options()[1]!, 'End');
    expect(document.activeElement).toBe(options()[3]);
    keyOn(options()[3]!, 'Home');
    expect(document.activeElement).toBe(options()[0]);
    keyOn(options()[0]!, 'ArrowUp');
    expect(document.activeElement).toBe(options()[0]);
    keyOn(options()[0]!, 'Escape');
    expect([menu().hidden, document.activeElement]).toEqual([true, filter()]);
    filter().click();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(menu().hidden).toBe(true);
    filter().click();
    keyOn(options()[0]!, 'ArrowDown');
    keyOn(options()[1]!, 'Enter');
    await tick();
    expect(client.gitGraph).toHaveBeenLastCalledWith('p1', { branch: 'main' });
    expect(menu().hidden).toBe(true);
  });
});

describe('Git page bottom panel', () => {
  const text = (el: Element) => el.textContent?.replace(/\s+/g, ' ').trim() ?? '';

  it('shows a commit\'s development card with the commit\'s agents marked, and its files; a file shows its diff', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const { page, client, panel } = setup();
    await page.show('p1');
    page.select('F3');
    await tick();
    expect(client.gitCommit).toHaveBeenCalledWith('p1', 'F3');
    expect(text(panel().querySelector('.git-card__title')!)).toBe('Item wi-1');
    const lead = panel().querySelector<HTMLElement>('.git-card__people .git-card__agent.is-focus')!;
    expect(text(lead)).toContain('Leo');
    expect(text(panel().querySelector('.git-card__commit')!)).toContain('This commit');
    const file = panel().querySelector<HTMLButtonElement>('.git-file')!;
    expect(text(file)).toContain('src/F3.ts');
    file.click();
    await tick();
    expect(client.gitCommitDiff).toHaveBeenCalledWith('p1', 'F3', 'src/F3.ts');
    expect(panel().querySelector('pre.diff .diff__del')?.textContent).toBe('-old\n');
  });

  it('shows a person\'s commit as made outside Orqestria, and a merge as integrated by Orqestria', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const { page, panel } = setup();
    await page.show('p1');
    page.select('A2');
    await tick();
    expect(text(panel().querySelector('.git-card--manual')!)).toContain('Made outside Orqestria');
    expect(panel().querySelector('.git-card:not(.git-card--manual)')).toBeNull();
    page.select('M');
    await tick();
    expect(text(panel().querySelector('.git-card__commit')!)).toContain('Integrated by Orqestria');
    expect(text(panel().querySelector('.git-card__title')!)).toBe('Item wi-1');
  });

  it('says a dependency merge was merged, not integrated, by Orqestria', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const base = mergedPage();
    const [merge, ...rest] = base.commits;
    const { page, panel } = setup({ page: { ...base, commits: [{ ...merge!, subject: 'Bring in dependency cai/wi-0-login' }, ...rest] } });
    await page.show('p1');
    page.select('M');
    await tick();
    expect(text(panel().querySelector('.git-card__commit')!)).toContain('Merged by Orqestria');
    expect(text(panel())).not.toContain('Integrated');
  });

  it('shows a person\'s commit in a task worktree once as theirs, next to the card of its development', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const base = mergedPage();
    const person = commit('P1', ['F3'], { workItemId: 'wi-1', actor: 'Gábor', subject: 'Fix the label by hand' });
    const { page, panel } = setup({ page: {
      ...base,
      commits: [integrate('M', ['A2', 'P1'], 'wi-1'), person, ...base.commits.slice(1)],
      attribution: { ...base.attribution, P1: plain('P1', 'manual') },
    } });
    await page.show('p1');
    page.select('P1');
    await tick();
    const said = (phrase: string) => text(panel()).split(phrase).length - 1;
    expect(text(panel().querySelector('.git-card--manual .git-card__title')!)).toBe('Fix the label by hand');
    expect(said('Made by a person, not by an agent')).toBe(1);
    expect([...panel().querySelectorAll('dt')].filter((dt) => text(dt) === 'Tokens')).toHaveLength(1);
    expect(text(panel().querySelector('.git-card:not(.git-card--manual) .git-card__title')!)).toBe('Item wi-1');
    expect(panel().querySelector('.git-card__commit')).toBeNull();
  });

  it('shows a commit of another Orqestria as such, also when the page has no development for it', async () => {
    const base = mergedPage();
    const other = { ...commit('X1', ['A2'], { workItemId: 'gone', actor: 'Leo', subject: 'Implementation: Dark mode (attempt 1)' }), authorEmail: 'orqestria@localhost' };
    const { page, panel, row } = setup({ page: { ...base, commits: [other, ...base.commits], attribution: { ...base.attribution, X1: plain('X1', 'foreign') } } });
    await page.show('p1');
    page.select('X1');
    await tick();
    expect(text(panel())).toContain('Made in another Orqestria');
    expect(text(panel().querySelector('.git-card__title')!)).toBe('Implementation: Dark mode (attempt 1)');
    expect(text(panel())).not.toContain('by a person');
    row('X1').focus();
    await tick();
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(text(tooltip)).toContain('Made in another Orqestria');
    expect(text(tooltip)).not.toContain('by a person');
  });

  it('keeps the answer for the row selected last when an earlier one lands later', async () => {
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const { page, client, panel } = setup();
    const slow = deferred<GitCommitDetail>();
    const fast = client.gitCommit.getMockImplementation()!;
    client.gitCommit.mockImplementationOnce(() => slow.promise);
    await page.show('p1');
    page.select('F3');
    page.select('F2');
    await tick();
    expect(text(panel().querySelector('.git-file')!)).toContain('src/F2.ts');
    slow.resolve(await fast('p1', 'F3'));
    await tick();
    expect(text(panel().querySelector('.git-file')!)).toContain('src/F2.ts');
    expect(panel().querySelectorAll('.git-file')).toHaveLength(1);
  });

  it('shows a development\'s card and its commits; choosing one selects that commit, opening the development', async () => {
    const { page, client, opened, panel, row, rows } = setup();
    await page.show('p1');
    page.select('dev:wi-1');
    await tick();
    expect(client.gitDevelopment).toHaveBeenCalledWith('p1', 'wi-1');
    const commits = [...panel().querySelectorAll<HTMLButtonElement>('.git-commit-link')];
    expect(commits.map((b) => b.querySelector('code')!.textContent)).toEqual(['M', 'F3', 'F2', 'F1']);
    [...panel().querySelectorAll('button')].find((b) => text(b) === 'Open task')!.click();
    expect(opened.workItem).toHaveBeenCalledWith('wi-1');
    commits[2]!.click();
    expect(rows()).toHaveLength(7);
    expect(row('F2').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(row('F2'));
    await tick();
    expect(client.gitCommit).toHaveBeenCalledWith('p1', 'F2');
  });

  it('shows uncommitted changes: who left them, the commit form with their files, and a file\'s diff from its folder', async () => {
    const forgotten = changes('wt-2', { workItemId: 'wi-1', branch: 'cai/wi-1', head: 'F3', forgotten: true, files: [{ status: '??', path: 'notes.md' }] });
    const { page, client, panel } = setup({ changes: [forgotten, changes('checkout')] });
    await page.show('p1');
    page.select('wip:wt-2');
    await tick();
    expect(text(panel())).toContain('Nobody is working on this task any more.');
    expect(text(panel().querySelector('.git-card__title')!)).toBe('Fresh wi-1');
    const form = panel().querySelector<HTMLFormElement>('.git-panel__side form.git-commit')!;
    expect(form.querySelector<HTMLInputElement>('.git-commit__file input[type="checkbox"]')!.checked).toBe(true);
    expect(form.querySelector('textarea')).not.toBeNull();
    form.querySelector<HTMLButtonElement>('.git-file')!.click();
    await tick();
    expect(client.gitChangesDiff).toHaveBeenCalledWith('p1', 'wt-2', 'notes.md');
    expect(panel().querySelector('pre.diff .diff__add')?.textContent).toBe('+draft\n');
    // The project folder's changes have no card: files, diff and the commit form take the whole width, under one line.
    expect(panel().classList.contains('git-panel--wide')).toBe(false);
    page.select('wip:checkout');
    await tick();
    expect(panel().classList.contains('git-panel--wide')).toBe(true);
    expect(panel().querySelector('.git-panel__card')).toBeNull();
    expect(text(panel().querySelector('.git-panel__side > .git-panel__heading')!)).toBe('Project folder · main · 1 file');
    expect(panel().querySelector('.git-panel__side form.git-commit')).not.toBeNull();
    expect(text(panel())).not.toContain('Orqestria');
    // Back on a development's changes, the card is on the left again.
    page.select('wip:wt-2');
    await tick();
    expect(panel().classList.contains('git-panel--wide')).toBe(false);
    expect(text(panel().querySelector('.git-panel__card .git-card__title')!)).toBe('Fresh wi-1');
    expect(panel().querySelector('.git-panel__heading')).toBeNull();
  });

  it('names the branch of the project folder\'s changes, detached when it is on none, and counts the files as a status read finds them', async () => {
    vi.useFakeTimers();
    const options = { changes: [changes('checkout', { branch: null, files: [{ status: ' M', path: 'a.ts' }, { status: '??', path: 'b.ts' }] })] };
    const { page, client, panel, row } = setup(options);
    client.gitChanges.mockImplementation(async () => options.changes);
    await page.show('p1');
    page.select('wip:checkout');
    await vi.advanceTimersByTimeAsync(0);
    const heading = () => text(panel().querySelector('.git-panel__heading')!);
    expect(heading()).toBe('Project folder · detached HEAD · 2 files');
    const box = panel().querySelector<HTMLTextAreaElement>('form.git-commit textarea')!;
    options.changes = [changes('checkout', { branch: 'main', files: [{ status: ' M', path: 'a.ts' }] })];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(heading()).toBe('Project folder · main · 1 file');
    // The form stayed where it was, updated in place.
    expect(panel().querySelector('form.git-commit textarea')).toBe(box);
    // The row's hover card says the same.
    row('wip:checkout').focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(text(document.querySelector('[role="tooltip"]')!)).toBe('Project folder · main · 1 file');
    page.hide();
  });

  it('keeps the panel while its row does not change, reading the chosen file\'s diff again on every status read', async () => {
    vi.useFakeTimers();
    const wip = changes('checkout');
    const state = { changes: [wip] };
    const { page, client, panel } = setup({ changes: state.changes });
    client.gitChanges.mockImplementation(async () => state.changes);
    await page.show('p1');
    page.select('wip:checkout');
    await vi.advanceTimersByTimeAsync(0);
    panel().querySelector<HTMLButtonElement>('.git-file')!.click();
    await vi.advanceTimersByTimeAsync(0);
    const shown = panel().querySelector('pre.diff');
    // The status finds nothing new; the file is read again all the same, as an agent may still be editing it.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.gitChangesDiff).toHaveBeenCalledTimes(2);
    expect(panel().querySelector('pre.diff')).toBe(shown);
    client.gitChangesDiff.mockResolvedValueOnce({ patch: '@@ -0,0 +1 @@\n+edited', truncated: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(panel().querySelector('pre.diff .diff__add')?.textContent).toBe('+edited\n');
    // Another file shows up: the row is drawn again, still on the file chosen, which is read once.
    state.changes = [{ ...wip, files: [...wip.files, { status: '??', path: 'b.ts' }] }];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(panel().querySelectorAll('.git-file')).toHaveLength(2);
    expect(panel().querySelector('.git-file[aria-current="true"]')?.textContent).toContain('a.ts');
    expect(client.gitChangesDiff).toHaveBeenCalledTimes(4);
    page.hide();
  });

  describe('commit form', () => {
    const typeMessage = (form: Element, value: string) => {
      const box = form.querySelector('textarea')!;
      box.value = value;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const fileBox = (form: Element, path: string) => [...form.querySelectorAll<HTMLInputElement>('.git-commit__file input[type="checkbox"]')]
      .find((b) => document.getElementById(b.getAttribute('aria-labelledby')!)!.textContent!.endsWith(path))!;
    const submit = (form: Element) => form.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    it('commits the checked files of the project folder, then selects the new commit with the keyboard focus', async () => {
      const options: { page: GitGraphPage; changes: GitWorkingChanges[] } = {
        page: mergedPage(),
        changes: [changes('checkout', { files: [{ status: ' M', path: 'a.ts' }, { status: '??', path: 'b.ts' }] })],
      };
      const { page, client, panel, row } = setup(options);
      client.gitCommitFiles.mockImplementationOnce(async () => {
        const base = mergedPage();
        options.page = { ...base, defaultTip: 'P1', tips: ['P1'], commits: [commit('P1', ['M'], { subject: 'Fix the footer', actor: 'Gábor' }), ...base.commits], attribution: { ...base.attribution, P1: plain('P1', 'manual') } };
        options.changes = [changes('checkout', { files: [{ status: '??', path: 'b.ts' }] })];
        return { sha: 'P1', files: 1 };
      });
      await page.show('p1');
      page.select('wip:checkout');
      await tick();
      const form = panel().querySelector<HTMLFormElement>('form.git-commit')!;
      fileBox(form, 'b.ts').click();
      typeMessage(form, 'Fix the footer');
      submit(form).focus();
      submit(form).click();
      await tick();
      await tick();
      expect(client.gitCommitFiles).toHaveBeenCalledExactlyOnceWith('p1', { scope: 'checkout', paths: ['a.ts'], seen: [{ status: ' M', path: 'a.ts' }], message: 'Fix the footer' });
      expect(client.gitGraph).toHaveBeenCalledTimes(2);
      expect(row('P1').getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(row('P1'));
      // The focus is handed on: no hover card opens.
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(row('wip:checkout').textContent).toContain('1 file');
      await tick();
      expect(text(panel().querySelector('.git-card--manual')!)).toContain('Fix the footer');
    });

    it('opens the development of a commit made in a task worktree to select it', async () => {
      const forgotten = changes('wt-1', { workItemId: 'wi-1', branch: 'cai/wi-1', head: 'F3', forgotten: true, activity: { runState: null, agent: null }, files: [{ status: '??', path: 'notes.md' }] });
      const options: { page: GitGraphPage; changes: GitWorkingChanges[] } = { page: mergedPage(), changes: [forgotten] };
      const { page, client, panel, row, rows } = setup(options);
      client.gitCommitFiles.mockImplementationOnce(async () => {
        const base = mergedPage();
        options.page = { ...base, tips: ['M', 'P1'], commits: [commit('P1', ['F3'], { workItemId: 'wi-1', actor: 'Gábor', subject: 'Keep the notes' }), ...base.commits], attribution: { ...base.attribution, P1: plain('P1', 'manual') } };
        options.changes = [];
        return { sha: 'P1', files: 1 };
      });
      await page.show('p1');
      page.select('wip:wt-1');
      await tick();
      const form = panel().querySelector<HTMLFormElement>('form.git-commit')!;
      typeMessage(form, 'Keep the notes');
      submit(form).click();
      await tick();
      await tick();
      expect(client.gitCommitFiles).toHaveBeenCalledWith('p1', { scope: 'wt-1', paths: ['notes.md'], seen: [{ status: '??', path: 'notes.md' }], message: 'Keep the notes' });
      expect(rows().some((r) => r.dataset.rowId === 'wip:wt-1')).toBe(false);
      expect(row('P1').getAttribute('aria-selected')).toBe('true');
      expect(JSON.parse(localStorage.getItem('orqestria.git.expanded.p1')!)).toEqual(['wi-1']);
    });

    it('selects nothing when the new commit is not on the page yet, and keeps the focus on the changes it came from', async () => {
      const { page, client, panel, rows, row } = setup({ changes: [changes('checkout', { files: [{ status: ' M', path: 'a.ts' }, { status: '??', path: 'b.ts' }] })] });
      client.gitCommitFiles.mockResolvedValueOnce({ sha: 'beyond', files: 1 });
      await page.show('p1');
      page.select('wip:checkout');
      await tick();
      const form = panel().querySelector<HTMLFormElement>('form.git-commit')!;
      typeMessage(form, 'Fix the footer');
      submit(form).click();
      await tick();
      await tick();
      expect(client.gitGraph).toHaveBeenCalledTimes(2);
      expect(rows().filter((r) => r.getAttribute('aria-selected') === 'true')).toEqual([]);
      expect(panel().childElementCount).toBe(0);
      expect(document.activeElement).toBe(row('wip:checkout'));
    });

    it('gives the focus to the list when neither the new commit nor the changes it came from show', async () => {
      const options: { changes: GitWorkingChanges[] } = { changes: [changes('checkout')] };
      const { page, client, panel, row } = setup(options);
      client.gitCommitFiles.mockImplementationOnce(async () => {
        options.changes = [];
        return { sha: 'beyond', files: 1 };
      });
      await page.show('p1');
      page.select('wip:checkout');
      await tick();
      const form = panel().querySelector<HTMLFormElement>('form.git-commit')!;
      typeMessage(form, 'Fix the footer');
      submit(form).click();
      await tick();
      await tick();
      expect(document.activeElement).toBe(row('dev:wi-1'));
      expect(row('dev:wi-1').tabIndex).toBe(0);
    });

    it('does not mark the panel busy while a status read updates the commit form in place', async () => {
      vi.useFakeTimers();
      const options = { changes: [changes('checkout')] };
      const { page, panel } = setup(options);
      await page.show('p1');
      page.select('wip:checkout');
      await vi.advanceTimersByTimeAsync(0);
      const busy = vi.spyOn(panel(), 'setAttribute');
      options.changes = [changes('checkout', { files: [{ status: ' M', path: 'a.ts' }, { status: '??', path: 'b.ts' }] })];
      await vi.advanceTimersByTimeAsync(10_000);
      expect(panel().querySelectorAll('.git-commit__file')).toHaveLength(2);
      expect(busy.mock.calls.filter(([name]) => name === 'aria-busy')).toEqual([]);
      page.hide();
    });

    it('keeps what the person typed and unchecked, and the focus, when a status read finds another file, which comes unchecked', async () => {
      vi.useFakeTimers();
      const options = { changes: [changes('checkout', { files: [{ status: ' M', path: 'a.ts' }, { status: '??', path: 'b.ts' }] })] };
      const { page, panel } = setup(options);
      await page.show('p1');
      page.select('wip:checkout');
      await vi.advanceTimersByTimeAsync(0);
      const form = panel().querySelector<HTMLFormElement>('form.git-commit')!;
      fileBox(form, 'a.ts').click();
      typeMessage(form, 'Add the notes');
      const message = form.querySelector('textarea')!;
      message.focus();
      options.changes = [changes('checkout', { files: [{ status: ' M', path: 'a.ts' }, { status: '??', path: 'b.ts' }, { status: '??', path: 'c.ts' }] })];
      await vi.advanceTimersByTimeAsync(10_000);
      expect(panel().querySelector('form.git-commit')).toBe(form);
      expect(document.activeElement).toBe(message);
      expect(message.value).toBe('Add the notes');
      expect(['a.ts', 'b.ts', 'c.ts'].map((path) => fileBox(form, path).checked)).toEqual([false, true, false]);
      expect(form.querySelector('.git-commit__news')?.textContent).toBe('1 new file appeared — not selected');
      page.hide();
    });

    it('reads the changes again at once after a refusal for something that changed here, and turns read-only', async () => {
      vi.useFakeTimers();
      const forgotten = changes('wt-2', { workItemId: 'wi-1', branch: 'cai/wi-1', head: 'F3', forgotten: true, activity: { runState: null, agent: null }, files: [{ status: '??', path: 'notes.md' }] });
      const options = { changes: [forgotten] };
      const { page, client, panel } = setup(options);
      await page.show('p1');
      page.select('wip:wt-2');
      await vi.advanceTimersByTimeAsync(0);
      const form = panel().querySelector<HTMLFormElement>('form.git-commit')!;
      typeMessage(form, 'Keep the notes');
      // A refusal about the request itself changes nothing here: no extra read.
      client.gitCommitFiles.mockRejectedValueOnce(new ApiError(400, 'validation_error', 'The message cannot carry Orqestria trailers; they are added to the commit', null));
      const reads = client.gitChanges.mock.calls.length;
      submit(form).click();
      await vi.advanceTimersByTimeAsync(0);
      expect(client.gitChanges).toHaveBeenCalledTimes(reads);
      // A run started meanwhile: the refusal is a conflict, and the changes are read again without waiting for the next read.
      client.gitCommitFiles.mockImplementationOnce(async () => {
        options.changes = [{ ...forgotten, forgotten: false, activity: { runState: 'active', agent: leo } }];
        throw new ApiError(409, 'conflict', 'Leo is working on this task. Cancel its run to commit these changes yourself.', null);
      });
      submit(form).click();
      await vi.advanceTimersByTimeAsync(0);
      expect(client.gitChanges).toHaveBeenCalledTimes(reads + 1);
      expect(text(form.querySelector('.git-commit__lock')!)).toBe('Leo is working. Cancel the task\'s run to commit these changes yourself.');
      expect(form.querySelector('textarea')!.readOnly).toBe(true);
      expect(submit(form).disabled).toBe(true);
      // The panel says once what is happening.
      expect(text(panel()).split('Leo is working').length - 1).toBe(1);
      page.hide();
    });
  });

  it('shows the files of uncommitted changes even when their development\'s card cannot be read, and says so', async () => {
    const forgotten = changes('wt-2', { workItemId: 'wi-1', branch: 'cai/wi-1', head: 'F3', forgotten: true, files: [{ status: '??', path: 'notes.md' }] });
    const { page, client, panel } = setup({ changes: [forgotten] });
    client.gitDevelopment.mockRejectedValueOnce(new Error('Work item not found'));
    await page.show('p1');
    page.select('wip:wt-2');
    await tick();
    expect(text(panel())).toContain('The card of this development could not be loaded: Work item not found');
    expect(panel().querySelector('.git-card')).toBeNull();
    expect(text(panel().querySelector('.git-file')!)).toContain('notes.md');
  });

  it('says why the details could not be loaded', async () => {
    const { page, client, panel } = setup();
    client.gitDevelopment.mockRejectedValueOnce(new Error('Work item not found'));
    await page.show('p1');
    page.select('dev:wi-1');
    await tick();
    expect(panel().querySelector('[role="alert"]')?.textContent).toBe('The details could not be loaded: Work item not found');
  });

  it('opens a row\'s hover card on keyboard focus, not on a click or a refresh, and closes it on Escape', async () => {
    vi.useFakeTimers();
    localStorage.setItem('orqestria.git.expanded.p1', JSON.stringify(['wi-1']));
    const { page, row, key } = setup();
    await page.show('p1');
    const tooltip = () => document.querySelector<HTMLElement>('[role="tooltip"]');
    // A click starts with a press, which focuses the row in a browser.
    row('F3').dispatchEvent(new Event('pointerdown', { bubbles: true }));
    row('F3').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(row('F3'));
    expect(tooltip()).toBeNull();
    key(row('F3'), 'ArrowDown');
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(row('F2'));
    expect(row('F2').getAttribute('aria-describedby')).toBe(tooltip()!.id);
    expect(text(tooltip()!)).toContain('Item wi-1');
    expect(text(tooltip()!)).toContain('Agents: Maya (Reviewer), Leo (Lead)');
    expect(text(tooltip()!)).toContain('Tokens: n/a');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(tooltip()).toBeNull();
    // A refresh draws the rows again and hands the focus on without opening the card.
    page.onEvent({ type: 'run.started', projectId: 'p1' } as never);
    await vi.advanceTimersByTimeAsync(600);
    expect(document.activeElement).toBe(row('F2'));
    expect(tooltip()).toBeNull();
    page.hide();
  });

  it('closes an open hover card when the rows are drawn again or the page is left', async () => {
    const { page, row } = setup();
    await page.show('p1');
    row('dev:wi-1').focus();
    await tick();
    const tooltip = () => document.querySelector<HTMLElement>('[role="tooltip"]');
    expect(text(tooltip()!)).toContain('Fresh wi-1');
    expect(text(tooltip()!)).toContain('Agents: Leo, Maya');
    row('dev:wi-1').querySelector<HTMLElement>('.git-toggle')!.click();
    expect(tooltip()).toBeNull();
    row('A2').focus();
    await tick();
    expect(text(tooltip()!)).toContain('Made outside Orqestria');
    expect(text(tooltip()!)).toContain('Author: Gábor, Claude Opus 5.5');
    page.hide();
    expect(tooltip()).toBeNull();
  });

  it('shows up to three screenshot thumbnails with a +n indicator in the hover card and in the bottom-left development card', async () => {
    const { page, client, row, panel } = setup();
    const makeShot = (index: number) => ({
      attachmentId: `att-${index}`,
      title: `Screen ${index}`,
      route: `/screen-${index}`,
      viewport: 'desktop' as const,
      url: `/api/attachments/att-${index}/content`,
      attachment: {
        id: `att-${index}`,
        projectId: 'p1',
        workItemId: 'wi-1',
        conversationId: null,
        messageId: null,
        name: `screen-${index}.png`,
        mimeType: 'image/png',
        sizeBytes: 1024,
        width: 1280,
        height: 720,
        createdAt: '2026-10-20T12:00:00Z',
      },
    });
    client.previews.mockResolvedValue([{ shots: [1, 2, 3, 4, 5].map(makeShot) }]);
    await page.show('p1');
    row('dev:wi-1').focus();
    await tick();
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(tooltip.querySelectorAll('.git-hover__shot-img')).toHaveLength(3);
    expect(tooltip.querySelector('.git-hover__shot--more')?.textContent).toBe('+2');

    page.select('dev:wi-1');
    await tick();
    expect(panel().querySelectorAll('.git-card__shot-img')).toHaveLength(3);
    expect(panel().querySelector('.git-card__shot--more')?.textContent).toBe('+2');
  });

  it('caps branch pills on a commit row at two and summarizes the rest so the commit subject stays readable', async () => {
    const base = mergedPage();
    const page = mergedPage({
      commits: base.commits.map((c) => (c.sha === 'A2' ? { ...c, refs: ['main', 'cai/wi-1', 'feature-a', 'feature-b'] } : c)),
    });
    const { page: git, row } = setup({ page });
    await git.show('p1');
    const a2 = row('A2');
    expect([...a2.querySelectorAll('.git-pill')].map((p) => p.textContent)).toEqual(['main', 'Item wi-1']);
    const more = a2.querySelector<HTMLElement>('.git-doc-more')!;
    expect(more.textContent).toBe('+2');
    expect(more.title).toBe('feature-a, feature-b');
  });

  it('resizes the top section and bottom panel as well as the left and right panel columns, remembers them, and resets on double-click', async () => {
    const { page, panel } = setup();
    await page.show('p1');
    page.select('dev:wi-1');
    await tick();
    vi.spyOn(page.el, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 1000, left: 0, right: 1000, width: 1000, height: 1000, x: 0, y: 0, toJSON: () => ({}) });
    vi.spyOn(panel(), 'getBoundingClientRect').mockReturnValue({ top: 540, bottom: 1000, left: 0, right: 1000, width: 1000, height: 460, x: 0, y: 540, toJSON: () => ({}) });

    // Drag the top gap of the bottom panel (clientY <= panel.top + 4) to resize the top/bottom split.
    panel().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500, clientY: 536 }));
    expect(page.el.dataset.resizing).toBe('row');
    window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 500, clientY: 600 }));
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    expect(page.el.dataset.resizing).toBeUndefined();
    expect(panel().style.getPropertyValue('--git-panel-height')).toBe('40%');

    // Drag the column gap inside the bottom panel (clientY > panel.top + 4) to resize the left/right columns.
    panel().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 333, clientY: 700 }));
    expect(page.el.dataset.resizing).toBe('col');
    window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 450, clientY: 700 }));
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    expect(panel().style.getPropertyValue('--git-panel-left')).toBe('45fr');
    expect(panel().style.getPropertyValue('--git-panel-right')).toBe('55fr');
    expect(panel().style.getPropertyValue('--git-split-ratio')).toBe('0.45');

    // A fresh GitPage restores the saved layout.
    const again = setup();
    expect(again.panel().style.getPropertyValue('--git-panel-height')).toBe('40%');
    expect(again.panel().style.getPropertyValue('--git-panel-left')).toBe('45fr');

    // Double-clicking each gap resets that axis to its default.
    panel().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 500, clientY: 536 }));
    expect(panel().style.getPropertyValue('--git-panel-height')).toBe('');
    panel().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 450, clientY: 700 }));
    expect(panel().style.getPropertyValue('--git-panel-left')).toBe('');
  });
});

describe('Git page graph colours', () => {
  const page = mergedPage();

  it('keeps the default lane in the accent through a folded development on the default chain, its loop drawn in its row only', () => {
    const rows = buildRows(page, [], new Set(), true);
    const nodes = graphNodes(rows, page);
    const color = developmentColor('wi-1');
    // The loop is a glyph in its row, not a lane down to where the branch started: the node keeps the default chain's parent alone.
    expect(nodes.find((n) => n.id === 'dev:wi-1')).toEqual({ id: 'dev:wi-1', parents: ['A2'], color, laneColors: [ACCENT] });
    expect(nodes.find((n) => n.id === 'A2')).toMatchObject({ color: ACCENT });
    const laid = layoutGraph(nodes, { lanes: [], reserved: { awaiting: 'dev:wi-1', color: ACCENT } });
    expect(laid.rows.map((r) => r.column)).toEqual([0, 0, 0]);
    expect(laid.width).toBe(1);
    expect(laid.state).toEqual({ lanes: [], reserved: null });
  });

  it('keeps every parent of a development still on its own lane, and lays out loops and lanes without losing one', () => {
    // wi-2 is open on top of wi-1's merge; wi-1 came back into main; a person's branch X1 runs beside them.
    const open = mergedPage({
      defaultTip: 'M',
      commits: [work('T2', ['T1'], 'wi-2'), work('T1', ['M'], 'wi-2'), commit('X1', ['A1']), ...page.commits],
      developments: { 'wi-1': development('wi-1'), 'wi-2': development('wi-2', { integrated: false }) },
    });
    const rows = buildRows(open, [changes('wt-2', { workItemId: 'wi-2', head: 'T2' })], new Set(), true);
    const nodes = graphNodes(rows, open);
    expect(nodes.find((n) => n.id === 'dev:wi-2')).toEqual({ id: 'dev:wi-2', parents: ['dev:wi-1'], color: developmentColor('wi-2') });
    expect(nodes.find((n) => n.id === 'dev:wi-1')?.parents).toEqual(['A2']);
    const laid = layoutGraph(nodes, { lanes: [], reserved: { awaiting: reservedRow(rows, open, [])!, color: ACCENT } });
    expect(laid.state).toEqual({ lanes: [], reserved: null });
    expect(laid.rows.find((r) => r.id === 'dev:wi-1')?.column).toBe(0);
  });

  it('keeps the lanes of a loop to what is off the default chain: a dependency\'s branch, a side commit it merged', () => {
    // wi-1 started on wi-2's B1 and merged a person's X1 before it came back into main.
    const branched = mergedPage({
      commits: [
        integrate('M', ['A2', 'F2'], 'wi-1'),
        commit('F2', ['F1', 'X1'], { workItemId: 'wi-1', subject: 'Bring in X1' }),
        commit('X1', ['A1']),
        work('F1', ['B1'], 'wi-1'),
        work('B1', ['A1'], 'wi-2'),
        commit('A2', ['A1']),
        commit('A1', []),
      ],
      developments: { 'wi-1': development('wi-1'), 'wi-2': development('wi-2', { integrated: false }) },
    });
    const rows = buildRows(branched, [], new Set(), true);
    const nodes = graphNodes(rows, branched);
    const color = developmentColor('wi-1');
    expect(rows.find((r) => r.id === 'dev:wi-1')).toMatchObject({ loop: true, parents: ['A2', 'X1', 'dev:wi-2'] });
    expect(nodes.find((n) => n.id === 'dev:wi-1')).toEqual({ id: 'dev:wi-1', parents: ['A2', 'X1', 'dev:wi-2'], color, laneColors: [ACCENT, color, color] });
    const laid = layoutGraph(nodes, { lanes: [], reserved: { awaiting: reservedRow(rows, branched, [])!, color: ACCENT } });
    expect(laid.state).toEqual({ lanes: [], reserved: null });
    // A parent on the default chain (A1, where X1 and B1 started) is the loop's own: it gets no lane from the row.
    expect(nodes.find((n) => n.id === 'dev:wi-2')?.parents).toEqual(['A1']);
  });

  it('colours commits of a development in its colour, manual commits off the default chain in a neutral colour', () => {
    const side = mergedPage({ commits: [...page.commits.slice(0, 4), commit('X1', ['A1']), ...page.commits.slice(4)] });
    const rows = buildRows(side, [], new Set(['wi-1']), true);
    const nodes = graphNodes(rows, side);
    expect(nodes.find((n) => n.id === 'M')).toEqual({ id: 'M', parents: ['A2', 'F3'], color: developmentColor('wi-1'), laneColors: [ACCENT, developmentColor('wi-1')] });
    expect(nodes.find((n) => n.id === 'F3')).toMatchObject({ color: developmentColor('wi-1') });
    expect(nodes.find((n) => n.id === 'X1')?.color).toBe('var(--cai-text-muted)');
    expect(nodes.some((n) => n.id === 'dev:wi-1')).toBe(false);
  });

  it('keeps the accent on the default chain only: a person\'s merge there draws its side lane in the neutral colour', () => {
    const manual = mergedPage({
      defaultTip: 'MM',
      commits: [commit('MM', ['A2', 'X1']), commit('X1', ['A1']), commit('A2', ['A1']), commit('A1', [])],
      developments: {},
      attribution: {},
    });
    const nodes = graphNodes(buildRows(manual, [], new Set(), true), manual);
    expect(nodes[0]).toEqual({ id: 'MM', parents: ['A2', 'X1'], color: ACCENT, laneColors: [ACCENT, 'var(--cai-text-muted)'] });
    expect(nodes.find((n) => n.id === 'X1')?.color).toBe('var(--cai-text-muted)');
    expect(nodes.find((n) => n.id === 'A2')?.color).toBe(ACCENT);
  });

  it('reserves column 0 for the first row on the default chain', () => {
    const checkout = changes('checkout');
    expect(reservedRow(buildRows(page, [checkout], new Set(), true), page, [checkout])).toBe('wip:checkout');
    expect(reservedRow(buildRows(page, [], new Set(), true), page, [])).toBe('dev:wi-1');
    expect(reservedRow(buildRows(page, [], new Set(['wi-1']), true), page, [])).toBe('M');
    const elsewhere = { ...checkout, branch: 'feature' };
    expect(reservedRow(buildRows(page, [elsewhere], new Set(), true), page, [elsewhere])).toBe('dev:wi-1');
    expect(reservedRow([], { ...page, defaultTip: 'gone' }, [])).toBeNull();
  });
});
