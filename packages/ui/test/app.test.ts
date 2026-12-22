import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { setLocale } from './publishFixtures';
import { activityWeeks, formatTokens, groupRecent, holdReason, languageShares, limitName, relativeTime, renderDashboard, summarySentence } from '../app/dashboard';
import type { CodeStats, OrqestriaClient, DashboardData } from '../src/client/api';

describe('relativeTime', () => {
  it('formats ages', () => {
    const now = Date.parse('2026-10-16T12:00:00Z');
    expect(relativeTime('2026-10-16T11:59:30Z', now)).toBe('30 s ago');
    expect(relativeTime('2026-10-16T11:30:00Z', now)).toBe('30 min ago');
    expect(relativeTime('2026-10-16T09:00:00Z', now)).toBe('3 h ago');
    expect(relativeTime('2026-10-14T12:00:00Z', now)).toBe('2 d ago');
  });
});

describe('dashboard wording', () => {
  it('names the reported windows as limits', () => {
    expect(limitName('five_hour')).toBe('5-hour limit');
    expect(limitName('seven_day')).toBe('Weekly limit');
    expect(limitName('seven_day_opus')).toBe('Weekly limit (opus)');
    expect(limitName('primary (300 min)')).toBe('5-hour limit');
    expect(limitName('secondary (10080 min)')).toBe('Weekly limit');
    expect(limitName('Gemini 5h')).toBe('5-hour limit (Gemini)');
    expect(limitName('Gemini weekly')).toBe('Weekly limit (Gemini)');
    expect(limitName('monthly')).toBe('Monthly');
    // The hold of its own a CLI rate limit gets when no reported window explains it (providerMonitor.ts).
    expect(limitName('rate_limit')).toBe('Rate limit');
    setLocale('hu');
    try {
      expect(limitName('rate_limit')).toBe('Sebességkorlát');
    } finally {
      setLocale('en');
    }
  });

  it('turns the scheduler hold reasons into sentences', () => {
    expect(holdReason('five_hour window at 97% (hold at 95%)')).toBe('5-hour limit is at 97%. New runs wait from 95% until it resets.');
    expect(holdReason('seven_day limit reached (reported by the CLI)')).toBe('Weekly limit reached, as the CLI reported.');
    expect(holdReason('rate limited (reported by the CLI)')).toBe('Rate limited (reported by the CLI).');
  });

  it('opens with what waits, who works and which CLI is paused', () => {
    const base: DashboardData = { projects: [], agents: [], approvals: [], quota: [], recent: [] };
    expect(summarySentence(base)).toBe('Nothing waits for you. There is no AI team yet.');
    const agent = (name: string, working: boolean) => ({
      id: name, name, avatarUrl: null, provider: 'codex', role: 'Dev', active: true, preferredModel: null,
      working: working ? { workItemId: 'w', title: 't', projectId: 'p', projectName: 'P', phase: 'Implementation', role: 'lead', since: '' } : null,
    });
    const approval = { id: 'a', projectId: 'p', projectName: 'P', workItemId: 'w', title: 't', phase: 'Design', createdAt: '' };
    expect(summarySentence({ ...base, agents: [agent('Leo', false)] })).toBe('Nothing waits for you. The team is idle.');
    expect(summarySentence({
      ...base,
      agents: [agent('Leo', true), agent('Maya', true)],
      approvals: [approval, { ...approval, id: 'b' }],
      providers: [{ provider: 'claude-code', held: { until: '2026-10-16T20:00:00.000Z', reason: '' }, degraded: null, softLimited: false, running: 0, waiting: 0, limit: 3 }],
    })).toMatch(/^2 work items wait for your approval\. Leo and Maya are working\. Claude Code is paused until .+\.$/);
  });

  it('reads neighbouring events that say the same thing as one line', () => {
    const e = (id: number, type: string, actor = 'system') => ({ id, type, projectName: null, workItemTitle: null, actor, createdAt: '' });
    const groups = groupRecent([e(5, 'skill.discovered'), e(4, 'skill.discovered'), e(3, 'skill.discovered', 'user'), e(2, 'skill.discovered'), e(1, 'system.backup_created')]);
    expect(groups.map((g) => [g.event.id, g.count])).toEqual([[5, 2], [3, 1], [2, 1], [1, 1]]);
  });

  it('shortens token counts', () => {
    expect(formatTokens(900)).toBe('900');
    expect(formatTokens(12_500)).toBe('12.5k');
    expect(formatTokens(2_400_000)).toBe('2.4M');
  });
});

describe('dashboard', () => {
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const data: DashboardData = {
    projects: [{ id: 'p1', name: 'API', runningCount: 1, blockedCount: 0, waitingApprovalCount: 1, doneCount: 2, total: 6, pendingApprovals: 1 }],
    agents: [
      { id: 'a1', name: 'Leo', avatarUrl: null, provider: 'claude-code', role: 'Lead developer', active: true, preferredModel: 'haiku', working: { workItemId: 'w1', title: 'Fix login', projectId: 'p1', projectName: 'API', phase: 'Implementation', role: 'lead', since: now } },
      { id: 'a2', name: 'Maya', avatarUrl: null, provider: 'codex', role: 'Reviewer', active: true, preferredModel: null, working: null },
    ],
    approvals: [{ id: 'ap', projectId: 'p1', projectName: 'API', workItemId: 'w2', title: 'Gate', phase: 'Design', createdAt: now }],
    quota: [{ provider: 'claude-code', window: 'five_hour', usedPercent: 3, resetsAt: '2099-10-16T04:10:00Z', source: 'claude stream-json rate_limit_event', observedAt: now }],
    providers: [
      { provider: 'claude-code', held: null, degraded: null, softLimited: false, running: 1, waiting: 0, limit: 3 },
      { provider: 'codex', held: null, degraded: null, softLimited: true, running: 0, waiting: 0, limit: 3 },
    ],
    usage: [
      { provider: 'claude-code', day: today, runs: 4, succeeded: 3, failed: 1, reported: 4, inputTokens: 12_500, outputTokens: 900, cacheReadTokens: 0, costUsd: 0, durationMs: 1000 },
      { provider: 'codex', day: today, runs: 2, succeeded: 2, failed: 0, reported: 1, inputTokens: 3_000, outputTokens: 200, cacheReadTokens: 0, costUsd: 0, durationMs: 1000 },
    ],
    recent: [
      { id: 2, type: 'run.completed', projectName: 'API', workItemTitle: 'Fix login', actor: 'orchestrator', createdAt: now },
      { id: 1, type: 'review.submitted', projectName: 'API', workItemTitle: 'Fix login', actor: 'Maya', createdAt: now },
    ],
  };

  async function render() {
    const root = document.createElement('div');
    const opened: Array<[string, string | undefined]> = [];
    await renderDashboard(root, { dashboard: async () => data } as unknown as OrqestriaClient, (p, w) => opened.push([p, w]));
    const card = (provider: string) => root.querySelector(`.dash-cli[data-provider="${provider}"]`) as HTMLElement;
    return { root, opened, card };
  }

  it('shows a card per CLI with the reported limits, their source, and "unknown" when nothing was reported', async () => {
    const { root, card } = await render();
    expect(root.querySelectorAll('.dash-cli')).toHaveLength(3);
    const claude = card('claude-code');
    expect(claude.querySelector('.dash-limit')?.textContent).toContain('5-hour limit3%');
    expect(claude.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('3');
    expect(claude.textContent).toContain('claude stream-json rate_limit_event');
    expect(claude.textContent).toContain('1 of 3 agent processes running');
    expect(claude.dataset.level).toBe('ok');
    const codex = card('codex');
    expect(codex.dataset.level).toBe('soft');
    expect(codex.textContent).toContain('Usage unknown');
    expect(card('antigravity').textContent).toContain('No agent uses this CLI.');
  });

  it('says on its card that a CLI is not signed in, signs it in there and shows the page again', async () => {
    let signedIn = false;
    let cli: 'ok' | 'not_signed_in' = 'not_signed_in';
    const client = {
      dashboard: vi.fn(async () => ({ ...data, providers: [{ ...data.providers![0]!, cli }, data.providers![1]!] })),
      setupSignIn: vi.fn(async () => ({ opened: true, command: 'claude auth login', host: 'claude.ai' })),
      setupProbe: vi.fn(async () => ({ id: 'claude-code', signedIn })),
    };
    const root = document.createElement('div');
    document.body.appendChild(root);
    await renderDashboard(root, client as unknown as OrqestriaClient, () => undefined);
    const claude = () => root.querySelector('.dash-cli[data-provider="claude-code"]') as HTMLElement;
    expect(claude().dataset.level).toBe('off');
    expect(claude().querySelector('.dash-cli__state')?.textContent).toBe('Not signed in');
    expect(claude().querySelector('.dash-cli__note')?.textContent).toBe('The agents on this CLI wait until you sign in.');
    expect(root.querySelector('.dash-cli[data-provider="codex"] .cli-signin')).toBeNull();
    const dashboardCss = readFileSync(join(import.meta.dirname, '..', 'src', 'dashboard.css'), 'utf8');
    const cliSignInCss = readFileSync(join(import.meta.dirname, '..', 'src', 'cliSignIn.css'), 'utf8');
    expect(dashboardCss).not.toMatch(/(?:^|\n)\.dash button\s*\{[^}]*color:\s*inherit/);
    expect(cliSignInCss).toMatch(/\.cli-signin \.cli-signin__button[^{]*\{[^}]*color:\s*#fff\b/);

    vi.useFakeTimers();
    try {
      claude().querySelector<HTMLButtonElement>('.cli-signin__button')!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(client.setupSignIn).toHaveBeenCalledWith('claude-code');
      signedIn = true;
      cli = 'ok';
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(client.dashboard).toHaveBeenCalledTimes(2);
    expect(claude().dataset.level).toBe('ok');
    expect(claude().querySelector('.cli-signin')).toBeNull();
    root.remove();
  });

  it('says which agents of a CLI run on its default model instead of lumping them in with a model', async () => {
    const root = document.createElement('div');
    const aria = { id: 'a3', name: 'Aria', avatarUrl: null, provider: 'claude-code', role: 'UI/UX designer', active: true, preferredModel: null, working: null };
    await renderDashboard(root, { dashboard: async () => ({ ...data, agents: [...data.agents, aria] }) } as unknown as OrqestriaClient, () => undefined);
    const who = (provider: string) => root.querySelector(`.dash-cli[data-provider="${provider}"] .dash-cli__who > span:last-child`)?.textContent;
    expect(who('claude-code')).toBe('Leo on haiku · Aria on default model');
    expect(who('codex')).toBe('Maya');
  });

  it('keeps a crowded CLI card to a few faces and counts the agents instead of naming them all', async () => {
    const root = document.createElement('div');
    const crowd = ['Ada', 'Axel', 'Blake', 'Clara', 'Dex', 'Echo', 'Finn'].map((name, i) => ({ id: `c${i}`, name, avatarUrl: null, provider: 'claude-code', role: 'Developer', active: true, preferredModel: 'haiku', working: null }));
    await renderDashboard(root, { dashboard: async () => ({ ...data, agents: [...data.agents, ...crowd] }) } as unknown as OrqestriaClient, () => undefined);
    const who = root.querySelector('.dash-cli[data-provider="claude-code"] .dash-cli__who') as HTMLElement;
    expect(who.querySelectorAll('.avatar')).toHaveLength(5);
    expect(who.querySelector('.dash-cli__more')?.textContent).toBe('+3');
    expect(who.querySelector('.dash-cli__more')?.getAttribute('title')).toBe('Dex, Echo and Finn');
    expect(who.querySelector(':scope > span:last-child')?.textContent).toBe('8 agents on haiku');
    expect(who.getAttribute('title')).toBe('Leo, Ada, Axel, Blake, Clara, Dex, Echo and Finn');
  });

  it('counts runs and only the token figures the CLIs reported', async () => {
    const { card } = await render();
    expect(card('claude-code').querySelector('.dash-runs__text')?.textContent).toBe('4 runs in 7 days, 1 failed12.5k tokens in, 900 out');
    expect(card('codex').querySelector('.dash-runs__tokens')?.textContent).toBe('3.0k tokens in, 200 out (reported by 1 of 2 runs)');
    expect(card('antigravity').querySelector('.dash-runs__text')?.textContent).toBe('No runs in the last 7 days');
  });

  it('opens the work item an approval or a working agent points at, and a project board', async () => {
    const { root, opened } = await render();
    expect(root.querySelector('.dash-lead')?.textContent).toBe('1 work item waits for your approval. Leo is working.');
    expect(root.textContent).toContain('Working on “Fix login” (Implementation) in API');
    (root.querySelector('.dash-waiting__item') as HTMLElement).click();
    (root.querySelector('.dash-member.is-working') as HTMLElement).click();
    (root.querySelector('.dash-project') as HTMLElement).click();
    expect(opened).toEqual([['p1', 'w2'], ['p1', 'w1'], ['p1', undefined]]);
    expect(root.querySelector('.dash-project__bar')?.getAttribute('aria-label')).toBe('2 done, 1 in progress, 1 waiting for you, 2 to do');
  });

  it('tells recent activity in words, with the agent who did it', async () => {
    const { root } = await render();
    const lines = [...root.querySelectorAll('.dash-event__text')].map((p) => p.textContent);
    expect(lines).toEqual(['Run completed “Fix login”', 'Review submitted “Fix login”']);
    const actor = root.querySelectorAll('.dash-event')[1]?.querySelector('.dash-event__actor');
    expect(actor?.querySelector('.avatar')).not.toBeNull();
    expect(actor?.textContent).toMatch(/Maya$/);
  });

  it("names the run guard's events in the page's language", async () => {
    const recent: DashboardData['recent'] = [
      { id: 4, type: 'run.checkout_changed', projectName: 'API', workItemTitle: 'Fix login', actor: 'orchestrator', createdAt: now },
      { id: 3, type: 'run.checkout_unchecked', projectName: 'API', workItemTitle: 'Gate', actor: 'orchestrator', createdAt: now },
    ];
    const lines = async () => {
      const root = document.createElement('div');
      await renderDashboard(root, { dashboard: async () => ({ ...data, recent }) } as unknown as OrqestriaClient, () => undefined);
      return [...root.querySelectorAll('.dash-event__text')].map((p) => p.textContent);
    };
    expect(await lines()).toEqual(['Your project folder changed during a run “Fix login”', 'Your project folder could not be checked after a run “Gate”']);
    try {
      localStorage.setItem('orqestria.locale', 'hu');
      expect(await lines()).toEqual(['A projektmappád megváltozott egy futás közben „Fix login”', 'A projektmappádat nem sikerült ellenőrizni egy futás után „Gate”']);
      localStorage.setItem('orqestria.locale', 'de');
      expect(await lines()).toEqual(['Dein Projektordner hat sich während eines Laufs geändert „Fix login“', 'Dein Projektordner konnte nach einem Lauf nicht geprüft werden „Gate“']);
    } finally {
      localStorage.clear();
    }
  });

  it('leaves out the waiting section when nothing waits', async () => {
    const root = document.createElement('div');
    await renderDashboard(root, { dashboard: async () => ({ ...data, approvals: [] }) } as unknown as OrqestriaClient, () => undefined);
    expect(root.querySelector('.dash-section--waiting')).toBeNull();
  });

  it('puts each codebase into its project card: GitHub-style languages, the stack, big numbers and the commit grid', async () => {
    const d = new Date();
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const code: CodeStats[] = [
      { projectId: 'p1', name: 'API', repo: {
        files: 1241, lines: 98_700, stack: ['Angular', 'Laravel'], commits: 40, aiCommits: 10, people: 1, branches: 3,
        languages: [{ name: 'TypeScript', color: '#3178c6', bytes: 700 }, { name: 'PHP', color: '#4f5d95', bytes: 250 }, { name: 'CSS', color: '#663399', bytes: 45 }, { name: 'Shell', color: '#89e051', bytes: 5 }],
        firstCommitAt: '2026-01-02T10:00:00Z', lastCommitAt: now, activity: { [key]: 3 },
      } },
      { projectId: 'p2', name: 'Docs', repo: null },
    ];
    const docsProject = { id: 'p2', name: 'Docs', runningCount: 0, blockedCount: 0, waitingApprovalCount: 0, doneCount: 0, total: 0, pendingApprovals: 0 };
    const root = document.createElement('div');
    const opened: string[] = [];
    await renderDashboard(root, { dashboard: async () => ({ ...data, projects: [...data.projects, docsProject] }), dashboardCode: async () => code } as unknown as OrqestriaClient, (p) => opened.push(p));
    // The cards show the work items at once; the codebase arrives after the repositories are read.
    const [api, docs] = [...root.querySelectorAll('.dash-project')];
    expect(api!.querySelector('.dash-code__loading')?.textContent).toBe('Reading the repositories…');
    await vi.waitFor(() => expect(root.querySelectorAll('.dash-code__body')).toHaveLength(2));
    expect(api!.querySelector('.dash-project__head')?.textContent).toBe('API6 work itemssince Jan 2, 2026');
    expect(api!.querySelector('.dash-project__bar')?.getAttribute('aria-label')).toBe('2 done, 1 in progress, 1 waiting for you, 2 to do');
    expect(api!.querySelector('.dash-lang__bar')?.getAttribute('aria-label')).toBe('Languages: TypeScript 70.0%, PHP 25.0%, CSS 4.5%, Other 0.5%');
    expect([...api!.querySelectorAll('.dash-lang__legend li')].map((li) => li.textContent)).toEqual(['TypeScript70.0%', 'PHP25.0%', 'CSS4.5%', 'Other0.5%']);
    expect([...api!.querySelectorAll('.dash-code__stack li')].map((li) => li.textContent)).toEqual(['Angular', 'Laravel']);
    expect([...api!.querySelectorAll('.dash-figure')].map((f) => f.textContent)).toEqual(['98.7klines of code', '1,241files', '40commits', '25.0%of commits by the AI team']);
    expect(api!.querySelectorAll('.dash-heat__grid > span')).toHaveLength(26 * 7);
    expect(api!.querySelector(`.dash-heat__grid > span[title$=": 3 commits"]`)?.getAttribute('data-level')).toBe('4');
    expect(api!.querySelector('.dash-heat__text b')?.textContent).toBe('3 commits in the last 30 days');
    expect(docs!.textContent).toContain('Nothing is committed in this repository yet.');
    (docs!.querySelector('.dash-project__open') as HTMLElement).click();
    (api!.querySelector('.dash-heat') as HTMLElement).click();
    expect(opened).toEqual(['p2', 'p1']);
  });

  it('leaves the commit grid out when the half year had no commit', async () => {
    const quiet: CodeStats = { projectId: 'p1', name: 'API', repo: {
      files: 3, lines: 10, stack: [], commits: 2, aiCommits: 0, people: 1, branches: 1, languages: [],
      firstCommitAt: '2025-01-02T10:00:00Z', lastCommitAt: '2025-01-03T10:00:00Z', activity: {},
    } };
    const root = document.createElement('div');
    await renderDashboard(root, { dashboard: async () => data, dashboardCode: async () => [quiet] } as unknown as OrqestriaClient, () => undefined);
    await vi.waitFor(() => expect(root.querySelector('.dash-code__body')).not.toBeNull());
    expect(root.querySelector('.dash-heat__grid')).toBeNull();
    expect(root.querySelector('.dash-heat__text b')?.textContent).toBe('No commits in the last 30 days');
    expect(root.querySelector('.dash-project')?.textContent).toContain('No source code yet');
    expect([...root.querySelectorAll('.dash-figure')].map((f) => f.textContent)).toEqual(['10lines of code', '3files', '2commits', '1branch']);
  });

  it('says so when the repositories cannot be read', async () => {
    const root = document.createElement('div');
    await renderDashboard(root, { dashboard: async () => data, dashboardCode: async () => { throw new Error('offline'); } } as unknown as OrqestriaClient, () => undefined);
    await vi.waitFor(() => expect(root.querySelector('.dash-code__body')?.textContent).toBe('Could not read this repository.'));
    expect(root.querySelector('.dash-project__bar')).not.toBeNull();
  });
});

describe('codebase helpers', () => {
  it('folds languages under 1% and past the sixth into Other', () => {
    const lang = (name: string, bytes: number) => ({ name, color: '#000000', bytes });
    const shares = languageShares(['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n) => lang(n, 100)).concat(lang('H', 1)));
    expect(shares.map((s) => s.name)).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'Other']);
    expect(shares.at(-1)?.color).toBeNull();
    expect(languageShares([])).toEqual([]);
  });

  it('lays the commit grid out in weeks from Monday, the current week last', () => {
    const weeks = activityWeeks({ '2026-10-20': 2 }, new Date(2026, 9, 21, 15));
    expect(weeks).toHaveLength(26);
    expect(weeks[0]![0]!.day.toDateString()).toBe(new Date(2026, 3, 27).toDateString());
    expect(weeks[25]!.map((d) => d?.count ?? null)).toEqual([0, 2, 0, null, null, null, null]);
  });
});
