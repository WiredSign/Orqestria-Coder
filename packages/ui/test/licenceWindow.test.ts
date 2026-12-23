/**
 * The licence window (perpetual licence design, "The licence window"): it covers Orqestria while
 * there is no valid licence, takes an activation code in three boxes (or a long key pasted into
 * them), offers the licence below, moves a licence from another Mac, and offers renewal to a build
 * past the licence's updates.
 */
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { followLicence, LicenceWindow, type LicenceWindowDeps } from '../app/licenceWindow';
import { ApiError, type LicenceOffer, type LicenceState, type UpdateState } from '../src/client/api';

const SUP = '2027-10-25T10:00:00.000Z';
const date = (iso: string) => new Date(iso).toLocaleDateString('en', { dateStyle: 'long' });
const state = (status: LicenceState['status'], extra: Partial<LicenceState> = {}): LicenceState => ({
  status, required: status !== 'not_required', serial: 'ORQ-P3RP-3TV4', name: 'Kiss Péter', channel: 'friend', endsAt: null,
  plan: 'perpetual', supportUntil: SUP, code4: 'JKMN', lastCovered: null, ...extra,
});
const OFFER: LicenceOffer = {
  prices: [{ currency: 'HUF', licence: 350000, renewal: 50000, net: true }, { currency: 'EUR', licence: 900, renewal: 130, net: true }],
  buyUrl: 'https://orqestria.com/price', renewUrl: 'https://orqestria.com/price?renew=1',
  terms: { url: 'https://orqestria.com/terms', version: 't-1' }, privacy: { url: 'https://orqestria.com/privacy', version: 'p-1' },
  support: 'info@contenttrail.com',
};
const noUpdate: UpdateState = { current: '0.5.800', currentLabel: '0.5.800', enabled: true, checkedAt: null, failed: false, latest: null, available: false };
const newer: UpdateState = {
  ...noUpdate, available: true,
  latest: { version: '0.5.900', commit: 'abc', date: '2026-11-02', notes: { en: 'https://x/en', hu: 'https://x/hu', de: 'https://x/de' }, download: 'https://x/dl' },
};

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.removeAttribute('open'); };
});
afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

function make(over: Partial<LicenceWindowDeps> = {}) {
  const deps = {
    activate: vi.fn<LicenceWindowDeps['activate']>(async () => state('valid')),
    move: vi.fn<LicenceWindowDeps['move']>(async () => state('valid')),
    offer: vi.fn<LicenceWindowDeps['offer']>(async () => OFFER),
    action: { kind: 'download' as const, run: vi.fn() },
    openUrl: vi.fn(),
    onActivated: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
  const w = new LicenceWindow(deps);
  document.body.append(w.el);
  return { w, deps, isOpen: () => w.el.hasAttribute('open') };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
it('keeps Solo usable when an optional service expires or is revoked and allows voluntary activation', () => {
  const { w, isOpen } = make();
  for (const status of ['missing', 'ended', 'withdrawn', 'other_device', 'not_covered'] as const) {
    w.update(state(status, { required: false }), noUpdate);
    expect(isOpen(), status).toBe(false);
  }
  w.openChange();
  expect(isOpen()).toBe(true);
  w.update(state('ended', { required: false }), noUpdate);
  w.el.querySelector<HTMLButtonElement>('.cai-licence__cancel')!.click();
  expect(isOpen()).toBe(false);
});
const boxes = (w: LicenceWindow) => [...w.el.querySelectorAll('.cai-code__box')] as HTMLInputElement[];
function typeCode(w: LicenceWindow, code: string): void {
  const [first] = boxes(w);
  first!.value = code;
  first!.dispatchEvent(new Event('input', { bubbles: true }));
}
const button = (w: LicenceWindow, label: string) => [...w.el.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;

describe('licence window', () => {
  it('shows a person without a plan the plans first, with the code below, and keeps the code first for a licence change', async () => {
    const free = make();
    free.w.update(state('not_required', { serial: null, plan: null }), noUpdate);
    free.w.openChange();
    await tick();
    expect(free.w.el.querySelector('h2')?.textContent).toBe(m.licence_window_title_plans());
    const order = (w: LicenceWindow) => {
      const all = [...w.el.querySelectorAll('.cai-licence__plan, .cai-code')];
      return all.map((el) => (el.classList.contains('cai-code') ? 'code' : 'plans'));
    };
    expect(order(free.w)).toEqual(['plans', 'code']);
    expect(free.w.el.textContent).toContain(m.licence_window_have_code());
    expect(free.w.el.textContent).not.toContain(m.licence_window_no_code());
    const licensed = make();
    licensed.w.update(state('valid'), noUpdate);
    licensed.w.openChange();
    await tick();
    expect(order(licensed.w)).toEqual(['code', 'plans']);
  });

  it('opens blocking with the code boxes for missing, ended, withdrawn and other_device, and Escape does not close it', async () => {
    for (const [status, title] of [
      ['missing', m.licence_window_title_activate()],
      ['ended', m.licence_window_title_ended()],
      ['withdrawn', m.licence_window_title_withdrawn()],
      ['other_device', m.licence_window_title_other_device()],
    ] as const) {
      const { w, isOpen } = make();
      w.update(state(status), noUpdate);
      await tick();
      expect(isOpen()).toBe(true);
      expect(w.el.querySelector('h2')?.textContent).toBe(title);
      expect(boxes(w)).toHaveLength(3);
      const cancel = new Event('cancel', { cancelable: true });
      w.el.dispatchEvent(cancel);
      expect(cancel.defaultPrevented).toBe(true);
      expect(isOpen()).toBe(true);
      document.body.replaceChildren();
    }
  });

  it('stays closed for valid, ending and not_required, and closes when a licence arrives elsewhere', () => {
    const { w, isOpen } = make();
    for (const status of ['valid', 'ending', 'not_required'] as const) {
      w.update(state(status), noUpdate);
      expect(isOpen()).toBe(false);
    }
    w.update(state('missing'), noUpdate);
    expect(isOpen()).toBe(true);
    w.update(state('valid'), noUpdate);
    expect(isOpen()).toBe(false);
  });

  it('shows legal links and current packages without advertising cached legacy prices', async () => {
    const { w, deps } = make();
    w.update(state('missing'), noUpdate);
    await tick();
    const text = w.el.textContent ?? '';
    expect(text).toContain(m.licence_window_no_code());
    expect(w.el.querySelector('.cai-licence__plan')?.getAttribute('aria-label')).toBe(m.licence_offer_title());
    for (const value of ['Solo', 'Remote', 'Team', '$12', '$49']) expect(text).toContain(value);
    const huf = new Intl.NumberFormat('en', { style: 'currency', currency: 'HUF', maximumFractionDigits: 0 }).format(350000);
    const eur = new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(900);
    expect(text).not.toContain(m.licence_offer_price_net({ price: huf }));
    expect(text).not.toContain(m.licence_offer_price_net({ price: eur }));
    const links = [...w.el.querySelectorAll('.cai-licence__terms a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['https://orqestria.com/terms', 'https://orqestria.com/privacy']);
    button(w, m.licence_offer_buy())!.click();
    expect(deps.openUrl).toHaveBeenCalledWith('https://orqestria.com/price?plans=self&lang=en');
  });

  it('activates the typed code with the offer versions, then shows the perpetual done line and Continue closes', async () => {
    const { w, deps, isOpen } = make();
    w.update(state('missing'), noUpdate);
    await tick();
    typeCode(w, 'abcdefghjkmn');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(deps.activate).toHaveBeenCalledWith({ code: 'ABCDEFGHJKMN', accepted: { terms: 't-1', privacy: 'p-1' } });
    expect(w.el.textContent).toContain(m.licence_window_done_perpetual({ name: 'Kiss Péter', date: date(SUP) }));
    expect(deps.onActivated).toHaveBeenCalledWith(state('valid'));
    w.update(state('valid'), noUpdate);
    expect(isOpen()).toBe(true);
    button(w, m.licence_window_continue())!.click();
    expect(isOpen()).toBe(false);
    expect(deps.onClose).toHaveBeenCalledOnce();
  });

  it('asks beside the terms whether errors may be reported, unticked, and saves the choice once the code is accepted', async () => {
    const set = vi.fn(async () => undefined);
    const { w } = make({ errorReports: { current: async () => false, set } });
    w.update(state('missing'), noUpdate);
    await tick();
    const box = w.el.querySelector<HTMLInputElement>('.cai-licence__reports input[type="checkbox"]')!;
    expect(box).not.toBeNull();
    expect(box.checked).toBe(false);
    expect(w.el.querySelector('.cai-licence__reports')?.textContent).toContain(m.licence_window_error_reports());
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    typeCode(w, 'abcdefghjkmn');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(set).toHaveBeenCalledWith(true);
  });

  it('shows a yes already given, and leaves the setting alone when the code is not accepted', async () => {
    const set = vi.fn(async () => undefined);
    const { w } = make({ errorReports: { current: async () => true, set }, activate: vi.fn(async () => { throw new Error('nope'); }) });
    w.update(state('missing'), noUpdate);
    await tick();
    expect(w.el.querySelector<HTMLInputElement>('.cai-licence__reports input')!.checked).toBe(true);
    typeCode(w, 'abcdefghjkmn');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(set).not.toHaveBeenCalled();
  });

  it('says a trial is a trial when it is done', async () => {
    const ends = '2026-11-20T10:00:00.000Z';
    const { w } = make({ activate: vi.fn(async () => state('valid', { plan: 'trial', supportUntil: null, endsAt: ends })) });
    w.update(state('missing'), noUpdate);
    await tick();
    typeCode(w, 'ABCDEFGHJKMN');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(w.el.textContent).toContain(m.licence_window_done_trial({ name: 'Kiss Péter', date: date(ends) }));
  });

  it.each(['annual', 'lifetime'] as const)('confirms a paid %s licence without trial wording', async (plan) => {
    const ends = plan === 'annual' ? '2027-11-20T10:00:00.000Z' : null;
    const { w } = make({ activate: vi.fn(async () => state('valid', { plan, supportUntil: null, endsAt: ends })) });
    w.update(state('missing'), noUpdate);
    await tick();
    typeCode(w, 'ABCDEFGHJKMN');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(w.el.textContent).not.toContain('Trial');
    expect(w.el.textContent).not.toContain('Invalid Date');
    expect(w.el.textContent).toContain(plan === 'annual' ? 'Licence valid until' : 'Lifetime licence with unlimited updates');
  });

  it('asks for the whole code before asking the server', async () => {
    const { w, deps } = make();
    w.update(state('missing'), noUpdate);
    await tick();
    typeCode(w, 'ABCD');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(deps.activate).not.toHaveBeenCalled();
    expect(w.el.querySelector('[role="alert"]')?.textContent).toBe(m.licence_window_code_incomplete());
  });

  it('lists the two Macs on too_many_devices and moves the licence to this one', async () => {
    const devices = [{ id: 'd1', name: 'iMac', lastSeen: '2026-10-20T10:00:00Z' }, { id: 'd2', name: 'MacBook', lastSeen: null }];
    const { w, deps } = make({ activate: vi.fn(async () => { throw new ApiError(400, 'validation_error', 'This code is already active on two Macs.', { reason: 'too_many_devices', devices }); }) });
    w.update(state('missing'), noUpdate);
    await tick();
    typeCode(w, 'ABCDEFGHJKMN');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(w.el.querySelector('[role="alert"]')?.textContent).toBe('This code is already active on two Macs.');
    expect(w.el.textContent).toContain('iMac');
    expect(w.el.textContent).toContain('MacBook');
    const moves = [...w.el.querySelectorAll('.cai-licence__move')] as HTMLButtonElement[];
    expect(moves.map((b) => b.textContent)).toEqual([m.licence_window_move(), m.licence_window_move()]);
    moves[0]!.click();
    await tick();
    expect(deps.move).toHaveBeenCalledWith({ code: 'ABCDEFGHJKMN', fromDeviceId: 'd1', accepted: { terms: 't-1', privacy: 'p-1' } });
    expect(w.el.textContent).toContain(m.licence_window_done_perpetual({ name: 'Kiss Péter', date: date(SUP) }));
  });

  it('keeps the typed code when the server cannot be reached', async () => {
    const { w } = make({ activate: vi.fn(async () => { throw new ApiError(400, 'validation_error', "The activation server can't be reached.", { reason: 'unreachable' }); }) });
    w.update(state('missing'), noUpdate);
    await tick();
    typeCode(w, 'ABCDEFGHJKMN');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(w.el.querySelector('[role="alert"]')?.textContent).toBe("The activation server can't be reached.");
    expect(boxes(w).map((b) => b.value)).toEqual(['ABCD', 'EFGH', 'JKMN']);
  });

  it('offline with no offer: Buy still opens the price page, and activation says the server cannot be reached', async () => {
    const { w, deps } = make({ offer: vi.fn(async () => null) });
    w.update(state('missing'), noUpdate);
    await tick();
    expect(w.el.textContent).not.toContain(m.licence_offer_price_net({ price: '' }).trim());
    button(w, m.licence_offer_buy())!.click();
    expect(deps.openUrl).toHaveBeenCalledWith('https://orqestria.com/price?plans=self&lang=en');
    typeCode(w, 'ABCDEFGHJKMN');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(deps.activate).not.toHaveBeenCalled();
    expect(w.el.querySelector('[role="alert"]')?.textContent).toBe(m.licence_window_offline());
  });

  it('a pasted long key still activates', async () => {
    const { w, deps } = make();
    w.update(state('missing'), noUpdate);
    await tick();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => 'ORQ1.aaa.bbb.ccc' } });
    boxes(w)[0]!.dispatchEvent(event);
    await tick();
    expect(deps.activate).toHaveBeenCalledWith({ key: 'ORQ1.aaa.bbb.ccc' });
  });

  it('offers renewal and the last covered download to a build past support, without boxes', async () => {
    const { w, deps } = make();
    w.update(state('not_covered', { lastCovered: { version: '0.5.940', download: 'https://x/0.5.940.dmg' } }), noUpdate);
    await tick();
    expect(w.el.querySelector('h2')?.textContent).toBe(m.licence_window_title_not_covered());
    expect(w.el.textContent).toContain(m.licence_window_text_not_covered({ date: date(SUP) }));
    expect(boxes(w)).toHaveLength(0);
    button(w, m.update_renew())!.click();
    expect(deps.openUrl).toHaveBeenCalledWith('https://orqestria.com/price?renew=1');
    button(w, m.licence_window_download({ version: '0.5.940' }))!.click();
    expect(deps.openUrl).toHaveBeenCalledWith('https://x/0.5.940.dmg');
    button(w, m.licence_window_other_code())!.click();
    expect(boxes(w)).toHaveLength(3);
  });

  it('offers a newer version inside the blocking window', async () => {
    const { w, deps } = make();
    w.update(state('ended', { plan: 'trial', supportUntil: null, endsAt: '2026-10-01T10:00:00.000Z' }), newer);
    await tick();
    expect(w.el.textContent).toContain(m.update_available({ version: '0.5.900' }));
    (w.el.querySelector('.cai-licence__update') as HTMLButtonElement).click();
    expect(deps.action.run).toHaveBeenCalledWith(newer);
  });

  it('opens closable from Change licence, with Cancel, and tells the System page once a code is accepted', async () => {
    const { w, isOpen } = make();
    w.update(state('valid'), noUpdate);
    const after = vi.fn();
    w.openChange(after);
    await tick();
    expect(isOpen()).toBe(true);
    expect(w.el.querySelector('h2')?.textContent).toBe(m.licence_window_title_change());
    const cancel = new Event('cancel', { cancelable: true });
    w.el.dispatchEvent(cancel);
    expect(isOpen()).toBe(false);
    w.openChange(after);
    await tick();
    typeCode(w, 'ABCDEFGHJKMN');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(after).toHaveBeenCalledOnce();
  });

  it('leaves the window alone while the follow repeats the same state, so focus and typing stay', async () => {
    const { w } = make();
    w.update(state('missing'), noUpdate);
    await tick();
    const title = w.el.querySelector('h2');
    const first = boxes(w)[0]!;
    first.value = 'AB';
    first.focus();
    w.update(state('missing'), noUpdate);
    await tick();
    expect(w.el.querySelector('h2')).toBe(title);
    expect(document.activeElement).toBe(first);
    expect(first.value).toBe('AB');
  });

  it('follows the runtime every minute and keeps going after a failed look', async () => {
    vi.useFakeTimers();
    const load = vi.fn<() => Promise<LicenceState>>().mockRejectedValueOnce(new Error('restarting')).mockResolvedValue(state('valid'));
    const apply = vi.fn();
    const stop = followLicence({ load, apply });
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(apply).toHaveBeenCalledWith(state('valid'));
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('reads the offer again before activating, so changed terms are the ones accepted', async () => {
    const newerTerms = { ...OFFER, terms: { ...OFFER.terms, version: 't-2' } };
    const offer = vi.fn<LicenceWindowDeps['offer']>().mockResolvedValueOnce(OFFER).mockResolvedValue(newerTerms);
    const { w, deps } = make({ offer });
    w.update(state('missing'), noUpdate);
    await tick();
    typeCode(w, 'ABCDEFGHJKMN');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(deps.activate).toHaveBeenCalledWith({ code: 'ABCDEFGHJKMN', accepted: { terms: 't-2', privacy: 'p-1' } });
  });

  it('does not say Activated when the code gives a licence that still does not cover this build', async () => {
    const { w, isOpen } = make({ activate: vi.fn(async () => state('not_covered', { supportUntil: '2026-01-01T00:00:00.000Z' })) });
    w.update(state('not_covered'), noUpdate);
    await tick();
    button(w, m.licence_window_other_code())!.click();
    typeCode(w, 'ABCDEFGHJKMN');
    button(w, m.licence_window_activate())!.click();
    await tick();
    expect(isOpen()).toBe(true);
    expect(w.el.textContent).not.toContain(m.licence_window_done_title());
    expect(w.el.querySelector('h2')?.textContent).toBe(m.licence_window_title_not_covered());
  });
});
