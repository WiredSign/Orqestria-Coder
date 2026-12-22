/**
 * The slim bar at the top of Orqestria when a newer version is out (Mac app design, "Looking for
 * updates"): the version, a link to what is new, the update button and Later. Later hides that one
 * version for a day; a newer one shows at once. While the signed Mac app updates itself the bar
 * follows it: the download filling up, the signature check, then Restart now (Later installs it at
 * the next quit), or Try again.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { UpdateState } from '../src/client/api';
import { h } from '../src/dom';
import { actionLabel, type UpdateAction, type UpdateProgress } from './updateActions';

export const SNOOZE_KEY = 'orqestria.update.snooze';
export const SNOOZE_MS = 24 * 60 * 60_000;
/** Where updates are renewed when the runtime does not say (perpetual licence design). */
export const RENEW_URL = 'https://orqestria.com/price';

type SnoozeStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function sourceLinks(release: NonNullable<UpdateState['latest']>): HTMLElement[] {
  const { version, sourceUrl } = release;
  if (sourceUrl !== `https://orqestria.com/download/${version}/Orqestria-${version}-source.tar.gz`) return [];
  return [h('a', { href: sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, m.update_source())]; // i18n-ignore: link attributes
}

export class UpdateBanner {
  readonly el: HTMLElement;
  private readonly action: UpdateAction;
  private readonly storage: SnoozeStorage | null;
  private readonly now: () => number;
  /** Later, remembered for this page even when storage is blocked. */
  private snoozed: { version: string; until: number } | null = null;
  /** The version the bar shows now; the same one again leaves it as it is (it is a live region). */
  private shown: string | null = null;
  private current: UpdateState | null = null;
  private readonly setOffset: (px: number) => void;
  private readonly openUrl: (url: string) => void;
  private readonly measure: () => number;
  private readonly restart: () => void;
  private readonly retry: () => void;
  /** The app's own update in progress: it takes the bar over from the offer. */
  private phase: UpdateProgress['phase'] | null = null;

  constructor(o: {
    action: UpdateAction;
    storage?: SnoozeStorage | null;
    now?: () => number;
    setOffset?: (px: number) => void;
    measure?: () => number;
    /** Calls back when the bar's size changes: it is laid out late in a hidden window, and wraps on narrow ones. */
    observeSize?: (el: HTMLElement, changed: () => void) => void;
    /** Opens the renewal page for a version past the licence's updates. */
    openUrl?: (url: string) => void;
    /** Restart now, once the Mac app has the new version ready. */
    restart?: () => void;
    /** Try again, after the app's own update did not finish. */
    retry?: () => void;
  }) {
    this.restart = o.restart ?? (() => undefined);
    this.retry = o.retry ?? (() => undefined);
    this.openUrl = o.openUrl ?? ((url) => void window.open(url, '_blank', 'noopener'));
    this.action = o.action;
    this.storage = o.storage ?? null;
    this.now = o.now ?? Date.now;
    this.snoozed = this.readSnooze();
    this.el = h('div', { class: 'cai-update-banner', role: 'status', 'aria-live': 'polite', 'aria-label': m.update_banner_label() });
    this.el.hidden = true;
    // Pages that fill the window (the Agent Hub) leave room for the bar through --cai-update-banner-h.
    this.setOffset = o.setOffset ?? ((px) => document.documentElement.style.setProperty('--cai-update-banner-h', `${px}px`));
    this.measure = o.measure ?? (() => {
      const style = getComputedStyle(this.el);
      return this.el.offsetHeight + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
    });
    const observe = o.observeSize ?? ((el, changed) => {
      if (typeof ResizeObserver !== 'undefined') new ResizeObserver(changed).observe(el);
    });
    observe(this.el, () => this.relayout());
  }

  update(state: UpdateState): void {
    this.current = state;
    if (this.phase) return;
    const latest = state.latest;
    if (!state.available || !latest || this.isSnoozed(latest.version)) {
      this.hide();
      return;
    }
    // Past the licence's updates the version is offered with renewal, never installed.
    const renew = state.covered === false;
    const shown = `${latest.version}${renew ? ':renew' : ''}:${latest.sourceUrl ?? ''}`;
    if (this.shown === shown) return;
    const notes = latest.notes[getLocale() as keyof typeof latest.notes] ?? latest.notes.en;
    const primary = h('button', { type: 'button', class: 'cai-button cai-button--small cai-update-banner__primary' }, renew ? m.update_renew() : actionLabel(this.action, m));
    primary.addEventListener('click', () => {
      if (renew) this.openUrl(this.current?.renewUrl ?? RENEW_URL);
      else if (this.current) this.action.run(this.current);
    });
    const later = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.update_banner_later());
    later.addEventListener('click', () => {
      this.snooze(latest.version);
      this.hide();
    });
    this.el.replaceChildren(
      h('span', { class: 'cai-update-banner__text' }, renew ? m.update_renew_text({ version: latest.version }) : m.update_available({ version: latest.version })),
      // A release may come out without notes: then there is nothing to read first.
      ...(latest.described === false ? [] : [h('a', { href: notes, target: '_blank', rel: 'noopener noreferrer' }, m.update_banner_notes())]), // i18n-ignore: link attributes
      ...sourceLinks(latest),
      h('span', { class: 'cai-update-banner__actions' }, primary, later),
    );
    this.el.hidden = false;
    this.shown = shown;
    this.setOffset(this.measure());
  }

  /** The Mac app's own update: shown whatever Later said, until Later after it is ready or failed. */
  progress(p: UpdateProgress): void {
    this.phase = p.phase;
    const button = (text: string, primary: boolean, click: () => void) => {
      const el = h('button', { type: 'button', class: `cai-button cai-button--small${primary ? ' cai-update-banner__primary' : ''}` }, text);
      el.addEventListener('click', click);
      return el;
    };
    const dismiss = () => {
      this.phase = null;
      this.hide();
    };
    const icon = h('span', { class: 'cai-update-banner__icon', 'aria-hidden': 'true' });
    const children: Node[] = [icon];
    if (p.phase === 'downloading') {
      const track = h('span', { class: 'cai-update-banner__progress', role: 'progressbar', 'aria-label': m.update_progress_label(), 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('span', { class: 'cai-update-banner__fill' }));
      if (p.percent !== null) {
        track.setAttribute('aria-valuenow', String(p.percent));
        track.style.setProperty('--cai-update-progress', `${p.percent}%`);
      } else track.classList.add('is-indeterminate');
      children.push(
        h('span', { class: 'cai-update-banner__text' }, m.update_downloading({ version: p.version })),
        ...(p.percent !== null ? [h('span', { class: 'cai-update-banner__percent' }, `${p.percent}%`)] : []), // i18n-ignore: a number
        track,
      );
    } else if (p.phase === 'verifying') {
      children.push(h('span', { class: 'cai-update-banner__text' }, m.update_verifying()), h('span', { class: 'cai-update-banner__progress is-indeterminate', 'aria-hidden': 'true' }, h('span', { class: 'cai-update-banner__fill' })));
    } else if (p.phase === 'ready') {
      children.push(
        h('span', { class: 'cai-update-banner__text' }, m.update_ready({ version: p.version })),
        h('span', { class: 'cai-update-banner__detail' }, m.update_ready_detail()),
        h('span', { class: 'cai-update-banner__actions' }, button(m.update_restart_now(), true, () => this.restart()), button(m.update_banner_later(), false, dismiss)),
      );
    } else if (p.phase === 'failed') {
      children.push(
        h('span', { class: 'cai-update-banner__text' }, m.update_failed()),
        h('span', { class: 'cai-update-banner__actions' }, button(m.update_try_again(), true, () => this.retry()), button(m.update_banner_later(), false, dismiss)),
      );
    } else {
      children.push(h('span', { class: 'cai-update-banner__text' }, m.update_restarting({ version: p.version })));
    }
    this.el.dataset.phase = p.phase;
    this.el.replaceChildren(...children);
    this.el.hidden = false;
    this.shown = null;
    this.setOffset(this.measure());
  }

  /** Measures again, for when the window's width changes how the bar wraps. */
  relayout(): void {
    this.setOffset(this.el.hidden ? 0 : this.measure());
  }

  private hide(): void {
    this.el.hidden = true;
    delete this.el.dataset.phase;
    this.el.replaceChildren();
    this.shown = null;
    this.setOffset(0);
  }

  private isSnoozed(version: string): boolean {
    return this.snoozed !== null && this.snoozed.version === version && this.now() < this.snoozed.until;
  }

  private snooze(version: string): void {
    this.snoozed = { version, until: this.now() + SNOOZE_MS };
    try {
      this.storage?.setItem(SNOOZE_KEY, JSON.stringify(this.snoozed));
    } catch {
      // Storage is blocked: Later holds for this page only.
    }
  }

  private readSnooze(): { version: string; until: number } | null {
    try {
      const saved = JSON.parse(this.storage?.getItem(SNOOZE_KEY) ?? 'null') as { version?: unknown; until?: unknown } | null;
      return saved && typeof saved.version === 'string' && typeof saved.until === 'number' ? { version: saved.version, until: saved.until } : null;
    } catch {
      return null;
    }
  }
}
