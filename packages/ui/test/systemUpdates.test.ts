import { m } from '@orqestria/i18n';
import { describe, expect, it, vi } from 'vitest';
import { updatesCard } from '../app/systemUpdates';
import type { UpdateAction } from '../app/updateActions';
import type { LatestRelease, UpdateState } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));

function release(version: string): LatestRelease {
  const base = `https://orqestria.com/download/${version}`;
  return { version, commit: 'def5678', date: '2026-11-02', notes: { en: `${base}/notes/en.html`, hu: `${base}/notes/hu.html`, de: `${base}/notes/de.html` }, download: `${base}/notes/en.html` };
}

function state(over: Partial<UpdateState> = {}): UpdateState {
  return { current: '0.5.558', currentLabel: '0.5.558 (abc1234)', enabled: true, checkedAt: null, failed: false, latest: null, available: false, ...over };
}

const action = () => ({ kind: 'download' as const, run: vi.fn<UpdateAction['run']>() });
const button = (el: HTMLElement, label: string) => [...el.querySelectorAll('button')].find((b) => b.textContent === label);

describe('the Updates card', () => {
  it('names the running version', () => {
    const el = updatesCard({ checkUpdates: vi.fn() }, state(), action());
    expect(el.querySelector('h2')!.textContent).toBe(m.update_card_title());
    expect(el.textContent).toContain(m.update_card_current({ version: '0.5.558 (abc1234)' }));
    expect(el.textContent).toContain(m.update_card_never_checked());
  });

  it('says when orqestria.com could not be reached', () => {
    const el = updatesCard({ checkUpdates: vi.fn() }, state({ failed: true, checkedAt: '2026-11-02T10:00:00.000Z' }), action());
    expect(el.textContent).toContain(m.update_card_failed());
  });

  it('says a source checkout does not look, with no button', () => {
    const el = updatesCard({ checkUpdates: vi.fn() }, state({ enabled: false }), action());
    expect(el.textContent).toContain(m.update_card_disabled());
    expect(button(el, m.update_card_check())).toBeUndefined();
  });

  it('offers a newer version', () => {
    const act = action();
    const s = state({ latest: release('0.5.571'), available: true, checkedAt: '2026-11-02T10:00:00.000Z' });
    const el = updatesCard({ checkUpdates: vi.fn() }, s, act);
    expect(el.textContent).toContain(m.update_available({ version: '0.5.571' }));
    button(el, m.update_action_download())!.click();
    expect(act.run).toHaveBeenCalledWith(s);
  });

  it('checks on demand', async () => {
    let answer!: (s: UpdateState) => void;
    const checkUpdates = vi.fn(() => new Promise<UpdateState>((r) => { answer = r; }));
    const el = updatesCard({ checkUpdates }, state(), action());
    button(el, m.update_card_check())!.click();
    const busy = button(el, m.update_card_checking())!;
    expect(busy.disabled).toBe(true);
    expect(checkUpdates).toHaveBeenCalledOnce();
    answer(state({ checkedAt: '2026-11-02T10:00:00.000Z', latest: release('0.5.558') }));
    await tick();
    expect(el.textContent).toContain(m.update_card_up_to_date());
    expect(button(el, m.update_card_check())!.disabled).toBe(false);
  });

  it('hands what it found on, so the banner shows it at once', async () => {
    const found = state({ checkedAt: '2026-11-02T10:00:00.000Z', latest: release('0.5.571'), available: true });
    const onState = vi.fn();
    const el = updatesCard({ checkUpdates: vi.fn(async () => found) }, state(), action(), onState);
    button(el, m.update_card_check())!.click();
    await tick();
    expect(onState).toHaveBeenCalledWith(found);
  });

  it('keeps the card when the check request fails', async () => {
    const checkUpdates = vi.fn(async () => { throw new Error('offline'); });
    const el = updatesCard({ checkUpdates }, state(), action());
    button(el, m.update_card_check())!.click();
    await tick();
    expect(el.textContent).toContain(m.update_card_failed());
    expect(button(el, m.update_card_check())!.disabled).toBe(false);
  });

  it('offers Renew updates on the card for a version past support', () => {
    const act = action();
    const open = vi.fn();
    const card = updatesCard({ checkUpdates: vi.fn() }, state({ available: true, latest: release('0.5.571'), covered: false, renewUrl: 'https://orqestria.com/price' }), act, undefined, open);
    expect(card.textContent).toContain(m.update_renew_text({ version: '0.5.571' }));
    button(card, m.update_renew())!.click();
    expect(open).toHaveBeenCalledWith('https://orqestria.com/price');
    expect(button(card, m.update_action_download())).toBeUndefined();
  });
});

it('links the matching source next to the update', () => {
  const sourceUrl = 'https://orqestria.com/download/0.5.571/Orqestria-0.5.571-source.tar.gz';
  const latest = { ...release('0.5.571'), sourceUrl };
  const el = updatesCard({ checkUpdates: vi.fn() }, state({ latest, available: true }), action());
  expect(el.querySelector('a[href="' + sourceUrl + '"]')?.textContent).toBeTruthy();
});
