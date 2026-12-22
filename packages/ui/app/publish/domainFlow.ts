/**
 * Connecting a domain the person already has (Task 9, design §9.5, spec §4.2) at
 * `#/publish/domains/new/<targetId>` and, once the domain is added, `#/publish/domains/<bindingId>/setup`.
 * One decision per screen, in the wizard's manner: a line icon, the title (the focus goes there on every
 * new screen), one grey sentence, Back on the left and one blue primary on the right, which Return takes
 * (never on a button, a link or a plan: a plan is approved with a click, Ruling 90). The slide honours
 * reduced motion (publish.css).
 *
 * 1. **The name.** The field takes a pasted address; the server normalizes it. A refusal is said under
 *    the field in the server's words and the input stays (Ruling 4); a name whose nameservers could not
 *    be asked offers Check Again there.
 * 2. **What Orqestria found**: where it is registered (or Not known), whose DNS serves it, its web
 *    records now, and its email records as lines that stay as they are (Review Focus 1): never a
 *    control. An apex asks which address visitors see (M2-5); the choice is sent before the connect plan
 *    is made (Make Primary turns `wwwMode` at once while nothing is at the provider yet).
 * 3. **The connect plan** (renderPlanSummary), approved and started; the run view follows.
 * 4. **The records.** On Vercel DNS, the records plan with its DNS table. Elsewhere the guide: one
 *    record per screen (the ownership TXT first) with its Type, Name, Value and TTL to copy, the DNS host,
 *    the value a `replace` replaces, and **I've Set It, Check**, which asks the server to check and shows
 *    that record's result. **View the Whole DNS Plan…** opens the whole table before the first record.
 * 5. **Waiting**: Domain set correctly · Visible on the internet · HTTPS ready, each with its own state,
 *    updated in place on `domain.binding_changed`, and Check Again. It can be closed: the watch goes on.
 *
 * The server holds the domain: each screen comes from its answer (`decide`), and an event reads it again.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type ServerEvent } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import { copyField } from './copyField';
import { mailAliasOfApex, renderDnsTable } from './dnsTable';
import { renderPlanSummary } from './planSummary';
import { attachStateText, dnsStateText, editsPublishSetup, httpsProblemText, mailOnApexText, reasonText, tlsStateText, type DomainTone } from './texts';
import type { DeploymentPlan, DnsAction, DnsChange, DomainBindingView, WwwMode } from './types';

export interface DomainFlowDeps {
  client: OrqestriaClient;
  go: (hash: string) => void;
}

type Step = 'name' | 'looking' | 'could_not_check' | 'found' | 'connect' | 'records' | 'redirect' | 'guide' | 'table' | 'waiting' | 'busy' | 'gone';
type Motion = 'fwd' | 'back' | 'none';
interface Button { label: string; onClick: () => void; disabled?: boolean }
interface Screen {
  glyph: string;
  title: string;
  sentence: string;
  body: Node[];
  primary?: Button | null;
  secondary?: Button | null;
  /** Back on the left; hidden when there is nowhere to go back to. */
  back?: (() => void) | null;
  /** A quiet Close: the screen may be left, and nothing stops (the watch goes on). */
  close?: boolean;
}
/**
 * A record as the server's last check judged it, for the guide's result line: `unwanted` is a `wrong` with the
 * wanted value there and an old one beside it (the values to remove), `wrong` one with other values only.
 */
type RecordResult = { state: 'ok' | 'propagating' | 'missing' | 'could_not_check' } | { state: 'wrong' | 'unwanted' | 'partial'; values: string };

/** The screens that follow the server: an event that changes what they should be moves on by itself. */
const FOLLOWS: ReadonlySet<Step> = new Set<Step>(['looking', 'could_not_check', 'busy', 'gone']);
/** An event's burst is read once. */
const RELOAD_MS = 200;
/** After I've Set It, Check: the binding is read again this often, this many times, until the check ran. */
const CHECK_POLL_MS = 1500;
const CHECK_POLLS = 6;

const errorText = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : String(error));
const reasonOf = (error: unknown): unknown =>
  error instanceof ApiError && typeof error.details === 'object' && error.details !== null ? (error.details as { reason?: unknown }).reason : undefined;
const nameKey = (name: string): string => {
  const bare = name.trim().toLowerCase().replace(/\.$/, '');
  return bare === '' ? '@' : bare;
};

/** The host in what was typed or pasted, as far as the page can tell (the server normalizes it for real): no scheme, path, port or trailing dot, lower case. */
function hostOfTyped(typed: string): string {
  const host = typed.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0] ?? '';
  return host.replace(/:\d*$/, '').replace(/\.$/, '').toLowerCase();
}

/** The names a binding answers to when typed: its host, its name to show, and an apex's www. */
function namesOf(binding: DomainBindingView): Set<string> {
  const names = new Set([binding.host, binding.name.toLowerCase()]);
  if (binding.kind === 'apex') for (const name of [...names]) names.add(`www.${name}`);
  return names;
}

/** The route of a domain's setup. */
const setupHash = (bindingId: string): string => `#/publish/domains/${encodeURIComponent(bindingId)}/setup`;

/** The guide's records: every change but those already as they should be, the ownership TXT first (the server's order). */
export const guideLines = (binding: DomainBindingView): DnsChange[] => binding.changes.filter((change) => change.action !== 'keep');

/**
 * What the server's last check said of one record line (Review Focus 3): its own judgement, which the page
 * only words. A `wrong` record that also holds values that are not wanted (an old A left beside the new
 * one) names those; one with other values only names what its nameservers answer.
 */
export function recordResult(line: DnsChange, binding: DomainBindingView): RecordResult {
  if (binding.check.couldNotCheck) return { state: 'could_not_check' };
  const entry = binding.check.records.find((record) => record.wanted.type === line.type && nameKey(record.wanted.name) === nameKey(line.name));
  if (!entry) return { state: 'missing' };
  const state = entry.state ?? (entry.ok ? 'ok' : 'missing');
  // Some of the wanted values are there: the ones still to add are named (m7).
  if (state === 'missing' && (entry.missing?.length ?? 0) > 0 && entry.authoritative.length > 0) return { state: 'partial', values: entry.missing!.join(', ') };
  if (state !== 'wrong') return { state };
  const unwanted = entry.unwanted ?? [];
  return unwanted.length > 0 && unwanted.length < entry.authoritative.length
    ? { state: 'unwanted', values: unwanted.join(', ') }
    : { state: 'wrong', values: entry.authoritative.join(', ') };
}

const toneOfAttach = (binding: DomainBindingView): DomainTone =>
  binding.attachState === 'attached' ? 'ok' : binding.attachState === 'failed' ? 'bad' : binding.ownership || binding.ownershipInPlace ? 'pending' : 'waiting';
const toneOfDns = (state: DomainBindingView['dnsState']): DomainTone => (state === 'ok' ? 'ok' : state === 'propagating' ? 'pending' : state === 'wrong' ? 'bad' : 'waiting');
const toneOfTls = (state: DomainBindingView['tlsState']): DomainTone => (state === 'ok' ? 'ok' : state === 'pending' ? 'pending' : state === 'failed' ? 'bad' : 'waiting');

/** Why HTTPS fails at the domain, from the first host whose check failed. */
function httpsFailure(binding: DomainBindingView): string | null {
  const failed = binding.check.https.find((result) => result.state === 'failed' && result.code);
  return failed?.code ? httpsProblemText(failed.code, failed.status === undefined ? {} : { status: failed.status }) : null;
}

/**
 * The domain's three states, each on a line of its own (acceptance 10): its ownership (on the Vercel
 * project, or waiting for the TXT that proves it), DNS and HTTPS. The run view and the detail view show them.
 */
export function renderDomainStates(binding: DomainBindingView): HTMLElement {
  const line = (cls: string, label: string, text: string, tone: DomainTone) =>
    h('li', { class: `pub-domain-states__line ${cls}`, 'data-tone': tone }, h('span', { class: 'pub-domain-states__label' }, label), h('span', { class: 'pub-domain-states__state' }, text));
  const tls = binding.tlsState === 'failed' ? `${tlsStateText('failed')}: ${httpsFailure(binding) ?? httpsProblemText('')}` : tlsStateText(binding.tlsState);
  return h('ul', { class: 'pub-domain-states' },
    line('pub-domain-states__ownership', m.publish_domain_ownership(), attachStateText(binding), toneOfAttach(binding)),
    line('pub-domain-states__dns', m.publish_domain_dns(), dnsStateText(binding.dnsState), toneOfDns(binding.dnsState)),
    line('pub-domain-states__https', m.publish_card_https(), tls, toneOfTls(binding.tlsState)));
}

export class DomainFlow {
  readonly el: HTMLElement;
  private readonly d: DomainFlowDeps;
  private readonly main: HTMLElement;
  private readonly alerts: HTMLElement;
  private readonly notices: HTMLElement;
  private readonly foot: HTMLElement;
  private projectId: string | null = null;
  private targetId: string | null = null;
  private binding: DomainBindingView | null = null;
  private account: string | null = null;
  private step: Step = 'name';
  /** This screen's own state; a new screen starts with an empty one. */
  private memo: Record<string, unknown> = {};
  /**
   * What the flow keeps across its screens: the typed name and its refusal, and the guide's place and
   * records. The records are taken once, when the guide opens: a check looks the domain up again, and a
   * record the person just set then reads as "already set"; the guide must not skip under them.
   */
  private flow: {
    name: string; error: { text: string; couldNotCheck: boolean } | null; guideIndex: number; guideDone: boolean; lines: DnsChange[] | null;
    /** The address an apex should end in, as the person chose it: it goes with the connect plan (Ruling 16). */
    www: Exclude<WwwMode, 'none'> | null;
  } = { name: '', error: null, guideIndex: 0, guideDone: false, lines: null, www: null };
  /** Goes up with every new screen and every hide: a late answer for a screen that is gone does nothing (Ruling 91a). */
  private generation = 0;
  private visible = false;
  private busy = false;
  private loads = 0;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(deps: DomainFlowDeps) {
    this.d = deps;
    this.main = h('div', { class: 'pub-wizard__main' });
    this.alerts = h('div', { class: 'pub-wizard__alerts', role: 'alert', 'aria-live': 'assertive' });
    this.notices = h('div', { class: 'pub-wizard__notices', role: 'status', 'aria-live': 'polite' });
    this.foot = h('div', { class: 'pub-wizard__foot' });
    this.el = h('div', { class: 'pub-wizard pub-domain' }, this.main, this.alerts, this.notices, this.foot);
    this.el.addEventListener('keydown', (event) => this.onKey(event));
  }

  /** The flow from the name (`#/publish/domains/new/<targetId>`); with a name (Connect pelda.hu after the first publish) it is sent at once. */
  async showNew(projectId: string, targetId: string, name: string | null): Promise<void> {
    this.visible = true;
    this.projectId = projectId;
    this.targetId = targetId;
    this.binding = null;
    this.flow = { name: name ?? '', error: null, guideIndex: 0, guideDone: false, lines: null, www: null };
    this.alerts.replaceChildren();
    this.notices.replaceChildren();
    if (!name) {
      void this.loadAccount(projectId, targetId);
      return this.moveTo('name', 'fwd');
    }
    // Opened with a name (Connect pelda.hu, or Back to this route): a domain the environment has already is opened, not added again (Minor 7).
    this.moveTo('name', 'fwd');
    const overview = await this.d.client.publishOverview(projectId).catch(() => null);
    if (!this.visible || this.targetId !== targetId) return;
    this.account = overview?.targets.find((target) => target.id === targetId)?.account?.name ?? this.account;
    const known = (overview?.domains ?? []).find((binding) => binding.targetId === targetId && namesOf(binding).has(hostOfTyped(name)));
    if (known) {
      // A redirect, not a step: browser Back from the setup leaves this route instead of landing on it again (m9).
      history.replaceState(null, '', setupHash(known.id));
      return this.showBinding(projectId, known.id);
    }
    await this.submitName(true);
  }

  /** The flow of a domain that is added (`#/publish/domains/<bindingId>/setup`): the screen its state calls for. */
  async showBinding(projectId: string, bindingId: string): Promise<void> {
    // Only a move within the flow (the route following an added domain) keeps its place; coming back starts from the server's state.
    const same = this.visible && this.binding?.id === bindingId && this.projectId === projectId;
    this.visible = true;
    this.projectId = projectId;
    if (!same) {
      this.binding = null;
      this.flow = { name: '', error: null, guideIndex: 0, guideDone: false, lines: null, www: null };
      this.alerts.replaceChildren();
      this.notices.replaceChildren();
      this.main.replaceChildren(h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.common_loading()));
      this.foot.replaceChildren();
    }
    const load = ++this.loads;
    try {
      const binding = await this.d.client.domainBinding(bindingId);
      if (load !== this.loads || !this.visible) return;
      this.targetId = binding.targetId;
      if (!same) void this.loadAccount(projectId, binding.targetId);
      this.binding = binding;
      if (!same || FOLLOWS.has(this.step) || this.step === 'name') this.moveToDecided(binding, 'fwd');
    } catch (error) {
      if (load !== this.loads) return;
      this.alert(errorText(error));
    }
  }

  hide(): void {
    this.visible = false;
    this.generation += 1;
    this.clearTimers();
    clearTimeout(this.reloadTimer);
  }

  /** The project stream's events while the flow is shown: its domain changed, or the run it waits for ended. */
  onEvent(event: ServerEvent): void {
    const binding = this.binding;
    if (!this.visible || !binding || event.projectId !== this.projectId) return;
    const p = event.payload;
    const ours = (event.type === 'domain.binding_changed' && p.bindingId === binding.id)
      || (event.type === 'publish.run_state_changed' && typeof p.runId === 'string' && p.runId === binding.activeRunId);
    if (!ours) return;
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => void this.reload(), RELOAD_MS);
  }

  // ------------------------------------------------------------ the server

  /** The account the plans are made with, by name, for the plan summary. */
  private async loadAccount(projectId: string, targetId: string): Promise<void> {
    const overview = await this.d.client.publishOverview(projectId).catch(() => null);
    this.account = overview?.targets.find((target) => target.id === targetId)?.account?.name ?? this.account;
  }

  /** Reads the domain again: a screen that follows the server moves on; the waiting lines and a record's result change in place. */
  private async reload(): Promise<void> {
    const id = this.binding?.id;
    if (!id) return;
    const load = ++this.loads;
    const generation = this.generation;
    try {
      const binding = await this.d.client.domainBinding(id);
      if (load !== this.loads || !this.visible || generation !== this.generation) return;
      this.apply(binding);
    } catch {
      // The next event, or Check Again, reads it again.
    }
  }

  private apply(binding: DomainBindingView): void {
    const before = this.binding;
    this.binding = binding;
    // Other records to set (the second connect of a domain another account has): a guide gone through, or taken, was the old records' (I4).
    const recordsChanged = before !== null && JSON.stringify(before.records) !== JSON.stringify(binding.records);
    if (recordsChanged) this.flow = { ...this.flow, guideIndex: 0, guideDone: false, lines: null };
    const next = this.decide(binding);
    if (FOLLOWS.has(this.step) && next !== this.step) return this.moveToDecided(binding, 'fwd');
    // Checked again after the host moved the mail off the apex (I3), or the other way: the screen is drawn as it is now.
    const mailMoved = (before?.mailOnApex ?? false) !== (binding.mailOnApex ?? false) || before?.refused?.reason !== binding.refused?.reason;
    if (mailMoved && (this.step === 'found' || this.step === 'guide' || this.step === 'records')) return this.moveTo(this.step === 'found' ? 'found' : next, 'none');
    // A domain another account has: once the ownership TXT is seen, it is connected again.
    if ((this.step === 'guide' || this.step === 'waiting') && next === 'found') return this.moveTo('found', 'fwd');
    // Waiting (or a guide of the old records) while the records to set arrive: on to them.
    if (recordsChanged && (this.step === 'waiting' || this.step === 'guide') && (next === 'guide' || next === 'records')) return this.moveTo(next, 'fwd');
    if (this.step === 'waiting') {
      const ready = (b: DomainBindingView | null) => b?.dnsState === 'ok' && b.tlsState === 'ok';
      if (ready(before) !== ready(binding)) return this.moveTo('waiting', 'none');
      return this.updateWaiting();
    }
    if (this.step === 'guide') this.updateGuide();
  }

  /** The guide's records, taken once when it opens (see `flow`). */
  private lines(): DnsChange[] {
    if (!this.flow.lines && this.binding) this.flow.lines = guideLines(this.binding);
    return this.flow.lines ?? [];
  }

  /**
   * Shows the screen the domain's state calls for. A domain the detection could not find goes back to the
   * name with its refusal, the person's own input kept when there is one (Ruling 4).
   */
  private moveToDecided(binding: DomainBindingView, motion: Motion): void {
    const next = this.decide(binding);
    if (next === 'name' && binding.detachedAt !== null) {
      if (this.flow.name.trim() === '') this.flow.name = binding.name;
      this.flow.error = { text: m.publish_domain_not_found({ domain: binding.name }), couldNotCheck: false };
    }
    this.moveTo(next, motion);
  }

  /** The screen the domain's state calls for (the server holds it; this only reads it, and changes nothing). */
  private decide(binding: DomainBindingView): Step {
    if (binding.detachedAt !== null) return binding.detection === 'not_found' ? 'name' : 'gone';
    if (binding.activeRunId) return 'busy';
    if (binding.facts === null) return binding.detection === 'could_not_check' ? 'could_not_check' : 'looking';
    if (binding.attachState !== 'attached') {
      if (binding.ownership === null) return 'found';
      // Another account has it: the ownership TXT is set by hand (Vercel DNS or not); once it is in place, connect again (I4).
      return (binding.ownershipInPlace ?? (binding.dnsState === 'ok' || binding.dnsState === 'propagating')) ? 'found' : 'guide';
    }
    if (binding.dnsState === 'ok' || binding.dnsState === 'propagating' || this.flow.guideDone) return 'waiting';
    if (binding.automatic) return binding.lastChange?.action === 'records' && binding.lastChange.outcome === 'succeeded' ? 'waiting' : 'records';
    return guideLines(binding).length === 0 && binding.refused === null ? 'waiting' : 'guide';
  }

  /**
   * The name as typed: the server answers the domain at once (its facts follow), or refuses it in its own words. Sent
   * from a route that names it (`replace`), the route the domain moves to replaces that one (m9).
   */
  private async submitName(replace = false): Promise<void> {
    const targetId = this.targetId;
    const typed = this.flow.name.trim();
    if (!targetId || typed === '' || this.busy) return;
    const generation = this.generation;
    this.setBusy(true);
    try {
      const binding = await this.d.client.createDomainBinding(targetId, typed);
      if (!this.visible || generation !== this.generation) return;
      this.flow.error = null;
      this.binding = binding;
      // The route moves to the domain, so a reload shows it instead of adding it again.
      if (replace) history.replaceState(null, '', setupHash(binding.id));
      else this.d.go(setupHash(binding.id));
      this.moveToDecided(binding, 'fwd');
    } catch (error) {
      if (!this.visible || generation !== this.generation) return;
      this.flow.error = { text: errorText(error), couldNotCheck: reasonOf(error) === 'domain_could_not_check' };
      this.redraw();
      this.main.querySelector<HTMLInputElement>('#pub-domain-name')?.focus();
    } finally {
      this.setBusy(false);
    }
  }

  /**
   * A blocker's Edit: the screen the domain's state calls for now, read again from the server. A records plan Orqestria
   * cannot run (a Vercel DNS zone this account cannot change) has turned the domain to its guide meanwhile (I2).
   */
  private async toSetup(): Promise<void> {
    const id = this.binding?.id;
    if (!id) return;
    const load = ++this.loads;
    const generation = this.generation;
    try {
      const binding = await this.d.client.domainBinding(id);
      if (load !== this.loads || !this.visible || generation !== this.generation) return;
      this.binding = binding;
      this.flow = { ...this.flow, guideIndex: 0, guideDone: false, lines: null };
      this.moveToDecided(binding, 'fwd');
    } catch (error) {
      if (generation === this.generation) this.alert(errorText(error));
    }
  }

  /** Check Again: the server checks (and looks the domain up) again; what it finds comes with the event. */
  private async checkAgain(after?: (binding: DomainBindingView) => void): Promise<void> {
    const binding = this.binding;
    if (!binding || this.busy) return;
    const generation = this.generation;
    this.setBusy(true);
    try {
      const checked = await this.d.client.checkDomainBinding(binding.id);
      if (!this.visible || generation !== this.generation) return;
      if (after) after(checked);
      else this.apply(checked);
    } catch (error) {
      if (generation === this.generation) this.alert(errorText(error));
    } finally {
      this.setBusy(false);
    }
  }

  // ------------------------------------------------------------ drawing

  private moveTo(step: Step, motion: Motion): void {
    this.step = step;
    this.memo = {};
    this.generation += 1;
    this.clearTimers();
    this.alerts.replaceChildren();
    this.draw(motion, true);
  }

  /** The same screen drawn again, in place: the focus stays where it was. */
  private redraw(): void {
    this.draw('none', false);
  }

  private draw(motion: Motion, focusTitle: boolean): void {
    if (!this.visible) return;
    const focusedId = (document.activeElement as HTMLElement | null)?.id;
    const screen = this.screen();
    const pane = h('div', { class: `pub-pane${motion === 'fwd' ? ' pub-pane--fwd' : motion === 'back' ? ' pub-pane--back' : ''}`, 'data-step': this.step },
      h('div', { class: 'pub-pane__glyph', 'aria-hidden': 'true' }, icon(screen.glyph)),
      h('h2', { class: 'pub-q-title', id: 'pub-domain-title', tabindex: '-1' }, screen.title),
      h('p', { class: 'pub-q-sub' }, screen.sentence),
      ...screen.body);
    this.main.replaceChildren(pane);
    this.renderFooter(screen);
    if (focusTitle) pane.querySelector<HTMLElement>('#pub-domain-title')?.focus();
    else if (focusedId) document.getElementById(focusedId)?.focus();
  }

  private renderFooter(screen: Screen): void {
    const back = h('button', { type: 'button', class: 'pub-btn', id: 'pub-domain-back' }, m.publish_wizard_back());
    back.hidden = !screen.back;
    if (screen.back) back.addEventListener('click', screen.back);
    const items: HTMLElement[] = [back, h('span', { class: 'pub-spacer' })];
    if (screen.secondary) {
      const secondary = h('button', { type: 'button', class: 'pub-btn', id: 'pub-domain-secondary' }, screen.secondary.label);
      secondary.addEventListener('click', screen.secondary.onClick);
      items.push(secondary);
    }
    if (screen.close) {
      const close = h('button', { type: 'button', class: 'pub-btn pub-btn--quiet', id: 'pub-domain-close' }, m.common_close());
      close.addEventListener('click', () => this.d.go('#/publish'));
      items.push(close);
    }
    if (screen.primary) {
      const primary = h('button', { type: 'button', class: 'pub-btn pub-btn--blue', id: 'pub-domain-next', 'data-primary': '' }, screen.primary.label);
      primary.dataset.off = screen.primary.disabled === true ? 'true' : 'false';
      primary.disabled = screen.primary.disabled === true || this.busy;
      primary.addEventListener('click', screen.primary.onClick);
      items.push(primary);
    }
    this.foot.replaceChildren(...items);
  }

  private screen(): Screen {
    switch (this.step) {
      case 'name': return this.nameScreen();
      case 'looking': return this.lookingScreen();
      case 'could_not_check': return this.couldNotCheckScreen();
      case 'found': return this.foundScreen();
      case 'connect': return this.planScreen('connect');
      case 'records': return this.recordsScreen();
      case 'redirect': return this.planScreen('redirect');
      case 'guide': return this.guideScreen();
      case 'table': return this.tableScreen();
      case 'waiting': return this.waitingScreen();
      case 'busy': return this.busyScreen();
      case 'gone': return this.goneScreen();
    }
  }

  private domain(): string {
    return this.binding?.name ?? m.publish_domain_your_domain();
  }

  private toOverview = (): void => this.d.go('#/publish');
  /** Back from the first screens: the domains of the environment (the card's Manage Domain). */
  private toList = (): void => {
    const targetId = this.targetId ?? this.binding?.targetId;
    this.d.go(targetId ? `#/publish/domains/target/${encodeURIComponent(targetId)}` : '#/publish');
  };
  /** Back from the records: the domain's detail. */
  private toDetail = (): void => {
    const id = this.binding?.id;
    this.d.go(id ? `#/publish/domains/${encodeURIComponent(id)}` : '#/publish');
  };

  // ------------------------------------------------------------ 1. the name

  private nameScreen(): Screen {
    const error = this.flow.error;
    const input = h('input', {
      id: 'pub-domain-name', class: 'pub-input', type: 'text', inputmode: 'url', autocomplete: 'off', spellcheck: 'false',
      'aria-describedby': error ? 'pub-domain-name-error' : null, 'aria-invalid': error ? 'true' : null,
    });
    input.value = this.flow.name;
    input.addEventListener('input', () => {
      this.flow.name = input.value;
      const primary = this.foot.querySelector<HTMLButtonElement>('#pub-domain-next');
      if (primary) {
        primary.dataset.off = input.value.trim() === '' ? 'true' : 'false';
        primary.disabled = input.value.trim() === '' || this.busy;
      }
    });
    const field = h('div', { class: 'pub-field' },
      h('label', { for: 'pub-domain-name' }, m.publish_domain_name_label()),
      input,
      error ? h('p', { class: 'pub-problem pub-field__error', id: 'pub-domain-name-error', role: 'alert' }, error.text) : null);
    return {
      glyph: 'bx-globe', title: m.publish_domain_name_title(), sentence: m.publish_domain_name_body(), body: [field],
      primary: { label: m.publish_wizard_continue(), onClick: () => void this.submitName(), disabled: this.flow.name.trim() === '' },
      secondary: error?.couldNotCheck ? { label: m.publish_action_check_again(), onClick: () => void this.submitName() } : null,
      back: this.toList,
    };
  }

  // ------------------------------------------------------------ 2. what Orqestria found

  private lookingScreen(): Screen {
    const domain = this.domain();
    return {
      glyph: 'bx-search-alt', title: m.publish_domain_looking_title({ domain }), sentence: m.publish_domain_looking_body(),
      body: [h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_domain_looking_status({ domain }))],
      primary: null, back: this.toList, close: true,
    };
  }

  private couldNotCheckScreen(): Screen {
    // Check Again looks the domain up again in the background: the screen says so, until the answer moves it on (Minor 9).
    const rechecking = this.memo.rechecking === true;
    return {
      glyph: 'bx-error-circle', title: m.publish_domain_could_not_check_title({ domain: this.domain() }), sentence: m.publish_domain_could_not_check_body(),
      body: rechecking ? [h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_domain_checking_again())] : [],
      primary: { label: m.publish_action_check_again(), onClick: () => void this.lookAgain(), disabled: rechecking }, back: this.toList,
    };
  }

  /** Check Again on a domain that could not be looked up: said at once, read again a few times while the lookup runs. */
  private async lookAgain(): Promise<void> {
    if (this.memo.rechecking === true) return;
    this.memo.rechecking = true;
    this.redraw();
    const generation = this.generation;
    await this.checkAgain();
    if (generation !== this.generation) return;
    let polls = 0;
    const poll = (): void => this.later(CHECK_POLL_MS, () => {
      if (polls >= CHECK_POLLS) {
        this.memo.rechecking = false;
        return this.redraw();
      }
      polls += 1;
      void this.reload().then(() => {
        if (generation === this.generation) poll();
      });
    });
    poll();
  }

  private foundScreen(): Screen {
    const binding = this.binding!;
    const facts = binding.facts!;
    const fact = (cls: string, label: string, ...value: Array<Node | string>) => h('div', { class: `pub-domain__fact ${cls}` }, h('dt', {}, label), h('dd', {}, ...value));
    const record = (type: string, name: string, value: string) => h('li', { class: 'pub-record' },
      h('span', { class: 'pub-record__type' }, type), ' ', h('span', { class: 'pub-record__name' }, name), ' ', h('span', { class: 'pub-record__value' }, value));
    // Named relative to the zone, as a DNS host lists them: `@` for the apex, `shop` for shop.pelda.hu.
    const here = binding.kind === 'subdomain' && binding.host.endsWith(`.${binding.zone}`) ? binding.host.slice(0, -(binding.zone.length + 1)) : '@';
    const web: HTMLElement[] = [
      ...facts.web.a.map((value) => record('A', here, value)), // i18n-ignore: a DNS record type
      ...facts.web.aaaa.map((value) => record('AAAA', here, value)), // i18n-ignore: a DNS record type
      ...(facts.web.cname ? [record('CNAME', here, facts.web.cname)] : []), // i18n-ignore: a DNS record type
      ...(facts.web.www?.a ?? []).map((value) => record('A', 'www', value)), // i18n-ignore: a DNS record type and name
      ...(facts.web.www?.cname ? [record('CNAME', 'www', facts.web.www.cname)] : []), // i18n-ignore: a DNS record type and name
    ];
    const dnsHost = facts.dnsHost.name ?? (facts.nameservers.length ? facts.nameservers.join(', ') : m.publish_domain_not_known());
    const email = [
      ...facts.email.mx.map((host) => ['MX', '@', host] as const), // i18n-ignore: a DNS record type
      ...(facts.email.spf ? [['TXT', '@', facts.email.spf] as const] : []), // i18n-ignore: a DNS record type
      ...(facts.email.dmarc ? [['TXT', '_dmarc', facts.email.dmarc] as const] : []), // i18n-ignore: a DNS record type and name
    ];
    const body: Node[] = [];
    const last = binding.lastChange;
    if (last && last.action === 'connect' && last.outcome === 'failed') body.push(h('p', { class: 'pub-problem', role: 'status' }, reasonText(last.reason ?? 'unknown', last.params ?? {}).text));
    // Mail delivered to the apex itself (I3): moving the apex would stop it, so www is the way on and nothing says the email is safe.
    const mail = binding.mailOnApex === true;
    body.push(h('dl', { class: 'pub-domain__facts' },
      fact('pub-domain__registrar', m.publish_domain_registrar(), facts.registrar.name ?? m.publish_domain_not_known()),
      fact('pub-domain__dns-host', m.publish_domain_dns_host(), dnsHost),
      fact('pub-domain__web', m.publish_domain_web_now(), web.length ? h('ul', { class: 'pub-records' }, ...web) : m.publish_domain_web_none())));
    // Lines only, never a control: these records are not Orqestria's to change (Review Focus 1).
    if (mail) {
      body.push(h('section', { class: 'pub-domain__email' },
        h('p', { class: 'pub-problem pub-domain__email-head', role: 'status' }, icon('bx-envelope'), ' ', mailOnApexText(binding.name, { alias: mailAliasOfApex(facts) })),
        this.apexKeptLine(binding),
        h('ul', { class: 'pub-records' }, ...email.map(([type, name, value]) => record(type, name, value)))));
    } else {
      body.push(email.length
        ? h('section', { class: 'pub-domain__email' },
          h('p', { class: 'pub-domain__email-head' }, icon('bx-envelope'), ' ', m.publish_domain_email_stay()),
          h('ul', { class: 'pub-records' }, ...email.map(([type, name, value]) => {
            const line = record(type, name, value);
            line.append(' ', h('span', { class: 'pub-mark' }, m.publish_domain_stays()));
            return line;
          })))
        : h('section', { class: 'pub-domain__email' }, h('p', { class: 'pub-muted' }, m.publish_domain_email_none())));
    }
    // Its records were read through this computer's own network (m5): they may be out of date.
    if (binding.check.throughNetwork) body.push(h('p', { class: 'pub-muted pub-domain__network' }, m.publish_domain_checked_through_network()));
    if (binding.kind === 'apex' && !mail) body.push(this.wwwChoice(binding));
    return {
      // The ownership TXT is in place (I4): the sentence says why the next step is to connect again.
      glyph: 'bx-search', title: m.publish_domain_found_title(),
      sentence: binding.ownershipInPlace ? m.publish_domain_found_ownership_set({ domain: binding.name }) : m.publish_domain_found_body(), body,
      primary: mail
        ? { label: m.publish_domain_use_www({ domain: binding.name }), onClick: () => this.useWww() }
        : { label: m.publish_wizard_continue(), onClick: () => this.toConnect() },
      // Once the host has moved the mail, a new look finds it (and the apex can be the address again).
      secondary: mail ? { label: m.publish_action_check_again(), onClick: () => void this.checkAgain() } : null,
      back: this.toList,
    };
  }

  /**
   * The mail screen (I3): connected with the apex as its address, the apex would move while the domain's mail goes
   * through it. The guide stops here; Use www Instead makes www the address with a redirect plan, the apex left as it is.
   * When it is another name the mail goes through (www, the subdomain), nothing is set there and nothing can be offered
   * instead: the host has to move the mail first (Ruling 25).
   */
  private mailScreen(binding: DomainBindingView): Screen {
    const refused = binding.refused;
    const apex = (refused?.name ?? '@') === '@';
    // The domain the email is for: the zone, which is the domain itself for an apex.
    const domain = binding.kind === 'apex' ? binding.name : binding.zone;
    const checkAgain = { label: m.publish_action_check_again(), onClick: () => void this.checkAgain() };
    const alias = refused?.alias ?? (apex ? mailAliasOfApex(binding.facts) : null);
    return {
      glyph: 'bx-envelope', title: m.publish_domain_mail_title({ domain }),
      sentence: mailOnApexText(domain, { host: apex ? null : (refused?.host ?? null), alias }),
      body: apex ? [this.apexKeptLine(binding)] : [],
      primary: apex ? { label: m.publish_domain_use_www({ domain: binding.name }), onClick: () => this.useWww() } : checkAgain,
      secondary: apex ? checkAgain : null,
      back: this.toDetail,
    };
  }

  /** What Use www Instead leaves (R24): the apex stays with the current host, whose site visitors who type it still see. */
  private apexKeptLine(binding: DomainBindingView): HTMLElement {
    const [apex, www] = [binding.hosts[0] ?? binding.host, binding.hosts[1] ?? `www.${binding.host}`];
    return h('p', { class: 'pub-muted pub-domain__apex-kept' }, m.publish_domain_apex_kept_line({ apex, www }));
  }

  /** Use www Instead (I3): www becomes the address, the apex kept as it is; by the connect plan, or once connected by a redirect plan. */
  private useWww(): void {
    const binding = this.binding;
    if (!binding || this.busy || binding.kind !== 'apex') return;
    this.flow.www = 'to_www';
    this.moveTo(binding.attachState === 'attached' ? 'redirect' : 'connect', 'fwd');
  }

  /** The apex's address (M2-5): the apex with its www redirecting to it (the default), or the other way. */
  private wwwChoice(binding: DomainBindingView): HTMLElement {
    // What this screen holds, else what the person chose before going on (Back from the plan keeps it, m9), else the binding's.
    const chosen = (this.memo.www as WwwMode | undefined) ?? this.flow.www ?? (binding.wwwMode === 'to_www' ? 'to_www' : 'to_apex');
    this.memo.www = chosen;
    const [apex, www] = [binding.hosts[0] ?? binding.host, binding.hosts[1] ?? `www.${binding.host}`];
    const option = (value: 'to_apex' | 'to_www', text: string, index: number) => {
      const id = `pub-domain-www-${index}`;
      const input = h('input', { type: 'radio', name: 'pub-domain-www', id, value });
      input.checked = value === chosen;
      input.addEventListener('change', () => {
        if (input.checked) this.memo.www = value;
      });
      return h('div', { class: 'pub-option' }, input, h('label', { for: id, class: 'pub-option__label' }, text));
    };
    return h('div', { class: 'pub-domain__www' },
      h('p', { class: 'pub-domain__www-q', id: 'pub-domain-www-q' }, m.publish_domain_www_question()),
      h('div', { class: 'pub-options', role: 'radiogroup', 'aria-labelledby': 'pub-domain-www-q' },
        option('to_apex', m.publish_domain_www_apex({ apex, www }), 0),
        option('to_www', m.publish_domain_www_www({ apex, www }), 1)));
  }

  /**
   * Continue on what was found: the apex's address goes with the connect plan (Ruling 16). Connecting never
   * changes which domain is the environment's primary; that is Make Primary's, on the domain's detail.
   */
  private toConnect(): void {
    const binding = this.binding;
    if (!binding || this.busy) return;
    const wanted = this.memo.www as WwwMode | undefined;
    this.flow.www = binding.kind === 'apex' && (wanted === 'to_apex' || wanted === 'to_www') ? wanted : null;
    this.moveTo('connect', 'fwd');
  }

  // ------------------------------------------------------------ 3. and 4. the plans

  /**
   * A domain plan (connect or records) on screen: made when the screen opens, approved by its hash with a
   * click, and started; the run view follows. A plan that changed or ran out meanwhile is made again and
   * shown with a line saying so, never approved by itself.
   */
  private planScreen(action: Extract<DnsAction, 'connect' | 'records' | 'redirect'>): Screen {
    const binding = this.binding!;
    const domain = binding.name;
    const www = binding.hosts[1] ?? `www.${binding.host}`;
    // Back from a plan: what was found (connect), the mail screen that offered www (redirect), or the domain (records).
    const leave = action === 'connect' ? () => this.moveTo('found', 'back') : action === 'redirect' ? () => this.moveToDecided(binding, 'back') : this.toDetail;
    const slot = h('div', { class: 'pub-domain__plan' });
    const plan = this.memo.plan as DeploymentPlan | undefined;
    if (this.memo.loading !== true && !plan && this.memo.failed === undefined) this.makePlan(action, null, false);
    if (typeof this.memo.failed === 'string') {
      const again = h('button', { type: 'button', class: 'cai-button' }, m.publish_action_try_again());
      again.addEventListener('click', () => {
        this.memo.failed = undefined;
        this.makePlan(action);
      });
      slot.append(h('p', { class: 'pub-problem', role: 'alert' }, this.memo.failed), again);
    } else if (!plan) {
      slot.append(h('p', { class: 'pub-working', role: 'status' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_plan_making()));
    } else {
      slot.append(renderPlanSummary(plan, {
        primaryLabel: action === 'connect' ? m.publish_domain_connect_approve({ domain }) : action === 'redirect' ? m.publish_domain_redirect_approve() : m.publish_domain_records_approve(),
        account: this.account, environment: 'live', facts: binding.facts,
        notice: typeof this.memo.notice === 'string' ? this.memo.notice : null,
        onCancel: leave,
        onBlockerAction: (kind, code) => {
          if (kind === 'retry') this.makePlan(action);
          // A domain plan's Edit is the domain's own setup (I2): its guide when Orqestria cannot set the records. A project
          // that does not match is fixed in the Publish setup (Ruling 25).
          else if (kind === 'edit' && !editsPublishSetup(code)) void this.toSetup();
          else this.d.go('#/publish/setup/live');
        },
        onApprove: () => this.approve(plan, action),
      }));
    }
    const title = action === 'connect' ? m.publish_domain_connect_title({ domain }) : action === 'redirect' ? m.publish_domain_redirect_title({ host: www }) : m.publish_domain_records_title({ domain });
    // The records of a domain that keeps its apex for its mail never say "your email records stay" (I3): the apex does. The
    // email goes on working only when the apex stays where it is; one that already answers with Vercel's value says so (Ruling 25).
    const sentence = action === 'records'
      ? (binding.apexMail === 'kept' ? m.publish_domain_records_body_apex_kept({ domain })
        : binding.apexMail === 'at_vercel' ? m.publish_domain_records_body_apex_vercel({ domain }) : m.publish_domain_records_body())
      : m.publish_domain_connect_body();
    return {
      glyph: action === 'records' ? 'bx-server' : action === 'redirect' ? 'bx-transfer' : 'bx-link', title, sentence, body: [slot],
      // The plan's own buttons approve it (a click, Ruling 90): no footer primary here.
      primary: null, back: leave,
    };
  }

  private recordsScreen(): Screen {
    const binding = this.binding!;
    if (binding.refused) return this.refusedScreen(binding);
    return this.planScreen('records');
  }

  /** Makes the plan of the screen; `draw` is false while the screen itself is being drawn. */
  private makePlan(action: Extract<DnsAction, 'connect' | 'records' | 'redirect'>, notice: string | null = null, draw = true): void {
    const binding = this.binding;
    if (!binding) return;
    const generation = this.generation;
    this.memo.loading = true;
    this.memo.plan = undefined;
    this.memo.notice = notice;
    if (draw) this.redraw();
    const made = action === 'redirect'
      ? this.d.client.createDomainPlan(binding.id, 'redirect', this.flow.www ?? 'to_www')
      : action === 'connect' && binding.kind === 'apex' && this.flow.www
        ? this.d.client.createDomainPlan(binding.id, 'connect', this.flow.www)
        : this.d.client.createDomainPlan(binding.id, action);
    void made.then((plan) => {
      if (generation !== this.generation) return;
      this.memo.loading = false;
      this.memo.plan = plan;
      this.redraw();
    }, (error: unknown) => {
      if (generation !== this.generation) return;
      this.memo.loading = false;
      this.memo.failed = errorText(error);
      this.redraw();
    });
  }

  private async approve(plan: DeploymentPlan, action: Extract<DnsAction, 'connect' | 'records' | 'redirect'>): Promise<void> {
    if (this.memo.approved !== plan.id) {
      try {
        await this.d.client.approvePublishPlan(plan.id, plan.planHash);
      } catch (error) {
        const reason = reasonOf(error);
        if (reason === 'plan_changed' || reason === 'plan_expired') {
          this.makePlan(action, reason === 'plan_expired' ? m.publish_domain_plan_expired() : m.publish_domain_plan_changed());
          return;
        }
        throw error;
      }
      // Approved here already: a start whose answer was lost only starts it again (the Idempotency-Key gives the same run).
      this.memo.approved = plan.id;
    }
    const run = await this.d.client.startPublishRun(plan.id, plan.planHash);
    this.d.go(`#/publish/runs/${encodeURIComponent(run.id)}`);
  }

  private refusedScreen(binding: DomainBindingView): Screen {
    const refused = binding.refused!;
    if (refused.reason === 'mail_on_apex') return this.mailScreen(binding);
    return {
      glyph: 'bx-shield-x', title: m.publish_domain_records_title({ domain: binding.name }), sentence: m.publish_domain_email_stay(),
      body: [h('p', { class: 'pub-problem' }, m.publish_notice_dns_protected_record({ type: refused.type, name: refused.name }))],
      primary: null, back: this.toDetail, close: true,
    };
  }

  // ------------------------------------------------------------ 4. the guide

  private guideScreen(): Screen {
    const binding = this.binding!;
    if (binding.refused) return this.refusedScreen(binding);
    const lines = this.lines();
    const index = Math.min(this.flow.guideIndex, lines.length - 1);
    const line = lines[index];
    if (!line) return this.waitingScreen();
    const host = binding.facts?.dnsHost.name ?? null;
    const ownership = line.type === 'TXT' && binding.ownership !== null && line.value === binding.ownership.value;
    const title = ownership ? m.publish_domain_guide_title_ownership({ domain: binding.name })
      : line.action === 'replace' ? (host ? m.publish_domain_guide_title_replace({ host }) : m.publish_domain_guide_title_replace_unknown())
        : host ? m.publish_domain_guide_title({ host }) : m.publish_domain_guide_title_unknown();
    const body: Array<Node | null> = [
      h('p', { class: 'pub-muted pub-guide__count' }, m.publish_domain_guide_count({ n: index + 1, count: lines.length })),
      h('dl', { class: 'pub-domain__facts pub-guide__host' },
        h('div', { class: 'pub-domain__fact' }, h('dt', {}, m.publish_domain_dns_host()), h('dd', {}, host ?? m.publish_domain_not_known()))),
    ];
    if (index === 0) {
      const whole = h('button', { type: 'button', class: 'cai-button pub-guide__plan' }, icon('bx-table'), m.publish_domain_guide_whole_plan());
      whole.addEventListener('click', () => this.moveTo('table', 'fwd'));
      body.push(whole);
    }
    body.push(
      copyField(m.publish_domain_guide_type(), line.type),
      copyField(m.publish_domain_guide_name(), line.name),
      line.name === '@' ? h('p', { class: 'pub-muted pub-guide__hint' }, m.publish_domain_guide_name_apex()) : null,
      copyField(m.publish_domain_guide_value(), line.value),
      copyField(m.publish_domain_guide_ttl(), String(line.ttl)),
    );
    if (line.action === 'replace' && line.current.length) body.push(h('p', { class: 'pub-guide__replaces' }, m.publish_domain_guide_replaces({ values: line.current.join(', ') })));
    body.push(h('div', { class: 'pub-guide__live', role: 'status', 'aria-live': 'polite' }, ...this.guideResult(line)));
    const [primary, secondary] = this.guideButtons(lines, index);
    return {
      glyph: ownership ? 'bx-key' : 'bx-list-plus', title, sentence: ownership ? m.publish_domain_guide_body_ownership() : m.publish_domain_guide_body(),
      body: body.filter((node): node is Node => node !== null), primary, secondary,
      back: index > 0 ? () => this.guideTo(index - 1, 'back') : this.toDetail,
    };
  }

  /** What the check said of the record on screen: nothing before I've Set It, Check; then checking, then its result. */
  private guideResult(line: DnsChange): Node[] {
    const result = this.memo.result as RecordResult | undefined;
    // The check takes longer than the guide waits: it is still running, and its result comes here when it is in (Minor 1).
    if (this.memo.checking && !result && this.memo.slow === true) return [h('p', { class: 'pub-muted pub-guide__slow' }, m.publish_domain_guide_still_checking())];
    if (this.memo.checking && !result) {
      return [h('p', { class: 'pub-working pub-guide__checking' }, h('span', { class: 'pub-spinner', 'aria-hidden': 'true' }), m.publish_domain_guide_checking())];
    }
    if (!result) return [];
    const text = result.state === 'ok' ? m.publish_domain_record_ok()
      : result.state === 'propagating' ? m.publish_domain_record_propagating()
        : result.state === 'unwanted' ? m.publish_domain_record_unwanted({ values: result.values })
          : result.state === 'partial' ? m.publish_domain_record_partial({ values: result.values })
            : result.state === 'wrong' ? m.publish_domain_record_wrong({ values: result.values })
              : result.state === 'could_not_check' ? m.publish_domain_record_could_not_check() : m.publish_domain_record_missing();
    const tone = result.state === 'ok' ? 'ok' : result.state === 'propagating' || result.state === 'partial' ? 'pending' : result.state === 'wrong' || result.state === 'unwanted' ? 'bad' : 'waiting';
    const said = h('p', { class: 'pub-guide__result', 'data-tone': tone, 'data-record': `${line.type} ${line.name}` }, text);
    // Asked through this computer's network (m5): the answer may be out of date.
    return this.binding?.check.throughNetwork && result.state !== 'could_not_check' ? [said, h('p', { class: 'pub-muted pub-guide__network' }, m.publish_domain_checked_through_network())] : [said];
  }

  private guideButtons(lines: DnsChange[], index: number): [Button, Button | null] {
    const last = index === lines.length - 1;
    const onward = { label: last ? m.publish_wizard_continue() : m.publish_domain_guide_next(), onClick: () => this.guideTo(index + 1, 'fwd') };
    const result = this.memo.result as RecordResult | undefined;
    if (result && (result.state === 'ok' || result.state === 'propagating')) return [onward, null];
    const waiting = this.memo.checking === true && !result && this.memo.slow !== true;
    const check = { label: m.publish_domain_guide_check(), onClick: () => void this.checkRecord(), disabled: waiting };
    // Checked (or the check is slow), and not right yet: the person may still go on (the watch goes on too).
    return [check, result || this.memo.slow === true ? onward : null];
  }

  private guideTo(index: number, motion: Motion): void {
    const lines = this.lines();
    if (index >= lines.length) {
      this.flow.guideDone = true;
      return this.moveTo('waiting', 'fwd');
    }
    this.flow.guideIndex = Math.max(0, index);
    this.moveTo('guide', motion);
  }

  /**
   * I've Set It, Check: the server checks; the result is the first check that ends after the server took the
   * click (its `checkedAt` moves past the one the verify answered with: a check that started before is dropped by
   * the server, Task 8), through an event or a read a moment later. A check that takes longer than the guide
   * waits is said as still running, and its result still comes when it ends.
   */
  private async checkRecord(): Promise<void> {
    const binding = this.binding;
    if (!binding || this.busy) return;
    this.memo.checking = true;
    this.memo.slow = false;
    this.memo.result = undefined;
    // Not known until the server answered the verify: what comes before it is not this click's.
    this.memo.checkedBefore = undefined;
    this.updateGuide();
    const generation = this.generation;
    await this.checkAgain((checked) => {
      this.binding = checked;
      this.memo.checkedBefore = checked.check.checkedAt;
      this.updateGuide();
    });
    if (generation !== this.generation) return;
    // The server did not take the click (its words are on the screen): nothing is being checked.
    if (this.memo.checkedBefore === undefined) {
      this.memo.checking = false;
      return this.updateGuide();
    }
    let polls = 0;
    const poll = (): void => this.later(CHECK_POLL_MS, () => {
      if (this.memo.result !== undefined) return;
      // No check ended in time: the person may check again; the result still comes when it does.
      if (polls >= CHECK_POLLS) {
        this.memo.slow = true;
        return this.updateGuide();
      }
      polls += 1;
      void this.reload().then(() => {
        if (generation === this.generation && this.memo.result === undefined) poll();
      });
    });
    poll();
  }

  /** The result line and the footer of the guide, in place: the record's fields (and a focused Copy) stay. */
  private updateGuide(): void {
    const binding = this.binding;
    if (!binding || this.step !== 'guide') return;
    const lines = this.lines();
    const index = Math.min(this.flow.guideIndex, lines.length - 1);
    const line = lines[index];
    if (!line) return;
    if (this.memo.checking && this.memo.result === undefined && this.memo.checkedBefore !== undefined && binding.check.checkedAt !== this.memo.checkedBefore) {
      this.memo.result = recordResult(line, binding);
    }
    this.main.querySelector('.pub-guide__live')?.replaceChildren(...this.guideResult(line));
    const focusedId = (document.activeElement as HTMLElement | null)?.id;
    const [primary, secondary] = this.guideButtons(lines, index);
    this.renderFooter({ glyph: '', title: '', sentence: '', body: [], primary, secondary, back: index > 0 ? () => this.guideTo(index - 1, 'back') : this.toDetail });
    if (focusedId) document.getElementById(focusedId)?.focus();
  }

  private tableScreen(): Screen {
    const binding = this.binding!;
    return {
      glyph: 'bx-table', title: m.publish_domain_table_title({ domain: binding.name }), sentence: m.publish_domain_table_body(),
      body: [renderDnsTable(binding.changes, binding.facts)],
      primary: { label: m.publish_wizard_continue(), onClick: () => this.guideTo(this.flow.guideIndex, 'back') },
      back: () => this.guideTo(this.flow.guideIndex, 'back'),
    };
  }

  // ------------------------------------------------------------ 5. waiting

  private waitingScreen(): Screen {
    const binding = this.binding!;
    const ready = binding.dnsState === 'ok' && binding.tlsState === 'ok';
    const address = `https://${binding.address}`; // i18n-ignore: a URL scheme
    return {
      glyph: ready ? 'bx-check-circle' : 'bx-time-five',
      title: ready ? m.publish_domain_ready_title({ domain: binding.name }) : m.publish_domain_waiting_title({ domain: binding.name }),
      sentence: ready ? m.publish_domain_ready_body({ address }) : m.publish_domain_waiting_body(),
      body: [h('div', { class: 'pub-domain-live', role: 'status', 'aria-live': 'polite' }, ...this.waitingLines(binding))],
      primary: ready ? { label: m.publish_domain_done(), onClick: this.toOverview } : { label: m.publish_action_check_again(), onClick: () => void this.checkAgain((checked) => {
        this.binding = checked;
        this.notice(m.publish_domain_checking_again());
        this.updateWaiting();
      }) },
      close: !ready,
      back: null,
    };
  }

  private updateWaiting(): void {
    if (this.binding) this.main.querySelector('.pub-domain-live')?.replaceChildren(...this.waitingLines(this.binding));
  }

  /** Domain set correctly · Visible on the internet · HTTPS ready, each with its own state (D17, acceptance 10). */
  private waitingLines(binding: DomainBindingView): Node[] {
    type State = 'ok' | 'pending' | 'bad' | 'waiting';
    const line = (label: string, state: State, text: string) => h('li', { 'data-state': state },
      h('span', { class: 'pub-domain-lines__label' }, label), h('span', { class: 'pub-domain-lines__state' }, text));
    const dns = binding.dnsState;
    const set: [State, string] = dns === 'ok' || dns === 'propagating' ? ['ok', m.publish_domain_line_yes()]
      : dns === 'wrong' ? ['bad', m.publish_domain_line_wrong()]
        : dns === 'missing' ? ['waiting', m.publish_domain_line_not_yet()] : ['waiting', m.publish_domain_line_not_checked()];
    const seen: [State, string] = dns === 'ok' ? ['ok', m.publish_domain_line_yes()] : dns === 'propagating' ? ['pending', m.publish_domain_line_spreading()] : ['waiting', m.publish_domain_line_not_yet()];
    const tls = binding.tlsState;
    const https: [State, string] = tls === 'ok' ? ['ok', m.publish_domain_line_yes()]
      : tls === 'pending' ? ['pending', m.publish_domain_tls_pending()]
        : tls === 'failed' ? ['bad', httpsFailure(binding) ?? tlsStateText('failed')] : ['waiting', m.publish_domain_line_after_dns()];
    const nodes: Node[] = [h('ul', { class: 'pub-domain-lines' },
      line(m.publish_domain_line_dns(), ...set), line(m.publish_domain_line_public(), ...seen), line(m.publish_domain_line_https(), ...https))];
    if (binding.check.couldNotCheck) nodes.push(h('p', { class: 'pub-muted' }, m.publish_domain_could_not_check_line()));
    else if (binding.check.throughNetwork) nodes.push(h('p', { class: 'pub-muted' }, m.publish_domain_checked_through_network()));
    const working = dns === 'ok' && tls === 'ok';
    // Only once 48 hours have passed (I4): a watch with nothing to check yet has not stopped after two days.
    if (!working && binding.check.watchOver === true) nodes.push(h('p', { class: 'pub-muted' }, m.publish_domain_watch_over()));
    return nodes;
  }

  private busyScreen(): Screen {
    const runId = this.binding?.activeRunId ?? '';
    return {
      glyph: 'bx-loader-alt', title: m.publish_domain_busy_title({ domain: this.domain() }), sentence: m.publish_domain_busy_body(), body: [],
      primary: { label: m.publish_card_view_run(), onClick: () => this.d.go(`#/publish/runs/${encodeURIComponent(runId)}`) },
      back: this.toDetail,
    };
  }

  private goneScreen(): Screen {
    return {
      glyph: 'bx-unlink', title: m.publish_domain_gone_title({ domain: this.domain() }), sentence: m.publish_domain_gone_body(), body: [],
      primary: { label: m.shell_back_to_publish(), onClick: this.toOverview },
    };
  }

  // ------------------------------------------------------------ the rest

  private setBusy(on: boolean): void {
    this.busy = on;
    for (const button of this.foot.querySelectorAll<HTMLButtonElement>('#pub-domain-next, #pub-domain-back')) button.disabled = on || button.dataset.off === 'true';
  }

  private alert(text: string): void {
    this.alerts.replaceChildren(h('p', { class: 'pub-problem' }, text));
  }

  private notice(text: string): void {
    this.notices.replaceChildren(h('p', {}, text));
  }

  /** Return takes the primary, except on a button, a link, a text area or a plan (a plan is approved with a click, Ruling 90). */
  private onKey(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.isComposing) return;
    const target = event.target as HTMLElement;
    if (target.closest('textarea, button, a, select, summary, .pub-plan')) return;
    const primary = this.foot.querySelector<HTMLButtonElement>('#pub-domain-next[data-primary]');
    if (primary && !primary.disabled) {
      event.preventDefault();
      primary.click();
    }
  }

  private later(ms: number, fn: () => void): void {
    const generation = this.generation;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.visible && generation === this.generation) fn();
    }, ms);
    this.timers.add(timer);
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
