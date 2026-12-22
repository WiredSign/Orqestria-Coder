import { getLocale, m } from '@orqestria/i18n';
import { describe, expect, it, vi } from 'vitest';
import type { UpdateAction } from '../app/updateActions';
import { SNOOZE_KEY, SNOOZE_MS, UpdateBanner } from '../app/updateBanner';
import type { LatestRelease, UpdateState } from '../src/client/api';

function release(version: string): LatestRelease {
  const base = `https://orqestria.com/download/${version}`;
  return { version, commit: 'def5678', date: '2026-11-02', notes: { en: `${base}/notes/en.html`, hu: `${base}/notes/hu.html`, de: `${base}/notes/de.html` }, download: `${base}/notes/en.html` };
}

function state(version: string | null, available = version !== null): UpdateState {
  return { current: '0.5.558', currentLabel: '0.5.558 (abc1234)', enabled: true, checkedAt: '2026-11-02T10:00:00.000Z', failed: false, latest: version ? release(version) : null, available };
}

function memoryStorage() {
  const data = new Map<string, string>();
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

const action = () => ({ kind: 'download' as const, run: vi.fn<UpdateAction['run']>() });
const buttons = (banner: UpdateBanner) => [...banner.el.querySelectorAll('button')];
const later = (banner: UpdateBanner) => buttons(banner).find((b) => b.textContent === m.update_banner_later())!;

describe('the update banner', () => {
  it('stays hidden while nothing newer is out', () => {
    const banner = new UpdateBanner({ action: action(), storage: memoryStorage() });
    banner.update(state(null));
    expect(banner.el.hidden).toBe(true);
    banner.update(state('0.5.558', false));
    expect(banner.el.hidden).toBe(true);
  });

  it('names the new version and offers the action', () => {
    const act = action();
    const banner = new UpdateBanner({ action: act, storage: memoryStorage() });
    const s = state('0.5.571');
    banner.update(s);
    expect(banner.el.hidden).toBe(false);
    expect(banner.el.getAttribute('role')).toBe('status');
    expect(banner.el.getAttribute('aria-label')).toBe(m.update_banner_label());
    expect(banner.el.textContent).toContain(m.update_available({ version: '0.5.571' }));
    const primary = buttons(banner).find((b) => b.textContent === m.update_action_download())!;
    primary.click();
    expect(act.run).toHaveBeenCalledWith(s);
  });

  it('links the release notes in the page language', () => {
    const banner = new UpdateBanner({ action: action(), storage: memoryStorage() });
    banner.update(state('0.5.571'));
    const link = banner.el.querySelector('a')!;
    expect(link.textContent).toBe(m.update_banner_notes());
    expect(link.getAttribute('href')).toBe(release('0.5.571').notes[getLocale() as 'en' | 'hu' | 'de']);
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it('offers no notes for a release that came out without them', () => {
    const banner = new UpdateBanner({ action: action(), storage: memoryStorage() });
    banner.update({ ...state('0.5.572'), latest: { ...release('0.5.572'), described: false } });
    expect(banner.el.hidden).toBe(false);
    expect(banner.el.querySelector('a')).toBeNull();
    expect(banner.el.textContent).toContain(m.update_available({ version: '0.5.572' }));
    expect(banner.el.textContent).not.toContain('null');
  });

  it('Later hides that version for a day', () => {
    let now = 1_000_000;
    const storage = memoryStorage();
    const banner = new UpdateBanner({ action: action(), storage, now: () => now });
    banner.update(state('0.5.571'));
    later(banner).click();
    expect(banner.el.hidden).toBe(true);
    expect(JSON.parse(storage.data.get(SNOOZE_KEY)!)).toEqual({ version: '0.5.571', until: 1_000_000 + SNOOZE_MS });

    const reopened = new UpdateBanner({ action: action(), storage, now: () => now });
    reopened.update(state('0.5.571'));
    expect(reopened.el.hidden).toBe(true);
    reopened.update(state('0.5.572'));
    expect(reopened.el.hidden).toBe(false);

    now += SNOOZE_MS + 1;
    reopened.update(state('0.5.571'));
    expect(reopened.el.hidden).toBe(false);
  });

  it('keeps itself as it is when the same version is offered again', () => {
    const act = action();
    const banner = new UpdateBanner({ action: act, storage: memoryStorage() });
    banner.update(state('0.5.571'));
    const primary = buttons(banner)[0]!;
    const again = state('0.5.571');
    banner.update(again);
    expect(buttons(banner)[0]).toBe(primary);
    primary.click();
    expect(act.run).toHaveBeenCalledWith(again);
  });

  it('tells the page how much room it takes', () => {
    const setOffset = vi.fn<(px: number) => void>();
    const banner = new UpdateBanner({ action: action(), storage: memoryStorage(), setOffset, measure: () => 52 });
    banner.update(state('0.5.571'));
    expect(setOffset).toHaveBeenLastCalledWith(52);
    later(banner).click();
    expect(setOffset).toHaveBeenLastCalledWith(0);
    banner.update(state(null));
    expect(setOffset).toHaveBeenLastCalledWith(0);
  });

  it('measures again when its own size changes', () => {
    const setOffset = vi.fn<(px: number) => void>();
    let height = 0;
    let resized: (() => void) | undefined;
    const banner = new UpdateBanner({ action: action(), storage: memoryStorage(), setOffset, measure: () => height, observeSize: (_el, cb) => { resized = cb; } });
    banner.update(state('0.5.571'));
    expect(setOffset).toHaveBeenLastCalledWith(0);
    height = 76;
    resized!();
    expect(setOffset).toHaveBeenLastCalledWith(76);
  });

  it('Later still works when storage throws', () => {
    const storage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    const banner = new UpdateBanner({ action: action(), storage });
    banner.update(state('0.5.571'));
    expect(banner.el.hidden).toBe(false);
    later(banner).click();
    expect(banner.el.hidden).toBe(true);
    banner.update(state('0.5.571'));
    expect(banner.el.hidden).toBe(true);
  });

  it('offers Renew updates for a version past support, and opens the renewal page instead of updating', () => {
    const act = action();
    const open = vi.fn();
    const banner = new UpdateBanner({ action: act, storage: memoryStorage(), openUrl: open });
    banner.update({ ...state('0.5.571'), covered: false, renewUrl: 'https://orqestria.com/price' });
    expect(banner.el.textContent).toContain(m.update_renew_text({ version: '0.5.571' }));
    const renew = buttons(banner).find((b) => b.textContent === m.update_renew())!;
    renew.click();
    expect(open).toHaveBeenCalledWith('https://orqestria.com/price');
    expect(act.run).not.toHaveBeenCalled();
  });
});

describe('the update banner while the app updates itself', () => {
  const restart = () => vi.fn();
  function banner(o: { restart?: () => void; retry?: () => void } = {}) {
    return new UpdateBanner({ action: action(), storage: memoryStorage(), ...o });
  }
  const bar = (b: UpdateBanner) => b.el.querySelector<HTMLElement>('.cai-update-banner__progress');

  it('shows how far the download got, also for a version snoozed with Later', () => {
    const b = banner();
    b.update(state('0.5.571'));
    later(b).click();
    b.progress({ phase: 'downloading', version: '0.5.571', percent: 42 });
    expect(b.el.hidden).toBe(false);
    expect(b.el.dataset.phase).toBe('downloading');
    expect(b.el.textContent).toContain(m.update_downloading({ version: '0.5.571' }));
    expect(b.el.textContent).toContain('42%');
    const track = bar(b)!;
    expect(track.getAttribute('role')).toBe('progressbar');
    expect(track.getAttribute('aria-valuenow')).toBe('42');
    expect(track.style.getPropertyValue('--cai-update-progress')).toBe('42%');
    expect(buttons(b)).toHaveLength(0);
  });

  it('runs on its own without a known size', () => {
    const b = banner();
    b.progress({ phase: 'downloading', version: '0.5.571', percent: null });
    expect(bar(b)!.hasAttribute('aria-valuenow')).toBe(false);
    expect(b.el.textContent).not.toContain('%');
  });

  it('says it checks the signature', () => {
    const b = banner();
    b.progress({ phase: 'verifying', version: '0.5.571' });
    expect(b.el.textContent).toContain(m.update_verifying());
  });

  it('offers Restart now once the new version is ready, and Later keeps it for the next quit', () => {
    const r = restart();
    const b = banner({ restart: r });
    b.progress({ phase: 'ready', version: '0.5.571' });
    expect(b.el.textContent).toContain(m.update_ready({ version: '0.5.571' }));
    expect(b.el.textContent).toContain(m.update_ready_detail());
    buttons(b).find((x) => x.textContent === m.update_restart_now())!.click();
    expect(r).toHaveBeenCalledOnce();
    b.progress({ phase: 'ready', version: '0.5.571' });
    later(b).click();
    expect(b.el.hidden).toBe(true);
  });

  it('offers Try again when it did not finish', () => {
    const retry = vi.fn();
    const b = banner({ retry });
    b.progress({ phase: 'failed', version: '0.5.571' });
    expect(b.el.textContent).toContain(m.update_failed());
    buttons(b).find((x) => x.textContent === m.update_try_again())!.click();
    expect(retry).toHaveBeenCalledOnce();
  });

  it('says it restarts, with nothing left to click', () => {
    const b = banner();
    b.progress({ phase: 'restarting', version: '0.5.571' });
    expect(b.el.textContent).toContain(m.update_restarting({ version: '0.5.571' }));
    expect(buttons(b)).toHaveLength(0);
  });

  it('keeps the progress on screen when the runtime repeats its offer', () => {
    const b = banner();
    b.progress({ phase: 'downloading', version: '0.5.571', percent: 10 });
    b.update(state('0.5.571'));
    expect(b.el.dataset.phase).toBe('downloading');
  });
});


it('links the matching source next to the update', () => {
  const sourceUrl = 'https://orqestria.com/download/0.5.571/Orqestria-0.5.571-source.tar.gz';
  const s = state('0.5.571');
  const banner = new UpdateBanner({ action: action() });
  banner.update(s);
  const el = banner.el;
  Object.assign(s.latest!, { sourceUrl });
  banner.update(s);
  expect(el.querySelector('a[href="' + sourceUrl + '"]')?.textContent).toBe(m.update_source());
  s.latest!.sourceUrl = sourceUrl.replaceAll('0.5.571', '0.5.570');
  banner.update(s);
  expect(el.textContent).not.toContain(m.update_source());
});
