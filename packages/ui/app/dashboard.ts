import { specialistRole } from '../src/specialistLabels';
/**
 * Dashboard (under Settings): how each agent CLI is doing — the usage limits it reported, with
 * source and age, what the scheduler does with it and its runs of the last 7 days — then what waits
 * for the user, the projects with their work items and what their code is made of (languages,
 * stack, commits; read after the page shows), the AI team and recent activity in plain words. A CLI that never
 * reported a limit shows "unknown", never an estimate (MASTER-PRD "CLI and quotas"). A CLI that is
 * not signed in says so on its card and signs in from there (cliSignIn.ts).
 */
import { getLocale, m } from '@orqestria/i18n';
import type { CodeStats, OrqestriaClient, DashboardData, ProviderStatus, UsageRow } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { cliSignIns, failedCheckControl, installControl, isSetupProvider, signInControl, type CliSignIns } from './cliSignIn';
import { formatUntil, summarizeProviders, type ProviderSummary, type QuotaWindow } from './quotaStrip';

type Open = (projectId: string, workItemId?: string) => void;
type Agent = DashboardData['agents'][number];
/** Signs in a CLI that is not signed in; onSignedIn shows the page again with the runtime's new state. */
export interface SignIn {
  signIns: CliSignIns;
  onSignedIn: () => void;
}

const PROVIDERS: Array<[string, string]> = [['claude-code', 'Claude Code'], ['codex', 'Codex CLI'], ['antigravity', 'Antigravity']];

export function relativeTime(iso: string, now = Date.now()): string {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return m.dashboard_ago_seconds({ count: Math.max(seconds, 0) });
  if (seconds < 3600) return m.dashboard_ago_minutes({ count: Math.round(seconds / 60) });
  if (seconds < 86400) return m.dashboard_ago_hours({ count: Math.round(seconds / 3600) });
  return m.dashboard_ago_days({ count: Math.round(seconds / 86400) });
}

/** A relative time as a <time> element; visual tests mask [data-time] because it changes with the clock. */
export function timeAgo(iso: string): HTMLElement {
  return h('time', { datetime: iso, 'data-time': '', title: new Date(iso).toLocaleString(getLocale()) }, relativeTime(iso));
}

const SLOT = '\uE000';

/**
 * A message with a node inside it, such as a <time>: the text before and after the node, in the
 * order the language puts them. `render` gets the stand-in to pass as the node's placeholder.
 */
export function textAround(render: (slot: string) => string, node: Node): Array<string | Node> {
  const [before = '', after = ''] = render(SLOT).split(SLOT);
  return [before, node, after].filter((part) => part !== '');
}

/** A figure in the current language's notation (12.5, 12,5), without thousands separators. */
function decimal(n: number, max: number, min = 0): string {
  return new Intl.NumberFormat(getLocale(), { minimumFractionDigits: min, maximumFractionDigits: max, useGrouping: false }).format(n);
}

export async function renderDashboard(root: HTMLElement, client: OrqestriaClient, open: Open): Promise<void> {
  const data = await client.dashboard();
  const link = (href: string, text: string) => h('a', { href, class: 'dash-section__link' }, text);
  const cards = projects(data, open);
  const signIn: SignIn = { signIns: cliSignIns(client), onSignedIn: () => void renderDashboard(root, client, open) };
  root.replaceChildren(h('div', { class: 'dash' },
    h('p', { class: 'page-lead dash-lead' }, summarySentence(data)),
    data.approvals.length ? section(m.dashboard_section_waiting(), approvals(data, open), null, 'dash-section--waiting') : null,
    section(m.dashboard_section_clis(), cliCards(data, signIn), link('#/system', m.dashboard_scheduling_settings())),
    section(m.dashboard_section_projects(), cards.root),
    h('div', { class: 'dash-lower' },
      section(m.dashboard_section_team(), team(data, open), link('#/team', m.dashboard_manage_team())),
      section(m.dashboard_section_activity(), activity(data)))));
  // The repositories are read after the page shows; git may take a moment on a big one.
  void Promise.resolve()
    .then(() => client.dashboardCode())
    .then(cards.fill, cards.fail);
}

function section(title: string, body: HTMLElement, aside: HTMLElement | null = null, extraClass = ''): HTMLElement {
  return h('section', { class: `dash-section ${extraClass}`.trim() },
    h('div', { class: 'dash-section__head' }, h('h2', {}, title), aside),
    body);
}

/** "Leo, Maya and Orion" */
function names(list: string[]): string {
  return list.length < 2 ? list.join('') : m.dashboard_names_and({ list: list.slice(0, -1).join(', '), last: list.at(-1)! });
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' });

/** What a person needs to know first, in a sentence or two: approvals, who works, paused CLIs. */
export function summarySentence(data: DashboardData): string {
  const parts: string[] = [];
  const waiting = data.approvals.length;
  parts.push(waiting ? m.dashboard_summary_waiting({ count: waiting }) : m.dashboard_summary_nothing_waits());
  const working = data.agents.filter((a) => a.working).map((a) => a.name);
  if (!data.agents.length) parts.push(m.dashboard_summary_no_team());
  else if (working.length > 3) parts.push(m.dashboard_summary_many_working({ names: working.slice(0, 2).join(', '), count: working.length - 2 }));
  else if (working.length === 1) parts.push(m.dashboard_summary_one_working({ names: names(working) }));
  else if (working.length) parts.push(m.dashboard_summary_some_working({ names: names(working) }));
  else parts.push(m.dashboard_summary_idle());
  for (const s of data.providers ?? []) {
    const label = PROVIDERS.find(([id]) => id === s.provider)?.[1] ?? s.provider;
    if (s.held) parts.push(m.dashboard_summary_paused({ cli: label, time: clock(s.held.until) }));
  }
  return parts.join(' ');
}

// ---------------------------------------------------------------- agent CLIs

const WORD_NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };

/** A span of minutes as the token limitName looks for ("5-hour", "weekly"); limitLabel words it. */
function span(minutes: number): string {
  if (minutes === 10080) return 'weekly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A reported window in words: "five_hour" → "5-hour limit", Codex's "primary (10080 min)" →
 * "Weekly limit", "Gemini 5h" → "5-hour limit (Gemini)". Unknown names keep their own words.
 */
export function limitName(window: string): string {
  // The hold a CLI rate limit gets when no reported window explains it (providerMonitor.ts).
  if (window === 'rate_limit') return m.dashboard_limit_rate(); // keyword-ok: Orqestria's own window id, machine text
  const text = window.replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/\b(?:primary|secondary)\b\s*/i, '')
    .replace(/\(?(\d+) min\)?/i, (_, n: string) => span(Number(n)))
    .replace(/\b(\d+|one|two|three|four|five|six|seven) ?(h|hours?|d|days?)\b/i, (_, n: string, unit: string) => {
      const count = /^\d/.test(n) ? Number(n) : WORD_NUMBERS[n.toLowerCase()]!;
      return span(count * (unit[0]!.toLowerCase() === 'h' ? 60 : 1440));
    })
    .replace(/\bweekly\b/i, 'weekly');
  const match = /\d+-(?:hour|day|minute)|weekly/.exec(text);
  if (!match) return capitalize(text);
  const rest = text.replace(match[0], '').replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
  const name = limitLabel(match[0]);
  return rest ? `${name} (${rest})` : name;
}

/** "5-hour" → "5-hour limit", "weekly" → "Weekly limit", in the current language. */
function limitLabel(token: string): string {
  const [, n = '', unit = ''] = /^(\d+)-(hour|day|minute)$/.exec(token) ?? [];
  const count = Number(n);
  if (unit === 'hour') return m.dashboard_limit_hours({ count });
  if (unit === 'day') return m.dashboard_limit_days({ count });
  if (unit === 'minute') return m.dashboard_limit_minutes({ count });
  return m.dashboard_limit_weekly();
}

/** The scheduler's hold reason (providerMonitor.ts) in words; reasons it does not know stay as they are. */
export function holdReason(reason: string): string {
  const atPercent = /^(.+) window at ([\d.]+)% \(hold at ([\d.]+)%\)$/.exec(reason);
  if (atPercent) return m.dashboard_hold_at_percent({ limit: limitName(atPercent[1]!), used: atPercent[2]!, hold: atPercent[3]! });
  const reached = /^(.+) limit reached \(reported by the CLI\)$/.exec(reason);
  if (reached) return m.dashboard_hold_reached({ limit: limitName(reached[1]!) });
  // A rate-limit or quota error the CLI ended a run with (providerMonitor.ts errorHolds).
  if (reason === 'rate limited (reported by the CLI)') return m.dashboard_hold_rate_limited(); // i18n-ignore
  if (reason === 'quota exhausted (reported by the CLI)') return m.dashboard_hold_quota_exhausted(); // i18n-ignore
  return capitalize(reason.endsWith('.') ? reason : `${reason}.`);
}

/** What the scheduler does with a CLI right now, as a short state and a sentence on why. */
function cliState(status: ProviderStatus | null): { level: string; text: string; note: string | null } {
  if (status?.cli === 'check_failed') return { level: 'off', text: m.setup_auth_check_failed(), note: m.setup_auth_check_failed_note() };
  if (status?.cli === 'not_signed_in') return { level: 'off', text: m.dashboard_cli_not_signed_in(), note: m.dashboard_cli_sign_in_note() };
  if (status?.cli === 'not_installed') return { level: 'off', text: m.dashboard_cli_not_installed(), note: m.dashboard_cli_install_note() };
  if (status?.paused) return { level: 'held', text: m.dashboard_cli_paused_by_hand(), note: m.dashboard_panel_paused_note() };
  if (status?.held) return { level: 'held', text: m.dashboard_cli_paused_until({ time: clock(status.held.until) }), note: holdReason(status.held.reason) };
  if (status?.degraded) return { level: 'degraded', text: m.dashboard_cli_unreliable_until({ time: clock(status.degraded.until) }), note: m.dashboard_cli_degraded_note({ count: status.degraded.failures }) };
  if (status?.softLimited) return { level: 'soft', text: m.dashboard_cli_near_limit(), note: m.dashboard_cli_others_first() };
  return { level: 'ok', text: m.dashboard_cli_available(), note: null };
}

/** The last 7 days, oldest first, as the runtime counts them (UTC dates). */
function lastWeek(now = Date.now()): string[] {
  return [...Array(7)].map((_, i) => new Date(now - (6 - i) * 86_400_000).toISOString().slice(0, 10));
}

function cliCards(data: DashboardData, signIn: SignIn): HTMLElement {
  const now = Date.now();
  const days = lastWeek(now);
  const usage = data.usage ?? [];
  // One scale for every CLI, so the bars compare across the cards.
  const busiest = Math.max(1, ...usage.filter((r) => days.includes(r.day)).map((r) => r.runs));
  return h('div', { class: 'dash-clis' },
    ...summarizeProviders(data, now, { all: true }).map((s) => cliCard(s, data.agents.filter((a) => a.active && a.provider === s.provider), usage.filter((r) => r.provider === s.provider), days, busiest, now, signIn)));
}

/** A CLI card shows this many faces and names; a bigger crowd is a "+N" and a count, with every name in the title. */
const MAX_FACES = 5;
const MAX_NAMES = 3;

/** "Leo and Orion", or "32 agents" once naming them all would fill the card. */
function crowd(list: string[]): string {
  return list.length > MAX_NAMES ? m.dashboard_cli_agent_count({ count: list.length }) : names(list);
}

/** "Leo and Orion on sonnet · Aria on default model": an agent without a model of its own is not lumped in with the others. */
function byModel(agents: Agent[]): string {
  const groups = new Map<string | null, string[]>();
  for (const a of agents) groups.set(a.preferredModel, [...(groups.get(a.preferredModel) ?? []), a.name]);
  return [...groups].map(([model, list]) => m.dashboard_cli_agents_models({ names: crowd(list), models: model ?? m.dashboard_panel_default_model() })).join(' · ');
}

function faces(agents: Agent[]): HTMLElement {
  const stack = h('span', { class: 'avatar-stack' }, ...agents.slice(0, MAX_FACES).map((a) => renderAvatar({ id: a.id, name: a.name, avatarUrl: a.avatarUrl }, a.name)));
  const rest = agents.slice(MAX_FACES);
  if (rest.length) stack.appendChild(h('span', { class: 'dash-cli__more', title: names(rest.map((a) => a.name)) }, `+${rest.length}`));
  return stack;
}

function cliCard(s: ProviderSummary, agents: Agent[], usage: UsageRow[], days: string[], busiest: number, now: number, signIn: SignIn): HTMLElement {
  const state = cliState(s.status);
  const agentNames = agents.map((a) => a.name);
  const who = agents.length
    ? h('div', { class: 'dash-cli__who', title: names(agentNames) },
      faces(agents),
      h('span', { class: 'dash-cli__names' }, s.models.length ? byModel(agents) : crowd(agentNames)))
    : h('div', { class: 'dash-cli__who dash-cli__who--none' }, m.dashboard_cli_no_agent());

  const latest = s.windows.reduce<QuotaWindow | null>((a, w) => (!a || Date.parse(w.observedAt) > Date.parse(a.observedAt) ? w : a), null);
  const limits = s.windows.length
    ? h('div', { class: 'dash-limits' }, ...s.windows.map((w) => limitMeter(w, w === s.peak, now)))
    : h('p', { class: 'dash-limits dash-limits--unknown' }, m.dashboard_cli_usage_unknown());

  const st = s.status;
  const slots = st
    ? st.waiting
      ? m.dashboard_cli_slots_waiting({ running: st.running, count: st.limit, waiting: st.waiting })
      : m.dashboard_cli_slots({ running: st.running, count: st.limit })
    : null;
  return h('article', { class: 'dash-cli', 'data-provider': s.provider, 'data-level': state.level },
    h('header', { class: 'dash-cli__head' },
      h('h3', {}, s.label),
      h('span', { class: 'dash-cli__state' }, state.text)),
    state.note ? h('p', { class: 'dash-cli__note' }, state.note) : null,
    s.status?.cli === 'not_signed_in' && isSetupProvider(s.provider) ? signInControl(signIn.signIns, s.provider, { onSignedIn: signIn.onSignedIn, onCheckFailed: signIn.onSignedIn }) : null,
    s.status?.cli === 'check_failed' && isSetupProvider(s.provider) ? failedCheckControl(signIn.signIns, s.provider, signIn.onSignedIn) : null,
    s.status?.cli === 'not_installed' && isSetupProvider(s.provider) ? installControl(signIn.signIns, s.provider, signIn.onSignedIn) : null,
    who,
    limits,
    runsChart(usage, days, busiest),
    h('footer', { class: 'dash-cli__foot' },
      slots ? h('span', {}, slots) : null,
      latest ? h('span', {}, ...textAround((time) => m.dashboard_cli_limits_reported({ time, source: latest.source }), timeAgo(latest.observedAt))) : null));
}

/** One reported window: its share, a meter and when it resets; the tightest live one carries the CLI's colour. */
function limitMeter(w: QuotaWindow, peak: boolean, now: number): HTMLElement {
  const share = w.usedPercent === null || w.expired ? 0 : Math.min(Math.max(w.usedPercent, 0), 100);
  const used = w.usedPercent === null ? m.dashboard_limit_unknown() : `${decimal(Math.round(w.usedPercent * 10) / 10, 1)}%`;
  const reset = w.expired ? m.dashboard_limit_reset_since() : w.resetsAt ? m.dashboard_limit_resets({ when: formatUntil(w.resetsAt, now) }) : m.dashboard_limit_no_reset();
  return h('div', { class: `dash-limit${peak ? ' is-peak' : ''}${w.expired ? ' is-expired' : ''}` },
    h('div', { class: 'dash-limit__row' }, h('span', {}, limitName(w.window)), h('b', {}, used)),
    h('div', { class: 'dash-limit__track', role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': share, 'aria-label': m.dashboard_limit_used({ limit: limitName(w.window), used }) },
      h('span', { style: `width:${share}%` })),
    h('div', { class: 'dash-limit__reset' }, reset));
}

/** Runs per day for 7 days, failed runs on top in red; token counts only as the CLIs reported them. */
function runsChart(rows: UsageRow[], days: string[], busiest: number): HTMLElement {
  const mine = rows.filter((r) => days.includes(r.day));
  const runs = mine.reduce((n, r) => n + r.runs, 0);
  const failed = mine.reduce((n, r) => n + r.failed, 0);
  const reported = mine.reduce((n, r) => n + r.reported, 0);
  const input = mine.reduce((n, r) => n + r.inputTokens, 0);
  const output = mine.reduce((n, r) => n + r.outputTokens, 0);
  const bars = h('div', { class: 'dash-runs__bars', role: 'img', 'aria-label': days.map((d) => m.dashboard_runs_day({ day: d, count: mine.find((r) => r.day === d)?.runs ?? 0 })).join(', ') },
    ...days.map((d) => {
      const row = mine.find((r) => r.day === d);
      const n = row?.runs ?? 0;
      // The weekday letter in the current language, as the clock times.
      const weekday = new Date(`${d}T12:00:00Z`).toLocaleDateString(getLocale(), { weekday: 'narrow', timeZone: 'UTC' });
      return h('div', { class: 'dash-runs__day', title: row?.failed ? m.dashboard_runs_day_failed({ day: d, count: n, failed: row.failed }) : m.dashboard_runs_day({ day: d, count: n }) },
        h('div', { class: 'dash-runs__col' },
          h('span', { class: 'dash-runs__bar', style: `height:${Math.round((n / busiest) * 100)}%` },
            row?.failed ? h('span', { class: 'dash-runs__failed', style: `height:${Math.round((row.failed / n) * 100)}%` }) : null)),
        h('span', { class: 'dash-runs__weekday', 'aria-hidden': 'true' }, weekday));
    }));
  const tokens = reported
    ? reported < runs
      ? m.dashboard_runs_tokens_partial({ input: formatTokens(input), output: formatTokens(output), reported, count: runs })
      : m.dashboard_runs_tokens({ input: formatTokens(input), output: formatTokens(output) })
    : runs ? m.dashboard_runs_no_tokens() : '';
  const period = runs ? (failed ? m.dashboard_runs_in_week_failed({ failed }) : m.dashboard_runs_in_week()) : m.dashboard_runs_none_in_week();
  return h('div', { class: 'dash-runs' },
    bars,
    h('div', { class: 'dash-runs__text' },
      h('b', {}, runs ? m.dashboard_runs_count({ count: runs }) : m.dashboard_runs_none()),
      h('span', {}, ` ${period}`),
      tokens ? h('span', { class: 'dash-runs__tokens' }, tokens) : null));
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${decimal(n / 1_000_000, 1, 1)}M`;
  if (n >= 1_000) return `${decimal(n / 1_000, 1, 1)}k`;
  return String(n);
}

/** What the scheduler does with each CLI right now: available, near its limit, held or degraded (System page). */
/** Each CLI's state for System's scheduling card; with `signIn`, a CLI that is not signed in signs in from its row. */
export function providerStates(states: ProviderStatus[], signIn?: SignIn): HTMLElement {
  const list = h('ul', { class: 'dash-list' });
  for (const [id, label] of PROVIDERS) {
    const s = states.find((x) => x.provider === id);
    if (!s) continue;
    if (s.cli === 'not_signed_in' || s.cli === 'not_installed' || s.cli === 'check_failed') {
      const signedOut = s.cli === 'not_signed_in';
      const state = cliState(s);
      list.appendChild(h('li', { 'data-provider': id },
        h('div', { style: 'flex:1' },
          h('div', {}, h('strong', {}, label), ' ', h('span', { class: 'kb-pill kb-pill--red' }, icon(signedOut ? 'bx-log-in-circle' : 'bx-error-circle'), state.text)),
          h('div', { class: 'dash-muted' }, state.note),
          s.cli === 'check_failed' && signIn && isSetupProvider(id) ? failedCheckControl(signIn.signIns, id, signIn.onSignedIn) : null,
          s.cli === 'not_installed' && signIn && isSetupProvider(id) ? installControl(signIn.signIns, id, signIn.onSignedIn) : null,
          signedOut && signIn && isSetupProvider(id) ? signInControl(signIn.signIns, id, { onSignedIn: signIn.onSignedIn, onCheckFailed: signIn.onSignedIn }) : null)));
      continue;
    }
    const state = s.paused
      ? h('span', { class: 'kb-pill kb-pill--red' }, icon('bx-pause-circle'), m.dashboard_cli_paused_by_hand())
      : s.held
      ? h('span', { class: 'kb-pill kb-pill--red' }, icon('bx-pause-circle'), m.dashboard_provider_held_until({ time: clock(s.held.until) }))
      : s.degraded
        ? h('span', { class: 'kb-pill kb-pill--yellow' }, icon('bx-error'), m.dashboard_provider_degraded_until({ time: clock(s.degraded.until) }))
        : s.softLimited
          ? h('span', { class: 'kb-pill kb-pill--yellow' }, icon('bx-tachometer'), m.dashboard_provider_near_limit())
          : h('span', { class: 'kb-pill kb-pill--green' }, icon('bx-check-circle'), m.dashboard_cli_available());
    const detail = s.paused
      ? m.dashboard_panel_paused_note()
      : s.held
      ? s.held.reason
      : s.degraded
        ? m.dashboard_provider_degraded_note({ count: s.degraded.failures })
        : s.waiting
          ? m.dashboard_provider_slots_waiting({ running: s.running, limit: s.limit, waiting: s.waiting })
          : m.dashboard_provider_slots({ running: s.running, limit: s.limit });
    const frugal = s.frugal ? (s.frugal.reason === 'small_plan' && s.frugal.plan ? m.dashboard_provider_frugal_plan({ plan: capitalize(s.frugal.plan) }) : m.dashboard_provider_frugal_burn()) : null;
    list.appendChild(h('li', {},
      h('div', { style: 'flex:1' },
        h('div', {}, h('strong', {}, label), ' ', state),
        h('div', { class: 'dash-muted' }, detail),
        frugal ? h('div', { class: 'dash-muted' }, frugal) : null)));
  }
  return list;
}

// ---------------------------------------------------------------- approvals, projects, team

function approvals(data: DashboardData, open: Open): HTMLElement {
  return h('ul', { class: 'dash-waiting' }, ...data.approvals.map((a) => {
    const row = h('button', { type: 'button', class: 'dash-waiting__item' },
      icon('bx-check-shield'),
      h('span', { class: 'dash-waiting__text' },
        h('strong', {}, a.title ?? m.dashboard_work_item()),
        h('span', {}, ...textAround((time) => m.dashboard_approval_asked({ phase: a.phase, project: a.projectName, time }), timeAgo(a.createdAt)))),
      h('span', { class: 'dash-waiting__go' }, m.dashboard_review()));
    row.addEventListener('click', () => open(a.projectId, a.workItemId));
    return h('li', {}, row);
  }));
}

const PROJECT_PARTS: Array<{ key: string; label: () => string; count: (p: DashboardData['projects'][number]) => number }> = [
  { key: 'done', label: m.dashboard_part_done, count: (p) => p.doneCount },
  { key: 'running', label: m.dashboard_part_running, count: (p) => p.runningCount },
  { key: 'waiting', label: m.dashboard_part_waiting, count: (p) => p.waitingApprovalCount },
  { key: 'blocked', label: m.dashboard_part_blocked, count: (p) => p.blockedCount },
  { key: 'todo', label: m.dashboard_part_todo, count: (p) => Math.max(0, p.total - p.doneCount - p.runningCount - p.waitingApprovalCount - p.blockedCount) },
];

interface ProjectCards {
  root: HTMLElement;
  /** Puts each project's codebase into its card once the repositories are read. */
  fill: (list: CodeStats[]) => void;
  fail: () => void;
}

/** A card per project: its work items, then its codebase (languages, stack, numbers, commits), which arrives later. */
function projects(data: DashboardData, open: Open): ProjectCards {
  if (!data.projects.length) return { root: h('p', { class: 'dash-empty' }, m.dashboard_no_projects()), fill: () => undefined, fail: () => undefined };
  const slots = new Map<string, { code: HTMLElement; since: HTMLElement }>();
  const root = h('div', { class: 'dash-projects' }, ...data.projects.map((p) => {
    const parts = PROJECT_PARTS.map((part) => ({ ...part, n: part.count(p) })).filter((part) => part.n > 0);
    const summary = parts.map((part) => `${part.n} ${part.label()}`).join(', ');
    const since = h('span', { 'data-time': '' });
    const code = h('p', { class: 'dash-code__loading' }, m.dashboard_code_loading());
    slots.set(p.id, { code, since });
    const card = h('article', { class: 'dash-project' },
      h('header', { class: 'dash-project__head' },
        h('button', { type: 'button', class: 'dash-project__open' }, p.name),
        h('span', { class: 'dash-project__meta' }, h('span', {}, m.dashboard_work_items({ count: p.total })), since)),
      h('div', { class: 'dash-project__bar', role: 'img', 'aria-label': summary || m.dashboard_no_work_items() },
        ...parts.map((part) => h('span', { class: `is-${part.key}`, style: `flex-grow:${part.n}` }))),
      h('div', { class: 'dash-project__legend' },
        ...(parts.length
          ? parts.map((part) => h('span', { class: `is-${part.key}` }, h('b', {}, String(part.n)), ` ${part.label()}`))
          : [h('span', { class: 'is-todo' }, m.dashboard_no_work_items_yet())])),
      code);
    // The whole card opens the board, as the name button does from the keyboard (its click bubbles here).
    card.addEventListener('click', () => open(p.id));
    return card;
  }));
  const body = (...children: Array<Node | null>) => h('div', { class: 'dash-code__body' }, ...children);
  return {
    root,
    fill: (list) => {
      for (const [id, slot] of slots) {
        const repo = list.find((c) => c.projectId === id)?.repo ?? null;
        slot.code.replaceWith(repo ? codebase(repo) : body(h('p', { class: 'dash-code__none' }, m.dashboard_code_no_repo())));
        if (repo?.firstCommitAt) slot.since.textContent = m.dashboard_code_since({ date: shortDate(new Date(repo.firstCommitAt)) });
      }
    },
    fail: () => {
      for (const slot of slots.values()) slot.code.replaceWith(body(h('p', { class: 'dash-code__none' }, m.dashboard_code_failed())));
    },
  };
}

function team(data: DashboardData, open: Open): HTMLElement {
  if (!data.agents.length) return h('p', { class: 'dash-empty' }, m.dashboard_no_agents());
  return h('ul', { class: 'dash-team' }, ...data.agents.map((a) => {
    const w = a.working;
    const doing = w && { title: w.title ?? m.dashboard_member_some_item(), phase: w.phase, project: w.projectName ?? m.dashboard_member_some_project() };
    const body = [
      renderAvatar({ id: a.id, name: a.name, avatarUrl: a.avatarUrl }, a.name, w ? 'agent-avatar-working' : ''),
      h('span', { class: 'dash-member__text' },
        h('strong', {}, a.name),
        h('span', { class: 'dash-member__role' }, specialistRole(a)),
        w && doing
          ? h('span', { class: 'dash-member__status is-working' }, w.role === 'reviewer' ? m.dashboard_member_reviewing(doing) : m.dashboard_member_working(doing))
          : h('span', { class: 'dash-member__status' }, a.active ? m.dashboard_member_idle() : m.dashboard_member_off())),
    ];
    if (!w) return h('li', {}, h('div', { class: `dash-member${a.active ? '' : ' is-inactive'}` }, ...body));
    const row = h('button', { type: 'button', class: 'dash-member is-working' }, ...body);
    row.addEventListener('click', () => open(w.projectId, w.workItemId));
    return h('li', {}, row);
  }));
}

// ---------------------------------------------------------------- recent activity

type Phrase = (n: number) => string;
const same = (text: () => string): Phrase => () => text();
/** One event reads as a sentence, several as a count ("Review submitted", "3 reviews submitted"). */
const counted = (text: (inputs: { count: number }) => string): Phrase => (count) => text({ count });

/** Event types in words. Anything not listed reads as its own name ("skill.paths_changed" → "Skill paths changed"). */
const EVENTS: Record<string, [string, Phrase]> = {
  'execution.started': ['bx-play-circle', counted(m.dashboard_event_execution_started)],
  'execution.finished': ['bx-check-circle', counted(m.dashboard_event_execution_finished)],
  'execution.handoff': ['bx-transfer', same(m.dashboard_event_execution_handoff)],
  'review.submitted': ['bx-search-alt', counted(m.dashboard_event_review_submitted)],
  'run.started': ['bx-rocket', same(m.dashboard_event_run_started)],
  'run.resumed': ['bx-play', same(m.dashboard_event_run_resumed)],
  'run.queued': ['bx-time-five', same(m.dashboard_event_run_queued)],
  'run.pulled_from_backlog': ['bx-task', same(m.dashboard_event_backlog_selected)],
  'backlog.selection_requested': ['bx-search-alt', same(m.dashboard_event_backlog_assessing)],
  'backlog.selection_decided': ['bx-note', same(m.dashboard_event_backlog_decided)],
  'run.phase_started': ['bx-right-arrow-circle', same(m.dashboard_event_run_phase_started)],
  'run.completed': ['bx-flag', same(m.dashboard_event_run_completed)],
  'run.blocked': ['bx-block', same(m.dashboard_event_run_blocked)],
  'run.failed': ['bx-error-circle', same(m.dashboard_event_run_failed)],
  'run.checkout_changed': ['bx-shield-x', same(m.dashboard_event_run_checkout_changed)],
  'run.checkout_unchecked': ['bx-shield-x', same(m.dashboard_event_run_checkout_unchecked)],
  'work_item.created': ['bx-plus-circle', counted(m.dashboard_event_work_item_created)],
  'work_item.updated': ['bx-edit-alt', same(m.dashboard_event_work_item_updated)],
  'work_item.state_changed': ['bx-transfer-alt', same(m.dashboard_event_work_item_state_changed)],
  'work_item.archived': ['bx-archive-in', same(m.dashboard_event_work_item_archived)],
  'work_item.restored': ['bx-undo', same(m.dashboard_event_work_item_restored)],
  'work_item.deleted': ['bx-trash', same(m.dashboard_event_work_item_deleted)],
  'artifact.frozen': ['bx-lock-alt', counted(m.dashboard_event_artifact_frozen)],
  'comment.posted': ['bx-comment', same(m.dashboard_event_comment_posted)],
  'approval.requested': ['bx-check-shield', same(m.dashboard_event_approval_requested)],
  'approval.decided': ['bx-badge-check', same(m.dashboard_event_approval_decided)],
  'skill.discovered': ['bx-extension', counted(m.dashboard_event_skill_discovered)],
  'skill.added': ['bx-extension', same(m.dashboard_event_skill_added)],
  'skill.trust_changed': ['bx-shield-quarter', same(m.dashboard_event_skill_trust_changed)],
  'agent.created': ['bx-bot', counted(m.dashboard_event_agent_created)],
  'agent.updated': ['bx-bot', same(m.dashboard_event_agent_updated)],
  'agent.deleted': ['bx-trash', same(m.dashboard_event_agent_deleted)],
  'project.registered': ['bx-folder-plus', same(m.dashboard_event_project_registered)],
  'project.board_settings_changed': ['bx-cog', same(m.dashboard_event_project_board_settings_changed)],
  'provider.quota_observed': ['bx-tachometer', same(m.dashboard_event_provider_quota_observed)],
  'provider.held': ['bx-pause-circle', same(m.dashboard_event_provider_held)],
  'provider.released': ['bx-play-circle', same(m.dashboard_event_provider_released)],
  'provider.degraded': ['bx-error', same(m.dashboard_event_provider_degraded)],
  'provider.paused': ['bx-pause', same(m.dashboard_event_provider_paused)],
  'provider.recovered': ['bx-check', same(m.dashboard_event_provider_recovered)],
  'system.backup_created': ['bx-data', counted(m.dashboard_event_system_backup_created)],
  'system.integrity_failed': ['bx-error-circle', same(m.dashboard_event_system_integrity_failed)],
  'knowledge.revised': ['bx-book-content', same(m.dashboard_event_knowledge_revised)],
  'knowledge.devlog_failed': ['bx-error-circle', same(m.dashboard_event_knowledge_devlog_failed)],
  'worktree.created': ['bx-git-branch', same(m.dashboard_event_worktree_created)],
  'worktree.git_pointer_restored': ['bx-shield-x', same(m.dashboard_event_worktree_git_pointer_restored)],
  'chat.message_posted': ['bx-message-rounded-dots', counted(m.dashboard_event_chat_message_posted)],
  'chat.message_completed': ['bx-message-rounded-check', counted(m.dashboard_event_chat_message_completed)],
  'chat.proposal_created': ['bx-bulb', same(m.dashboard_event_chat_proposal_created)],
  'chat.task_updated': ['bx-task', same(m.dashboard_event_chat_task_updated)],
  'chat.conversation_deleted': ['bx-trash', same(m.dashboard_event_chat_conversation_deleted)],
  'chat.message_waiting': ['bx-time-five', same(m.dashboard_event_chat_message_waiting)],
  'chat.message_resumed': ['bx-play', same(m.dashboard_event_chat_message_resumed)],
  'notice.posted': ['bx-bell', same(m.dashboard_event_notice_posted)],
};

const FAMILY_ICONS: Record<string, string> = {
  run: 'bx-rocket', execution: 'bx-bot', work_item: 'bx-task', skill: 'bx-extension', agent: 'bx-bot', project: 'bx-folder',
  provider: 'bx-chip', system: 'bx-server', knowledge: 'bx-book-content', worktree: 'bx-git-branch', chat: 'bx-message-rounded-dots',
  sentry: 'bx-bug', review: 'bx-search-alt', comment: 'bx-comment',
};

function describeEvent(type: string, n: number): { icon: string; text: string } {
  const known = EVENTS[type];
  if (known) return { icon: known[0], text: known[1](n) };
  const [family = ''] = type.split('.');
  const text = capitalize(type.replace(/\./g, ' ').replace(/_/g, ' '));
  return { icon: FAMILY_ICONS[family] ?? 'bx-radio-circle', text: n > 1 ? m.dashboard_event_times({ text, count: n }) : text };
}

type Recent = DashboardData['recent'][number];

/** Neighbouring events that say the same thing (type, project, work item, actor) read as one line. */
export function groupRecent(recent: Recent[]): Array<{ event: Recent; count: number }> {
  const groups: Array<{ event: Recent; count: number }> = [];
  const key = (e: Recent) => [e.type, e.projectName, e.workItemTitle, e.actor].join('\u0000');
  for (const e of recent) {
    const last = groups.at(-1);
    if (last && key(last.event) === key(e)) last.count += 1;
    else groups.push({ event: e, count: 1 });
  }
  return groups;
}

function activity(data: DashboardData): HTMLElement {
  const groups = groupRecent(data.recent).slice(0, 12);
  if (!groups.length) return h('p', { class: 'dash-empty' }, m.dashboard_no_activity());
  const agents = new Map(data.agents.map((a) => [a.name, a]));
  return h('ol', { class: 'dash-timeline' }, ...groups.map(({ event: e, count }) => {
    const { icon: name, text } = describeEvent(e.type, count);
    const agent = agents.get(e.actor);
    const actor = e.actor === 'user'
      ? h('span', {}, m.dashboard_you())
      : agent ? h('span', { class: 'dash-event__actor' }, renderAvatar({ id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl }, agent.name), agent.name) : null;
    return h('li', { class: 'dash-event' },
      h('span', { class: 'dash-event__icon' }, icon(name)),
      h('div', { class: 'dash-event__body' },
        h('p', { class: 'dash-event__text' }, text, e.workItemTitle ? h('span', { class: 'dash-event__item' }, ` ${m.dashboard_quoted({ title: e.workItemTitle })}`) : null),
        h('p', { class: 'dash-event__meta' }, actor, e.projectName ? h('span', {}, e.projectName) : null, timeAgo(e.createdAt))));
  }));
}

// ---------------------------------------------------------------- codebase

type Repo = NonNullable<CodeStats['repo']>;

/** The language bar names this many languages; the rest, and any under 1%, read as "Other". */
const MAX_LANGUAGES = 6;
/** Weeks in the commit grid, Monday to Sunday each, the current week last. */
const ACTIVITY_WEEKS = 26;
const RECENT_DAYS = 30;
const HEX = /^#[0-9a-f]{6}$/i;

const count = (n: number) => new Intl.NumberFormat(getLocale()).format(n);
/** Up to 9 999 in full ("1 241"), then short ("98.7k"), as the token counts on the CLI cards. */
const figure = (n: number) => (n < 10_000 ? count(n) : formatTokens(n));
/** One decimal always, as GitHub's language list ("9.0%" beside "80.9%"). */
const percent = (share: number) => `${decimal(Math.round(share * 10) / 10, 1, 1)}%`;
const shortDate = (date: Date) => date.toLocaleDateString(getLocale(), { year: 'numeric', month: 'short', day: 'numeric' });
/** A calendar day in local time, as git prints committer days (%cs). */
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export interface LanguageShare {
  name: string;
  /** null for "Other". */
  color: string | null;
  share: number;
}

/** Each language's share of the code by size, largest first, with the small ones folded into "Other". */
export function languageShares(languages: Repo['languages']): LanguageShare[] {
  const total = languages.reduce((n, l) => n + l.bytes, 0);
  if (!total) return [];
  const shown = languages.filter((l) => l.bytes / total >= 0.01).slice(0, MAX_LANGUAGES);
  const rest = total - shown.reduce((n, l) => n + l.bytes, 0);
  const list: LanguageShare[] = shown.map((l) => ({ name: l.name, color: HEX.test(l.color) ? l.color : null, share: (l.bytes / total) * 100 }));
  if (rest > 0) list.push({ name: m.dashboard_code_other(), color: null, share: (rest / total) * 100 });
  return list;
}

/** The commit grid: a column per week, Monday first; days after today are null. */
export function activityWeeks(activity: Repo['activity'], now = new Date()): Array<Array<{ day: Date; count: number } | null>> {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(today);
  start.setDate(today.getDate() - ((today.getDay() + 6) % 7) - (ACTIVITY_WEEKS - 1) * 7);
  return [...Array(ACTIVITY_WEEKS)].map((_, week) => [...Array(7)].map((_, weekday) => {
    const day = new Date(start);
    day.setDate(start.getDate() + week * 7 + weekday);
    return day > today ? null : { day, count: activity[dayKey(day)] ?? 0 };
  }));
}

/** A project card's codebase part: languages, stack, big numbers and the commit grid. */
function codebase(r: Repo): HTMLElement {
  return h('div', { class: 'dash-code__body' },
    languageBar(languageShares(r.languages)),
    r.stack.length ? h('ul', { class: 'dash-code__stack', 'aria-label': m.dashboard_code_stack_label() }, ...r.stack.map((name) => h('li', {}, name))) : null,
    figures(r),
    heatmap(r));
}

/** GitHub's language bar: a segment per language in its colour, then the names with their shares. */
function languageBar(shares: LanguageShare[]): HTMLElement {
  if (!shares.length) return h('p', { class: 'dash-code__none' }, m.dashboard_code_no_languages());
  const paint = (l: LanguageShare) => (l.color ? `background:${l.color}` : '');
  const other = (l: LanguageShare) => (l.color ? '' : 'is-other');
  return h('div', { class: 'dash-lang' },
    h('div', { class: 'dash-lang__bar', role: 'img', 'aria-label': m.dashboard_code_languages_label({ list: shares.map((l) => `${l.name} ${percent(l.share)}`).join(', ') }) },
      ...shares.map((l) => h('span', { class: other(l), style: `flex-grow:${l.share};${paint(l)}`, title: `${l.name} ${percent(l.share)}` }))),
    h('ul', { class: 'dash-lang__legend', 'aria-hidden': 'true' },
      ...shares.map((l) => h('li', {},
        h('span', { class: `dash-lang__dot ${other(l)}`.trim(), style: paint(l) }),
        h('b', {}, l.name),
        h('span', { class: 'dash-lang__pct' }, percent(l.share))))));
}

/** Big numbers: lines, files, commits, and the AI team's share of the commits (or the branches when it made none). */
function figures(r: Repo): HTMLElement {
  const tile = (value: string, label: string) => h('div', { class: 'dash-figure' }, h('b', {}, value), h('span', {}, label));
  return h('div', { class: 'dash-code__figures' },
    r.lines === null ? null : tile(figure(r.lines), m.dashboard_code_figure_lines({ count: r.lines })),
    tile(figure(r.files), m.dashboard_code_figure_files({ count: r.files })),
    tile(figure(r.commits), m.dashboard_code_figure_commits({ count: r.commits })),
    r.aiCommits && r.commits
      ? tile(percent((r.aiCommits / r.commits) * 100), m.dashboard_code_figure_ai())
      : tile(figure(r.branches), m.dashboard_code_figure_branches({ count: r.branches })));
}

/** Commits per day over the last 26 weeks, GitHub's contribution grid in the accent colour, with the last 30 days in words. */
function heatmap(r: Repo): HTMLElement {
  const weeks = activityWeeks(r.activity);
  const days = weeks.flat().filter((d): d is { day: Date; count: number } => d !== null);
  const busiest = Math.max(1, ...days.map((d) => d.count));
  const level = (n: number) => (n ? Math.min(4, Math.ceil((n / busiest) * 4)) : 0);
  const since = dayKey(new Date(Date.now() - (RECENT_DAYS - 1) * 86_400_000));
  const recent = days.filter((d) => dayKey(d.day) >= since).reduce((n, d) => n + d.count, 0);
  const grid = h('div', { class: 'dash-heat__grid', role: 'img', 'aria-label': m.dashboard_code_activity_label({ weeks: ACTIVITY_WEEKS }) },
    ...weeks.flat().map((d) => (d
      ? h('span', { 'data-level': level(d.count), title: m.dashboard_code_day_commits({ day: shortDate(d.day), count: d.count }) })
      : h('span', { class: 'is-future' }))));
  const scale = h('span', { class: 'dash-heat__scale', 'aria-hidden': 'true' },
    m.dashboard_code_less(), ...[0, 1, 2, 3, 4].map((n) => h('span', { 'data-level': n })), m.dashboard_code_more());
  // A grid without a single commit says nothing the sentence does not; only the words stay.
  const any = days.some((d) => d.count > 0);
  // The grid moves with the calendar; visual tests mask it ([data-volatile]).
  return h('div', { class: 'dash-heat', 'data-volatile': '' },
    any ? grid : null,
    h('div', { class: 'dash-heat__text' },
      h('b', {}, recent ? m.dashboard_code_recent({ count: recent }) : m.dashboard_code_quiet()),
      r.lastCommitAt ? h('span', {}, ...textAround((time) => m.dashboard_code_last_commit({ time }), timeAgo(r.lastCommitAt))) : null,
      any ? scale : null));
}
