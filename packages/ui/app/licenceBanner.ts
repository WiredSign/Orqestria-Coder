/**
 * The slim bar three days before the licence key ends (licence keys design, "What the person
 * sees"): the end date, Enter a new key, and Later, which hides it for a day. It wears the update
 * bar's look; pages that fill the window leave room for it through --cai-licence-banner-h.
 */
import { m } from '@orqestria/i18n';
import type { LicenceState } from '../src/client/api';
import { h } from '../src/dom';
import { licenceDate } from './licenceCard';

export const LICENCE_SNOOZE_KEY = 'orqestria.licence.snooze';
export const LICENCE_SNOOZE_MS = 24 * 60 * 60_000;

type SnoozeStorage = Pick<Storage, 'getItem' | 'setItem'>;

export class LicenceBanner {
  readonly el: HTMLElement;
  private readonly storage: SnoozeStorage | null;
  private readonly now: () => number;
  private readonly onEnterKey: () => void;
  private readonly setOffset: (px: number) => void;
  private readonly measure: () => number;
  /** Later, remembered for this page even when storage is blocked. */
  private snoozedUntil: number;

  constructor(o: { storage: SnoozeStorage | null; now?: () => number; onEnterKey: () => void; setOffset?: (px: number) => void; measure?: () => number }) {
    this.storage = o.storage;
    this.now = o.now ?? Date.now;
    this.onEnterKey = o.onEnterKey;
    this.snoozedUntil = this.readSnooze();
    this.el = h('div', { class: 'cai-update-banner cai-licence-banner', role: 'status', 'aria-live': 'polite', 'aria-label': m.licence_banner_label() });
    this.el.hidden = true;
    this.setOffset = o.setOffset ?? ((px) => document.documentElement.style.setProperty('--cai-licence-banner-h', `${px}px`));
    this.measure = o.measure ?? (() => {
      const style = getComputedStyle(this.el);
      return this.el.offsetHeight + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
    });
  }

  update(state: LicenceState): void {
    // A monthly document refreshes under the existing key. It is not a request for a new one.
    if (state.status !== 'ending' || state.plan === 'remote' || state.plan === 'team' || !state.endsAt || this.now() < this.snoozedUntil) {
      this.hide();
      return;
    }
    const enter = h('button', { type: 'button', class: 'cai-button cai-button--small cai-update-banner__primary' }, m.licence_banner_enter());
    enter.addEventListener('click', () => this.onEnterKey());
    const later = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.licence_banner_later());
    later.addEventListener('click', () => {
      this.snooze();
      this.hide();
    });
    this.el.replaceChildren(
      h('span', { class: 'cai-update-banner__text' }, m.licence_banner_text({ date: licenceDate(state.endsAt) })),
      h('span', { class: 'cai-update-banner__actions' }, enter, later),
    );
    this.el.hidden = false;
    this.setOffset(this.measure());
  }

  private hide(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.el.replaceChildren();
    this.setOffset(0);
  }

  private snooze(): void {
    this.snoozedUntil = this.now() + LICENCE_SNOOZE_MS;
    try {
      this.storage?.setItem(LICENCE_SNOOZE_KEY, String(this.snoozedUntil));
    } catch {
      // Storage is blocked: Later holds for this page only.
    }
  }

  private readSnooze(): number {
    try {
      const saved = Number(this.storage?.getItem(LICENCE_SNOOZE_KEY) ?? 0);
      return Number.isFinite(saved) ? saved : 0;
    } catch {
      return 0;
    }
  }
}
