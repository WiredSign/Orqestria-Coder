import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchStatuses, fixedIn, ReportedProblems } from '../src/reportStatus.ts';

const DAY = 24 * 60 * 60 * 1000;
const ref = (i: number) => `3f2b8c1d-4e5a-4b6c-9d7e-${String(i).padStart(12, '0')}`;

describe('the problems this machine reported', () => {
  const dirs: string[] = [];
  const file = () => {
    const dir = mkdtempSync(join(tmpdir(), 'reported-'));
    dirs.push(dir);
    return join(dir, 'reported-problems.json');
  };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('keeps the newest fifty and asks about each one still open', () => {
    let now = 1_000_000;
    const path = file();
    const reported = new ReportedProblems(path, () => now);
    for (let i = 1; i <= 52; i++) { reported.add(ref(i), '0.5.2426'); now += 1000; }
    const open = new ReportedProblems(path, () => now).pending();
    expect(open).toHaveLength(50);
    expect(open).not.toContain(ref(1));
    expect(open).toContain(ref(52));
  });

  it('forgets a report after ninety days', () => {
    let now = 1_000_000;
    const reported = new ReportedProblems(file(), () => now);
    reported.add(ref(1), '0.5.2426');
    now += 91 * DAY;
    expect(reported.pending()).toEqual([]);
  });

  it('tells about a fix once, and then stops asking', () => {
    const path = file();
    const reported = new ReportedProblems(path, () => 1_000_000);
    reported.add(ref(1), '0.5.2426');
    reported.add(ref(2), '0.5.2426');
    const fixed = reported.settle({ [ref(1)]: { state: 'fixed', version: '0.5.2430' }, [ref(2)]: { state: 'received' } });
    expect(fixed).toEqual([{ reference: ref(1), state: 'fixed', version: '0.5.2430' }]);
    expect(reported.settle({ [ref(1)]: { state: 'fixed', version: '0.5.2430' } })).toEqual([]);
    expect(new ReportedProblems(path, () => 1_000_000).pending()).toEqual([ref(2)]);
  });

  it('keeps asking while a report reads unknown, and starts clean from a damaged file', () => {
    const path = file();
    const reported = new ReportedProblems(path, () => 1_000_000);
    reported.add(ref(1), '0.5.2426');
    expect(reported.settle({ [ref(1)]: { state: 'unknown' } })).toEqual([]);
    expect(reported.pending()).toEqual([ref(1)]);
    writeFileSync(path, '{not json');
    expect(new ReportedProblems(path, () => 1_000_000).pending()).toEqual([]);
  });

  it('is written for this account only', () => {
    const path = file();
    new ReportedProblems(path, () => 1).add(ref(1), '0.5.2426');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ reports: [{ reference: ref(1), version: '0.5.2426', at: 1 }] });
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe('asking orqestria.com', () => {
  it('asks only for the given references, and nothing when there are none', async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ statuses: { [ref(1)]: { state: 'fixed', version: '0.5.2430' } } }) }));
    expect(await fetchStatuses([], { fetch })).toEqual({});
    expect(fetch).not.toHaveBeenCalled();
    expect(await fetchStatuses([ref(1)], { fetch })).toEqual({ [ref(1)]: { state: 'fixed', version: '0.5.2430' } });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, { method: string; body: string; credentials: string }];
    expect(url).toBe('https://orqestria.com/api/desktop/problem-reports/status');
    expect(init.credentials).toBe('omit');
    expect(JSON.parse(init.body)).toEqual({ references: [ref(1)] });
  });

  it('changes nothing when the answer fails or does not fit', async () => {
    expect(await fetchStatuses([ref(1)], { fetch: async () => { throw new Error('offline'); } })).toEqual({});
    expect(await fetchStatuses([ref(1)], { fetch: async () => ({ ok: false, status: 429, json: async () => ({}) }) })).toEqual({});
    const odd = await fetchStatuses([ref(1), ref(2)], { fetch: async () => ({ ok: true, status: 200, json: async () => ({ statuses: {
      [ref(1)]: { state: 'fixed', version: '<b>' },
      [ref(2)]: { state: 'gone' },
      [ref(3)]: { state: 'fixed', version: '0.5.2430' },
    } }) }) });
    expect(odd).toEqual({});
  });
});

describe('what the person is told', () => {
  it('offers the update only when this machine can download a version that has the fix', () => {
    const offer = { version: '0.5.2430' };
    expect(fixedIn('0.5.2430', '0.5.2426', offer)).toEqual({ version: '0.5.2430', update: true });
    expect(fixedIn('0.5.2430', '0.5.2430', null)).toEqual({ version: '0.5.2430', update: false });
    expect(fixedIn('0.5.2430', '0.5.2500', null)).toEqual({ version: '0.5.2430', update: false });
    expect(fixedIn('0.10.1', '0.9.99', { version: '0.10.1' })).toEqual({ version: '0.10.1', update: true });
    // Not on this platform's feed yet, an older offer, or past the licence's updates: just say it is fixed.
    expect(fixedIn('0.5.2430', '0.5.2426', null)).toEqual({ version: '0.5.2430', update: false });
    expect(fixedIn('0.5.2430', '0.5.2426', { version: '0.5.2428' })).toEqual({ version: '0.5.2430', update: false });
    expect(fixedIn('0.5.2430', '0.5.2426', { version: '0.5.2431', renew: 'https://orqestria.com/renew' })).toEqual({ version: '0.5.2430', update: false });
  });
});
