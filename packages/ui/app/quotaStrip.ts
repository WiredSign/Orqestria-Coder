/**
 * Topbar summary of the CLIs the active agents run on: one chip per CLI, with a ring for its
 * tightest usage window that has not reset yet and a colour for what the scheduler does with it
 * (available, near its limit, held, degraded). Figures are only what the CLIs reported
 * (MASTER-PRD "CLI and quotas"); a CLI that reported nothing shows "?". A chip opens the models,
 * agents, process slots and every reported window with its reset; a CLI that is not signed in says
 * so on its chip, and its panel signs it in (cliSignIn.ts). A CLI that can run is paused by hand from
 * its panel, held like a quota hold until a person resumes it with play.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { DashboardData, ProviderStatus } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { failedCheckControl, installControl, isSetupProvider, signInControl, type CliSignIns } from './cliSignIn';
import { holdReason, limitName, relativeTime } from './dashboard';

const PROVIDERS: ReadonlyArray<{ id: string; label: string; short: string }> = [
  { id: 'claude-code', label: 'Claude Code', short: 'Claude' },
  { id: 'codex', label: 'Codex CLI', short: 'Codex' },
  { id: 'antigravity', label: 'Antigravity', short: 'Antigravity' },
];

/** off: not installed or not signed in, so nothing runs on it. */
export type QuotaLevel = 'ok' | 'soft' | 'held' | 'degraded' | 'unknown' | 'off';

export interface QuotaWindow {
  window: string;
  usedPercent: number | null;
  resetsAt: string | null;
  source: string;
  observedAt: string;
  /** The reset time has passed: the figure no longer says anything about the current usage. */
  expired: boolean;
}

export interface ProviderSummary {
  provider: string;
  label: string;
  short: string;
  models: string[];
  /** Some of the agents run on the CLI's own default model (no model of their own). */
  defaultModel: boolean;
  agents: string[];
  portraits: Pick<DashboardData['agents'][number], 'id' | 'name' | 'avatarUrl'>[];
  windows: QuotaWindow[];
  /** The live window with the highest reported usage. */
  peak: QuotaWindow | null;
  level: QuotaLevel;
  status: ProviderStatus | null;
}

/**
 * The CLIs the active agents run on that the person has a subscription for; with `all`, every CLI,
 * those no active agent uses and those without a subscription too (the dashboard).
 */
export function summarizeProviders(data: DashboardData, now = Date.now(), options: { all?: boolean } = {}): ProviderSummary[] {
  const summaries: ProviderSummary[] = [];
  for (const p of PROVIDERS) {
    const agents = data.agents.filter((a) => a.active && a.provider === p.id);
    const status = data.providers?.find((s) => s.provider === p.id) ?? null;
    if (!options.all && (!agents.length || status?.subscribed === false)) continue;
    const windows: QuotaWindow[] = data.quota.filter((q) => q.provider === p.id).map((q) => ({
      window: q.window,
      usedPercent: q.usedPercent ?? null,
      resetsAt: q.resetsAt ?? null,
      source: q.source,
      observedAt: q.observedAt,
      expired: q.resetsAt ? Date.parse(q.resetsAt) <= now : false,
    }));
    const peak = windows
      .filter((w) => !w.expired && w.usedPercent !== null)
      .reduce<QuotaWindow | null>((best, w) => (!best || w.usedPercent! > best.usedPercent! ? w : best), null);
    const off = status?.cli === 'not_installed' || status?.cli === 'not_signed_in' || status?.cli === 'check_failed';
    const level: QuotaLevel = off ? 'off' : status?.paused || status?.held ? 'held' : status?.degraded ? 'degraded' : status?.softLimited ? 'soft' : peak ? 'ok' : 'unknown';
    summaries.push({
      provider: p.id,
      label: p.label,
      short: p.short,
      models: [...new Set(agents.map((a) => a.preferredModel).filter((m): m is string => !!m))],
      defaultModel: agents.some((a) => !a.preferredModel),
      agents: agents.map((a) => a.name),
      portraits: agents.map(({ id, name, avatarUrl }) => ({ id, name, avatarUrl })),
      windows: [...windows.filter((w) => !w.expired), ...windows.filter((w) => w.expired)],
      peak,
      level,
      status,
    });
  }
  return summaries;
}

/** "in 1 h 20 min" until a reset, rounded down to the two largest units; "reset" once it passed. */
export function formatUntil(iso: string, now = Date.now()): string {
  const minutes = Math.ceil((Date.parse(iso) - now) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes <= 0) return m.dashboard_until_reset();
  if (minutes < 60) return m.dashboard_until_minutes({ minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? m.dashboard_until_hours_minutes({ hours, minutes: minutes % 60 }) : m.dashboard_until_hours({ hours });
  const days = Math.floor(hours / 24);
  return hours % 24 ? m.dashboard_until_days_hours({ days, hours: hours % 24 }) : m.dashboard_until_days({ days });
}

/** Use the same localized limit names as the dashboard. */
export function windowLabel(window: string): string {
  return limitName(window);
}

const percent = (w: QuotaWindow) => `${Math.round(w.usedPercent!)}%`;
const clock = (iso: string) => new Date(iso).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' });

function levelText(s: ProviderSummary): string {
  if (s.status?.cli === 'check_failed') return m.setup_auth_check_failed();
  if (s.level === 'off') return s.status?.cli === 'not_installed' ? m.dashboard_level_not_installed() : m.dashboard_level_not_signed_in();
  if (s.status?.paused) return m.dashboard_level_paused();
  if (s.level === 'held') return m.dashboard_level_held({ time: clock(s.status!.held!.until) });
  if (s.level === 'degraded') return m.dashboard_level_degraded({ time: clock(s.status!.degraded!.until) });
  if (s.level === 'soft') return m.dashboard_level_soft();
  return s.level === 'ok' ? m.dashboard_level_available() : m.dashboard_level_unknown();
}

function chipLabel(s: ProviderSummary): string {
  if (s.level === 'off') return `${s.label}: ${levelText(s)}`;
  const usage = s.peak ? m.dashboard_chip_usage({ percent: percent(s.peak), window: windowLabel(s.peak.window) }) : m.dashboard_chip_no_usage();
  return `${s.label}: ${usage}${s.level === 'ok' || s.level === 'unknown' ? '' : `, ${levelText(s)}`}`;
}

const SVG = 'http://www.w3.org/2000/svg';
const RADIUS = 7.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}

function ring(s: ProviderSummary): SVGSVGElement {
  const root = svg('svg', { class: 'quota-ring', viewBox: '0 0 20 20', width: '20', height: '20', 'aria-hidden': 'true' });
  root.append(svg('circle', { class: 'quota-ring__track', cx: '10', cy: '10', r: String(RADIUS) }));
  if (s.peak) {
    const share = Math.min(Math.max(s.peak.usedPercent!, 0), 100) / 100;
    root.append(svg('circle', {
      class: 'quota-ring__value', cx: '10', cy: '10', r: String(RADIUS), transform: 'rotate(-90 10 10)',
      'stroke-dasharray': `${(CIRCUMFERENCE * share).toFixed(2)} ${CIRCUMFERENCE.toFixed(2)}`,
    }));
  }
  return root;
}

let stripCounter = 0;

export interface QuotaStripOptions {
  now?: () => number;
  onOpenDashboard?: () => void;
  onRefresh?: (provider: string) => void | Promise<void>;
  /** Signs in a CLI that is not signed in, from its panel; without it the panel only says so. */
  signIns?: CliSignIns;
  /** A CLI was signed in from the panel: the figures are read again. */
  onSignedIn?: () => void;
  /** Pauses a CLI by hand, or resumes it; the figures are read again after. Without it the panel offers no pause. */
  onPause?: (provider: string, paused: boolean) => void | Promise<void>;
}

export class QuotaStrip {
  readonly el: HTMLElement;
  private readonly chips: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly panelId = `quota-panel-${++stripCounter}`;
  private readonly now: () => number;
  private readonly onOpenDashboard: (() => void) | undefined;
  private readonly onRefresh: ((provider: string) => void | Promise<void>) | undefined;
  private readonly signIns: CliSignIns | undefined;
  private readonly onSignedIn: (() => void) | undefined;
  private readonly onPause: ((provider: string, paused: boolean) => void | Promise<void>) | undefined;
  private readonly pausing = new Set<string>();
  private readonly refreshing = new Set<string>();
  private summaries: ProviderSummary[] = [];
  private openProvider: string | null = null;
  private expandedAgents = false;
  private readonly onDocumentPointer = (ev: Event) => {
    if (!this.el.contains(ev.target as Node)) this.close(false);
  };
  // On the document: a mouse click does not focus a button in Safari, so focus may be anywhere.
  private readonly onDocumentKey = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    this.close(this.el.contains(document.activeElement));
  };

  constructor(options: QuotaStripOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onOpenDashboard = options.onOpenDashboard;
    this.onRefresh = options.onRefresh;
    this.signIns = options.signIns;
    this.onSignedIn = options.onSignedIn;
    this.onPause = options.onPause;
    this.chips = h('div', { class: 'quota-strip__chips' });
    this.panel = h('div', { class: 'quota-panel', id: this.panelId, hidden: true });
    this.el = h('div', { class: 'quota-strip', role: 'group', 'aria-label': m.dashboard_strip_label(), hidden: true }, this.chips, this.panel);
  }

  update(data: DashboardData): void {
    this.summaries = summarizeProviders(data, this.now());
    if (this.openProvider && !this.summaries.some((s) => s.provider === this.openProvider)) this.close(false);
    this.el.hidden = !this.summaries.length;
    this.render();
  }

  close(returnFocus = true): void {
    const provider = this.openProvider;
    if (!provider) return;
    this.openProvider = null;
    this.expandedAgents = false;
    this.panel.hidden = true;
    document.removeEventListener('pointerdown', this.onDocumentPointer);
    document.removeEventListener('keydown', this.onDocumentKey);
    for (const chip of this.chipButtons()) chip.setAttribute('aria-expanded', 'false');
    if (returnFocus) this.chipButtons().find((c) => c.dataset.provider === provider)?.focus();
  }

  private open(provider: string): void {
    if (!this.openProvider) {
      document.addEventListener('pointerdown', this.onDocumentPointer);
      document.addEventListener('keydown', this.onDocumentKey);
    }
    if (this.openProvider !== provider) this.expandedAgents = false;
    this.openProvider = provider;
    for (const chip of this.chipButtons()) chip.setAttribute('aria-expanded', String(chip.dataset.provider === provider));
    this.renderPanel();
  }

  private chipButtons(): HTMLButtonElement[] {
    return [...this.chips.querySelectorAll<HTMLButtonElement>('.quota-chip')];
  }

  private render(): void {
    // A refresh rebuilds the chips; keep the keyboard focus on the chip that had it.
    const focused = this.chipButtons().find((c) => c === document.activeElement)?.dataset.provider;
    this.chips.replaceChildren(...this.summaries.map((s) => {
      const chip = h('button', {
        type: 'button', class: 'quota-chip', 'data-provider': s.provider, 'data-level': s.level,
        'aria-label': chipLabel(s), 'aria-expanded': String(s.provider === this.openProvider), 'aria-controls': this.panelId,
      }, ring(s), h('span', { class: 'quota-chip__name' }, s.short), h('span', { class: 'quota-chip__value' }, s.level === 'off' ? icon('bx-error-circle') : s.peak ? percent(s.peak) : '?'));
      chip.addEventListener('click', () => (this.openProvider === s.provider ? this.close() : this.open(s.provider)));
      return chip;
    }));
    if (focused) this.chipButtons().find((c) => c.dataset.provider === focused)?.focus();
    this.renderPanel();
  }

  private renderPanel(): void {
    const open = this.summaries.find((s) => s.provider === this.openProvider);
    this.panel.hidden = !open;
    if (!open) return;
    this.panel.dataset.level = open.level;
    this.panel.replaceChildren(...this.details(open));
  }

  private details(s: ProviderSummary): Node[] {
    const now = this.now();
    const st = s.status;
    const slots = st
      ? st.waiting ? m.dashboard_panel_slots_waiting({ running: st.running, limit: st.limit, waiting: st.waiting }) : m.dashboard_panel_slots({ running: st.running, limit: st.limit })
      : null;
    const nodes: Node[] = [
      h('div', { class: 'quota-panel__head' }, h('strong', {}, s.label), h('span', { class: 'quota-panel__status' }, this.pauseButton(s) ?? '', h('span', { class: 'quota-panel__level', 'data-level': s.level }, levelText(s)))),
      h('div', { class: 'quota-panel__meta' }, [[...s.models, ...(s.defaultModel ? [m.dashboard_panel_default_model()] : [])].join(', ') || m.dashboard_panel_default_model(), slots].filter(Boolean).join(' · ')),
    ];
    nodes.push(this.agentPortraits(s));
    if (s.level === 'off') {
      const signedOut = s.status?.cli === 'not_signed_in';
      nodes.push(h('p', { class: 'quota-panel__note' }, s.status?.cli === 'check_failed' ? m.setup_auth_check_failed_note() : signedOut ? m.dashboard_cli_sign_in_note() : m.dashboard_cli_install_note()));
      if (signedOut && this.signIns && isSetupProvider(s.provider)) nodes.push(signInControl(this.signIns, s.provider, { onSignedIn: () => this.onSignedIn?.(), onCheckFailed: () => this.onSignedIn?.() }));
      if (s.status?.cli === 'check_failed' && this.signIns && isSetupProvider(s.provider)) nodes.push(failedCheckControl(this.signIns, s.provider, () => this.onSignedIn?.()));
      if (s.status?.cli === 'not_installed' && this.signIns && isSetupProvider(s.provider)) nodes.push(installControl(this.signIns, s.provider, () => this.onSignedIn?.()));
    } else if (s.status?.paused) nodes.push(h('p', { class: 'quota-panel__note' }, m.dashboard_panel_paused_note()));
    else if (s.status?.held) nodes.push(h('p', { class: 'quota-panel__note' }, holdReason(s.status.held.reason)));
    if (!s.windows.length && s.level !== 'off') {
      nodes.push(h('p', { class: 'quota-panel__note' }, m.dashboard_panel_not_reported()));
    }
    for (const w of s.windows) {
      const reset = w.expired ? m.dashboard_panel_expired() : w.resetsAt ? m.dashboard_panel_resets({ when: formatUntil(w.resetsAt, now) }) : '';
      const used = w.usedPercent === null ? m.dashboard_limit_unknown() : percent(w);
      const share = w.usedPercent === null || w.expired ? 0 : Math.min(Math.max(w.usedPercent, 0), 100);
      // The window that sets the chip gets the chip's colour; the others stay neutral.
      nodes.push(h('div', { class: `quota-window${w === s.peak ? ' is-peak' : ''}${w.expired ? ' is-expired' : ''}` },
        h('div', { class: 'quota-window__row' },
          h('span', {}, windowLabel(w.window)),
          h('span', {}, h('b', {}, used), reset ? ` · ${reset}` : '')),
        h('div', { class: 'quota-window__bar' }, h('span', { style: `width:${share}%` }))));
    }
    const latest = s.windows.reduce<QuotaWindow | null>((a, w) => (!a || Date.parse(w.observedAt) > Date.parse(a.observedAt) ? w : a), null);
    const sourceText = latest ? `${m.dashboard_panel_quota_report({ provider: s.label })}, ${relativeTime(latest.observedAt, now)}` : '';
    const left = h('span', { class: 'quota-panel__source' }, sourceText);
    if (this.onRefresh) {
      const busy = this.refreshing.has(s.provider);
      const refresh = h('button', {
        type: 'button',
        class: 'quota-panel__refresh',
        ...(busy ? { disabled: true, 'aria-busy': 'true' } : {}),
      }, busy ? m.dashboard_panel_refreshing() : m.dashboard_panel_refresh());
      refresh.addEventListener('click', () => void this.refresh(s.provider));
      if (sourceText) left.append(' · ');
      left.append(refresh);
    }
    const footer = h('div', { class: 'quota-panel__foot' }, sourceText || this.onRefresh ? left : '');
    if (this.onOpenDashboard) {
      const link = h('button', { type: 'button', class: 'quota-panel__link' }, m.dashboard_panel_link());
      link.addEventListener('click', () => {
        this.close(false);
        this.onOpenDashboard?.();
      });
      footer.appendChild(link);
    }
    nodes.push(footer);
    return nodes;
  }

  /** Pause for a CLI that can run, play for one paused by hand; none for a CLI that cannot run at all. */
  private pauseButton(s: ProviderSummary): HTMLButtonElement | null {
    if (!this.onPause || !s.status || s.level === 'off') return null;
    const paused = s.status.paused === true;
    const label = paused ? m.dashboard_panel_resume({ provider: s.label }) : m.dashboard_panel_pause({ provider: s.label });
    const busy = this.pausing.has(s.provider);
    const button = h('button', {
      type: 'button', class: 'quota-panel__pause', 'aria-label': label, title: label, 'aria-pressed': String(paused),
      ...(busy ? { disabled: true, 'aria-busy': 'true' } : {}),
    }, icon(paused ? 'bx-play' : 'bx-pause'));
    button.addEventListener('click', () => void this.togglePause(s.provider, !paused));
    return button;
  }

  private async togglePause(provider: string, paused: boolean): Promise<void> {
    if (!this.onPause || this.pausing.has(provider)) return;
    this.pausing.add(provider);
    this.renderPanel();
    try {
      await this.onPause(provider, paused);
    } finally {
      this.pausing.delete(provider);
      this.renderPanel();
    }
  }

  private agentPortraits(s: ProviderSummary): HTMLElement {
    const row = h('div', { class: 'quota-panel__agents' });
    const remaining = s.portraits.length - 10;
    const more = remaining > 0 ? h('button', {
      type: 'button', class: 'quota-panel__agents-more',
    }) : null;
    const render = () => {
      row.classList.toggle('is-expanded', this.expandedAgents);
      const faces = s.portraits.slice(0, this.expandedAgents ? undefined : 10).map((agent) => {
        const face = renderAvatar(agent, agent.name);
        face.setAttribute('role', 'img');
        face.setAttribute('aria-label', agent.name);
        return face;
      });
      row.replaceChildren(...faces);
      if (more) {
        const label = this.expandedAgents ? m.dashboard_panel_agents_collapse() : m.dashboard_panel_agents_expand({ count: remaining });
        more.textContent = this.expandedAgents ? '−' : `+${new Intl.NumberFormat(getLocale()).format(remaining)}`;
        more.title = label;
        more.setAttribute('aria-label', label);
        more.setAttribute('aria-expanded', String(this.expandedAgents));
        row.append(more);
      }
    };
    more?.addEventListener('click', () => {
      this.expandedAgents = !this.expandedAgents;
      render();
      more.focus({ preventScroll: true });
    });
    render();
    return row;
  }

  private async refresh(provider: string): Promise<void> {
    if (!this.onRefresh || this.refreshing.has(provider)) return;
    this.refreshing.add(provider);
    this.renderPanel();
    try {
      await this.onRefresh(provider);
    } finally {
      this.refreshing.delete(provider);
      this.renderPanel();
    }
  }
}
