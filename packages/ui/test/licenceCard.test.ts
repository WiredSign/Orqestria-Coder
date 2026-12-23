/**
 * The Licence card on the System page and the bar three days before a key ends (licence keys
 * design, "What the person sees").
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LicenceBanner, LICENCE_SNOOZE_KEY } from '../app/licenceBanner';
import { licenceCard } from '../app/licenceCard';
import type { LicenceState } from '../src/client/api';

const ENDS = '2026-12-31T22:59:59.000Z';
const date = (iso: string) => new Date(iso).toLocaleDateString('en', { dateStyle: 'long' });
const state = (status: LicenceState['status'], extra: Partial<LicenceState> = {}): LicenceState => ({
  status, required: status !== 'not_required', serial: 'ORQ-7K2M-9QXP', name: 'Kiss Péter', channel: 'friend', endsAt: ENDS, ...extra,
});

afterEach(() => localStorage.clear());

describe('licence card', () => {
  it('shows a perpetual licence: whose it is, until when updates are included, and the code', () => {
    const onChange = vi.fn();
    const sup = '2027-10-25T10:00:00.000Z';
    const card = licenceCard(state('valid', { plan: 'perpetual', endsAt: null, supportUntil: sup, code4: 'JKMN' }), onChange, () => Date.parse('2026-12-01T12:00:00Z'));
    expect(card.querySelector('h2')?.textContent).toBe('Licence');
    expect([...card.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['Licensed to Kiss Péter.', `Updates included until ${date(sup)}`, 'Code …JKMN']);
    (card.querySelector('button') as HTMLButtonElement).click();
    expect(card.querySelector('button')?.textContent).toBe('Change licence');
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('shows a trial with its days left, and a key from before codes by its serial', () => {
    const card = licenceCard(state('ending', { name: null, plan: 'trial' }), () => undefined, () => Date.parse('2026-12-30T12:00:00Z'));
    expect([...card.querySelectorAll('p')].map((p) => p.textContent)).toEqual([`Trial until ${date(ENDS)}`, 'Days left: 2.', 'Key ORQ-7K2M-9QXP']);
  });

  it('explains free local use and lets the owner activate an optional service', () => {
    const change = vi.fn();
    const card = licenceCard(state('not_required', { serial: null, name: null, channel: null, endsAt: null }), change);
    expect(card.textContent).toContain('Solo');
    expect(card.textContent).toContain('Free community edition');
    card.querySelector('button')!.click();
    expect(change).toHaveBeenCalledOnce();
  });

  it.each(['remote', 'team'] as const)('shows %s as a service rather than a trial', (plan) => {
    const card = licenceCard(state('valid', { required: false, plan }), () => undefined);
    expect(card.textContent).toContain(plan === 'team' ? 'Team' : 'Remote');
    expect(card.textContent).not.toContain('Trial');
    expect(card.textContent).not.toContain('Free community edition');
  });

  it('distinguishes a lapsed subscription from access to local work', () => {
    const card = licenceCard(state('ended', { required: false, plan: 'annual' }), () => undefined);
    expect(card.textContent).toContain('Solo');
    expect(card.textContent).toContain('expired');
    expect(card.textContent).toContain('ORQ-7K2M-9QXP');
  });
});

describe('licence banner', () => {
  const make = (now = () => Date.parse('2026-12-29T10:00:00Z')) => {
    const onEnterKey = vi.fn();
    const banner = new LicenceBanner({ storage: localStorage, now, onEnterKey, setOffset: () => undefined, measure: () => 40 });
    return { banner, onEnterKey };
  };

  it('shows only while the key is ending', () => {
    const { banner, onEnterKey } = make();
    for (const status of ['valid', 'ended', 'withdrawn', 'missing', 'not_required'] as const) {
      banner.update(state(status));
      expect(banner.el.hidden).toBe(true);
    }
    banner.update(state('ending'));
    expect(banner.el.hidden).toBe(false);
    expect(banner.el.textContent).toContain(`Your licence key ends on ${date(ENDS)}.`);
    (banner.el.querySelector('.cai-update-banner__primary') as HTMLButtonElement).click();
    expect(onEnterKey).toHaveBeenCalledOnce();
  });

  it.each(['remote', 'team'] as const)('keeps the same %s key at monthly renewal', (plan) => {
    const { banner } = make();
    banner.update(state('ending', { plan: 'trial' }));
    banner.update(state('ending', { plan, required: false }));
    expect(banner.el.hidden).toBe(true);
    for (const status of ['valid', 'ending', 'ended'] as const) {
      const card = licenceCard(state(status, { plan, required: false }), vi.fn());
      const link = card.querySelector('a');
      expect(link?.getAttribute('href')).toBe('https://orqestria.com/account/workspaces?lang=en');
      expect(link?.textContent).toBe('Manage subscription');
      expect(card.textContent).not.toContain('Days left');
      expect(card.textContent).toContain('Solo');
    }
  });

  it('Later hides it for a day', () => {
    let now = Date.parse('2026-12-29T10:00:00Z');
    const { banner } = make(() => now);
    banner.update(state('ending'));
    (banner.el.querySelectorAll('button')[1] as HTMLButtonElement).click();
    expect(banner.el.hidden).toBe(true);
    expect(localStorage.getItem(LICENCE_SNOOZE_KEY)).not.toBeNull();
    // A new bar on the same storage remembers it.
    const again = new LicenceBanner({ storage: localStorage, now: () => now, onEnterKey: () => undefined, setOffset: () => undefined, measure: () => 40 });
    again.update(state('ending'));
    expect(again.el.hidden).toBe(true);
    now += 24 * 60 * 60_000 + 1;
    again.update(state('ending'));
    expect(again.el.hidden).toBe(false);
  });
});

describe('licence texts with a date', () => {
  it('never put a second full stop after a Hungarian or German date, which ends with its own', async () => {
    const { m } = await import('@orqestria/i18n');
    const { licenceDate } = await import('../app/licenceCard');
    for (const locale of ['en', 'hu', 'de']) {
      localStorage.setItem('orqestria.locale', locale);
      const date = licenceDate(ENDS);
      const texts = [
        m.licence_window_text_ended({ date }),
        m.licence_banner_text({ date }),
        m.licence_window_text_not_covered({ date }),
        m.licence_window_device_seen({ date }),
        m.licence_window_done_perpetual({ name: 'Kiss Péter', date }),
        m.licence_window_done_perpetual_unnamed({ date }),
        m.licence_window_done_trial({ name: 'Kiss Péter', date }),
        m.licence_window_done_trial_unnamed({ date }),
        m.licence_card_updates_until({ date }),
        m.licence_card_trial_until({ date }),
      ];
      for (const text of texts) expect(text, `${locale}: ${text}`).not.toMatch(/\.\./);
    }
  });
});


describe('purchased licence display', () => {
  it('identifies an annual licence without trial wording', () => {
    const card = licenceCard(state('valid', { plan: 'annual' }), () => undefined);
    expect(card.textContent).toContain('Licence valid until');
    expect(card.textContent).not.toContain('Trial');
  });
  it('explains lifetime use and unlimited updates without a fabricated date', () => {
    const card = licenceCard(state('valid', { plan: 'lifetime', endsAt: null, supportUntil: null }), () => undefined);
    expect(card.textContent).toContain('Lifetime licence with unlimited updates');
    expect(card.textContent).not.toContain('Trial');
  });
});
