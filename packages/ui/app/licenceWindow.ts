/**
 * The licence window (perpetual licence design, "The licence window"). While there is no valid
 * licence it covers Orqestria and cannot be closed: the code in three boxes (codeBoxes.ts), Activate,
 * the terms it accepts, and below a divider the offer for anyone without a code. A long `ORQ1.` key
 * pasted into the boxes still activates. A code already active on two Macs lists them, and the
 * licence can move to this Mac. A build released after a perpetual licence's updates ended is
 * offered renewal, or the last version the licence covers. Behind the window nothing changes; once
 * a code is accepted it says whose licence it is and until when, and Continue opens Orqestria. When
 * a newer version is out it is offered too, so a fix can always reach a locked Mac. Change licence
 * on the System page opens it closable. Someone on the free edition sees the plans first and the code below.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type LicenceOffer, type LicenceState, type UpdateState } from '../src/client/api';
import { h } from '../src/dom';
import { CodeBoxes } from './codeBoxes';
import { licenceDate, serviceTerm } from './licenceCard';
import { isCommunityEdition, planPrice, plansUrl } from './planBadge';
import { actionLabel, type UpdateAction } from './updateActions';
import { RENEW_URL, sourceLinks } from './updateBanner';

export const LICENCE_FOLLOW_MS = 60_000;
const BRAND_MARK = '/brand/orqestria-mark.png'; // i18n-ignore: asset path

/** The statuses that keep Orqestria covered. */
const BLOCKING = new Set<LicenceState['status']>(['missing', 'ended', 'withdrawn', 'other_device', 'not_covered']);

type Mode = 'closed' | 'blocking' | 'change' | 'done';
type Accepted = { terms: string; privacy: string };
type Device = { id: string; name: string; lastSeen: string | null };

export interface LicenceWindowDeps {
  activate: (input: { code: string; accepted: Accepted } | { key: string }) => Promise<LicenceState>;
  move: (input: { code: string; fromDeviceId: string; accepted: Accepted }) => Promise<LicenceState>;
  offer: () => Promise<LicenceOffer | null>;
  action: UpdateAction;
  openUrl?: (url: string) => void;
  onActivated?: (state: LicenceState) => void;
  onClose?: () => void;
  /**
   * The "send error reports" choice beside the terms (packages/mac/src/errorReports.ts): unticked unless the
   * person said yes before, and saved only once a code is accepted. Left out, the window does not ask.
   */
  errorReports?: { current: () => Promise<boolean>; set: (on: boolean) => Promise<void> };
}

export class LicenceWindow {
  readonly el: HTMLDialogElement;
  private readonly d: Required<Omit<LicenceWindowDeps, 'onActivated' | 'onClose' | 'errorReports'>> & Pick<LicenceWindowDeps, 'onActivated' | 'onClose' | 'errorReports'>;
  private mode: Mode = 'closed';
  private licence: LicenceState | null = null;
  private updates: UpdateState | null = null;
  private offer: LicenceOffer | null = null;
  /** The boxes stay one element for the window's life, so focus and what was typed survive a re-render. */
  private readonly code: CodeBoxes;
  private readonly error: HTMLElement;
  private readonly devices: HTMLElement;
  private readonly activateButton: HTMLButtonElement;
  /** The error reports choice; one element for the window's life, so a tick survives a re-render. */
  private readonly reports: { el: HTMLElement; box: HTMLInputElement; load: () => void } | null;
  /** Past support, the person asked to enter another code instead of renewing. */
  private codeInstead = false;
  /** What the window shows now; the same again leaves it alone. */
  private shown = '';
  /** Who opened Change licence, told once a code is accepted. */
  private afterChange: (() => void) | null = null;

  constructor(deps: LicenceWindowDeps) {
    this.d = { openUrl: (url) => void window.open(url, '_blank', 'noopener'), ...deps };
    this.el = h('dialog', { class: 'cai-dialog cai-licence', 'aria-labelledby': 'licence-title' });
    this.code = new CodeBoxes({ label: m.licence_window_code_label(), onLongKey: (key) => void this.submit({ key }) });
    this.error = h('p', { class: 'cai-licence__error', role: 'alert' });
    this.devices = h('div', { class: 'cai-licence__devices' });
    this.activateButton = h('button', { type: 'button', class: 'cai-button cai-licence__activate' }, m.licence_window_activate());
    this.activateButton.addEventListener('click', () => void this.submitCode());
    this.reports = deps.errorReports ? reportsChoice(deps.errorReports) : null;
    // Escape closes only the window Change licence opened; the one that covers Orqestria stays.
    this.el.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (this.mode === 'change') this.close();
    });
  }

  /** The runtime's licence and update state, as the page follows them. */
  update(licence: LicenceState, updates: UpdateState | null): void {
    this.licence = licence;
    this.updates = updates;
    // A look that started before the code was accepted does not cover the confirmation again.
    if (this.mode === 'done') return;
    if (licence.required && BLOCKING.has(licence.status)) {
      if (this.mode !== 'blocking') this.open('blocking');
      else this.render();
    } else if (this.mode === 'blocking') {
      // A licence activated elsewhere (another window): nothing is left to cover.
      this.close();
    } else if (this.mode === 'change') {
      this.render();
    }
  }

  /** Change licence on the System page: the same window, closable; `after` hears once a code is accepted. */
  openChange(after?: () => void): void {
    if (this.mode === 'blocking') return;
    this.afterChange = after ?? null;
    this.open('change');
  }

  /** Whether the window is up (covering Orqestria, open for Change licence, or saying whose licence it is). */
  isOpen(): boolean {
    return this.mode !== 'closed';
  }

  private open(mode: 'blocking' | 'change'): void {
    // A licence that ends while Change licence is open keeps what was typed.
    if (this.mode === 'closed') {
      this.code.clear();
      this.error.textContent = '';
      this.devices.replaceChildren();
      this.codeInstead = false;
    }
    this.mode = mode;
    this.render();
    if (!this.el.isConnected) document.body.append(this.el);
    if (!this.el.hasAttribute('open')) this.el.showModal();
    if (!this.plansFirst()) this.code.focus();
    // The offer (prices, terms) is read each time the window opens; the runtime keeps the last one offline.
    void this.d.offer().then((offer) => {
      this.offer = offer;
      this.render();
    }, () => undefined);
  }

  private close(): void {
    this.mode = 'closed';
    this.shown = '';
    if (this.el.hasAttribute('open')) this.el.close();
    this.d.onClose?.();
  }

  private render(): void {
    if (this.mode === 'done' || this.mode === 'closed') return;
    const status = this.licence?.status;
    const pastSupport = this.mode === 'blocking' && status === 'not_covered' && !this.codeInstead;
    const shown = [this.mode, status, pastSupport, this.licence?.lastCovered?.version, this.offer ? JSON.stringify(this.offer) : '', this.updates?.available ? this.updates.latest?.version : ''].join('|');
    if (shown === this.shown) return;
    this.shown = shown;
    const mark = h('img', { class: 'cai-licence__mark', src: BRAND_MARK, alt: '' });
    if (pastSupport) {
      this.el.replaceChildren(mark, ...this.pastSupport(), ...this.updateOffer());
      return;
    }
    const [title, text] = this.heading();
    const actions = h('div', { class: 'cai-licence__actions' });
    if (this.mode === 'change') {
      const cancel = h('button', { type: 'button', class: 'cai-button cai-licence__cancel' }, m.licence_window_cancel());
      cancel.addEventListener('click', () => this.close());
      actions.append(cancel);
    }
    actions.append(this.activateButton);
    const plansFirst = this.plansFirst();
    // One call to action at a time: Compare plans here, Activate everywhere else.
    this.activateButton.classList.toggle('cai-licence__activate--quiet', plansFirst);
    this.reports?.load();
    this.el.replaceChildren(
      mark,
      h('h2', { id: 'licence-title', class: 'cai-licence__title' }, title),
      h('p', { class: 'cai-licence__lead' }, text),
      ...(plansFirst ? [this.plans(true), divider(m.licence_window_have_code())] : []),
      this.code.el,
      this.error,
      this.devices,
      actions,
      this.termsLine(),
      ...(this.reports ? [this.reports.el] : []),
      ...this.updateOffer(),
      ...(plansFirst ? [] : [divider(m.licence_window_no_code()), this.plans(false)]),
    );
  }

  /** Nobody on the free edition came here with a code by default. */
  private plansFirst(): boolean {
    return this.mode === 'change' && isCommunityEdition(this.licence) && !this.licence?.serial;
  }

  private heading(): [string, string] {
    if (this.plansFirst()) return [m.licence_window_title_plans(), m.licence_window_text_plans()];
    if (this.mode === 'change') return [m.licence_window_title_change(), m.licence_window_text_code()];
    const licence = this.licence;
    switch (licence?.status) {
      case 'ended':
        return [m.licence_window_title_ended(), m.licence_window_text_ended({ date: licence.endsAt ? licenceDate(licence.endsAt) : '' })];
      case 'withdrawn':
        return [m.licence_window_title_withdrawn(), m.licence_window_text_withdrawn()];
      case 'other_device':
        return [m.licence_window_title_other_device(), m.licence_window_text_other_device()];
      default:
        return [m.licence_window_title_activate(), m.licence_window_text_code()];
    }
  }

  /** A build released after the licence's updates ended: renewal, the last covered version, or another code. */
  private pastSupport(): HTMLElement[] {
    const licence = this.licence!;
    const renew = h('button', { type: 'button', class: 'cai-button cai-licence__activate' }, m.update_renew());
    renew.addEventListener('click', () => this.d.openUrl(this.offer?.renewUrl ?? RENEW_URL));
    const buttons: HTMLElement[] = [renew];
    const last = licence.lastCovered;
    if (last) {
      const download = h('button', { type: 'button', class: 'cai-button' }, m.licence_window_download({ version: last.version }));
      download.addEventListener('click', () => this.d.openUrl(last.download));
      buttons.push(download);
    }
    const other = h('button', { type: 'button', class: 'cai-licence__link' }, m.licence_window_other_code());
    other.addEventListener('click', () => {
      this.codeInstead = true;
      this.render();
      this.code.focus();
    });
    return [
      h('h2', { id: 'licence-title', class: 'cai-licence__title' }, m.licence_window_title_not_covered()),
      h('p', { class: 'cai-licence__lead' }, m.licence_window_text_not_covered({ date: licence.supportUntil ? licenceDate(licence.supportUntil) : '' })),
      h('div', { class: 'cai-licence__actions cai-licence__actions--stack' }, ...buttons),
      other,
    ];
  }

  /** "By activating you accept the terms and acknowledge the privacy notice", the two as links. */
  private termsLine(): HTMLElement {
    const terms = this.offer?.terms.url ?? 'https://orqestria.com/terms'; // i18n-ignore: URL
    const privacy = this.offer?.privacy.url ?? 'https://orqestria.com/privacy'; // i18n-ignore: URL
    const link = (href: string, text: string) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text); // i18n-ignore: link attributes
    const sentence = m.licence_window_terms({ terms: '\u0001', privacy: '\u0002' });
    const parts = sentence.split(/(\u0001|\u0002)/).filter((part) => part !== '').map((part) => (part === '\u0001'
      ? link(terms, m.licence_window_terms_link())
      : part === '\u0002' ? link(privacy, m.licence_window_privacy_link()) : part));
    return h('p', { class: 'cai-licence__terms' }, ...parts);
  }

  /** A newer version, offered even while Orqestria is covered. */
  private updateOffer(): HTMLElement[] {
    const updates = this.updates;
    if (!updates?.available || !updates.latest || updates.covered === false) return [];
    const button = h('button', { type: 'button', class: 'cai-button cai-button--small cai-licence__update' }, actionLabel(this.d.action, m));
    button.addEventListener('click', () => this.d.action.run(updates));
    return [h('p', { class: 'cai-licence__offer-update' }, h('span', {}, m.update_available({ version: updates.latest.version })), button, ...sourceLinks(updates.latest))];
  }

  /** What each plan adds and costs, with the way to the price page; cached legacy offer prices do not describe these plans. */
  private plans(primary: boolean): HTMLElement {
    const buy = h('button', { type: 'button', class: primary ? 'cai-button cai-licence__activate cai-licence__buy' : 'cai-button cai-licence__buy' }, m.licence_offer_buy());
    buy.addEventListener('click', () => this.d.openUrl(plansUrl(this.offer?.buyUrl ?? RENEW_URL)));
    const row = (name: string, text: string, price: string) => h('li', {},
      h('div', {}, h('strong', {}, name), h('span', {}, text)),
      h('b', {}, price));
    return h('section', { class: 'cai-licence__plan', 'aria-label': m.licence_offer_title() },
      h('ul', { class: 'cai-licence__plans' },
        row('Solo', m.licence_plan_solo(), m.licence_plan_free()), // i18n-ignore: plan name
        row('Remote', m.licence_plan_remote(), m.licence_plan_monthly({ price: planPrice('remote') })), // i18n-ignore: plan name
        row('Team', m.licence_plan_team(), m.licence_plan_monthly({ price: planPrice('team') }))), // i18n-ignore: plan name
      h('p', {}, m.licence_offer_note()),
      buy);
  }

  private async submitCode(): Promise<void> {
    const code = this.code.value();
    if (code.length !== 12) {
      this.error.textContent = m.licence_window_code_incomplete();
      this.code.focus();
      return;
    }
    await this.submit({ code });
  }

  /** Activates a code (or a long key), or moves the licence from another Mac, and shows the outcome. */
  private async submit(input: { code: string } | { key: string } | { code: string; fromDeviceId: string }): Promise<void> {
    this.error.textContent = '';
    this.activateButton.disabled = true;
    this.activateButton.textContent = m.licence_window_activating();
    try {
      let state: LicenceState;
      if ('key' in input) {
        state = await this.d.activate({ key: input.key });
      } else {
        // The terms in force come with the offer, read again now so changed terms are the ones accepted;
        // without any offer the server cannot be reached either.
        this.offer = await this.d.offer().catch(() => null) ?? this.offer;
        if (!this.offer) throw new Error(m.licence_window_offline());
        const accepted = { terms: this.offer.terms.version, privacy: this.offer.privacy.version };
        state = 'fromDeviceId' in input
          ? await this.d.move({ code: input.code, fromDeviceId: input.fromDeviceId, accepted })
          : await this.d.activate({ code: input.code, accepted });
      }
      this.licence = state;
      // The choice is saved with the accepted code; a failed save leaves the switch on the System page as it was.
      if (this.reports) void this.d.errorReports?.set(this.reports.box.checked).catch(() => undefined);
      if (state.status !== 'valid' && state.status !== 'ending') {
        // Accepted, but it still does not let Orqestria work here (an older licence past its updates, another Mac):
        // the window shows that state, never "Activated".
        this.codeInstead = false;
        this.shown = '';
        this.d.onActivated?.(state);
        this.render();
        return;
      }
      // The confirmation first: the page applies the new state at once, which must not close the window under it.
      this.showDone(state);
      this.d.onActivated?.(state);
      this.afterChange?.();
      this.afterChange = null;
    } catch (error) {
      this.error.textContent = error instanceof Error ? error.message : String(error);
      const details = error instanceof ApiError ? error.details as { reason?: string; devices?: Device[] } | null : null;
      this.showDevices(details?.reason === 'too_many_devices' ? details.devices ?? [] : []);
    } finally {
      this.activateButton.disabled = false;
      this.activateButton.textContent = m.licence_window_activate();
    }
  }

  /** The Macs a code is active on, each with "Use it on this Mac instead". */
  private showDevices(devices: Device[]): void {
    this.devices.replaceChildren(...devices.map((device) => {
      const move = h('button', { type: 'button', class: 'cai-button cai-button--small cai-licence__move' }, m.licence_window_move());
      move.addEventListener('click', () => void this.submit({ code: this.code.value(), fromDeviceId: device.id }));
      return h('div', { class: 'cai-licence__device' },
        h('div', {}, h('strong', {}, device.name), ...(device.lastSeen ? [h('span', {}, m.licence_window_device_seen({ date: licenceDate(device.lastSeen) }))] : [])),
        move);
    }));
  }

  private showDone(state: LicenceState): void {
    this.mode = 'done';
    this.shown = '';
    const name = state.name;
    let line: string;
    if (state.plan === 'remote' || state.plan === 'team') {
      line = serviceTerm(state.plan, licenceDate(state.endsAt ?? ''));
    } else if (state.plan === 'lifetime') {
      line = name ? m.licence_window_done_lifetime({ name }) : m.licence_window_done_lifetime_unnamed();
    } else if (state.plan === 'perpetual') {
      const date = licenceDate(state.supportUntil ?? '');
      line = name ? m.licence_window_done_perpetual({ name, date }) : m.licence_window_done_perpetual_unnamed({ date });
    } else {
      const date = licenceDate(state.endsAt ?? '');
      line = state.plan === 'annual'
        ? (name ? m.licence_window_done_annual({ name, date }) : m.licence_window_done_annual_unnamed({ date }))
        : (name ? m.licence_window_done_trial({ name, date }) : m.licence_window_done_trial_unnamed({ date }));
    }
    const proceed = h('button', { type: 'button', class: 'cai-button cai-licence__activate cai-licence__continue' }, m.licence_window_continue());
    proceed.addEventListener('click', () => this.close());
    this.el.replaceChildren(
      h('div', { class: 'cai-licence__done-mark', 'aria-hidden': 'true' }),
      h('h2', { id: 'licence-title', class: 'cai-licence__title' }, m.licence_window_done_title()),
      h('p', { class: 'cai-licence__lead' }, line),
      h('div', { class: 'cai-licence__actions' }, proceed),
    );
    proceed.focus();
  }
}

function divider(text: string): HTMLElement {
  return h('div', { class: 'cai-licence__divider', role: 'separator' }, h('span', {}, text));
}

/** Keeps the page's licence state close to the runtime's: now, then every minute; a failed look is tried again then. */
export function followLicence(o: { load: () => Promise<LicenceState>; apply: (state: LicenceState) => void; everyMs?: number }): () => void {
  const every = o.everyMs ?? LICENCE_FOLLOW_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tick = async () => {
    try {
      const state = await o.load();
      if (!stopped) o.apply(state);
    } catch {
      // Keep what the page shows; ask again at the next look.
    }
    if (!stopped) timer = setTimeout(() => void tick(), every);
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/** The tick box under the terms: what is sent and what never is, with the person's earlier answer read in. */
function reportsChoice(source: { current: () => Promise<boolean> }): { el: HTMLElement; box: HTMLInputElement; load: () => void } {
  const box = h('input', { type: 'checkbox' });
  let touched = false;
  let read = false;
  box.addEventListener('change', () => { touched = true; });
  // Read when the window first shows the choice, not on every page load.
  const load = () => {
    if (read) return;
    read = true;
    void source.current().then((on) => { if (!touched) box.checked = on; }).catch(() => undefined);
  };
  const el = h('label', { class: 'cai-licence__reports' }, box,
    h('span', {}, h('strong', {}, m.licence_window_error_reports()), m.licence_window_error_reports_detail()));
  return { el, box, load };
}
