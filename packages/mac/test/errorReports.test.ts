import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorReports, ERROR_REPORT_URL, readSavedConsent, saveConsent, type ErrorReportConsent } from '../src/errorReports.ts';
import type { Problem } from '../src/problemReport.ts';

const ID = '0b7c2a4e-1f3d-4c5b-9a8e-7d6f5e4c3b2a';
const META = { version: '0.5.2140', platform: 'darwin', arch: 'arm64', os: '15.2', locale: 'hu' };
const problem = (over: Partial<Problem> = {}): Problem => ({ at: '2026-11-22T10:00:00.000Z', source: 'page', code: 'TypeError', message: 'x is undefined\n    at run (app.js:1:2)', ...over });

function make(consent: ErrorReportConsent | null, o: { ok?: boolean; throws?: boolean; now?: () => number } = {}) {
  const fetch = vi.fn(async () => {
    if (o.throws) throw new Error('offline');
    return { ok: o.ok ?? true, status: o.ok === false ? 500 : 202 };
  });
  const reports = new ErrorReports({ consent: async () => consent, meta: META, fetch, ...(o.now ? { now: o.now } : {}) });
  return { reports, fetch };
}

describe('automatic error reports', () => {
  it('sends nothing while the person has not said yes, or the answer is unknown', async () => {
    for (const consent of [null, { enabled: false, installationId: null }]) {
      const { reports, fetch } = make(consent);
      expect(await reports.noted(problem())).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it('sends one already scrubbed problem to orqestria.com, with the anonymous id and nothing else of the person', async () => {
    const { reports, fetch } = make({ enabled: true, installationId: ID });
    expect(await reports.noted(problem())).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, { method: string; body: string; credentials: string }];
    expect(url).toBe(ERROR_REPORT_URL);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit');
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['event', 'installation', 'meta', 'problem', 'v']);
    expect(body.v).toBe(1);
    expect(body.installation).toBe(ID);
    expect(body.event).toMatch(/^[0-9a-f]{32}$/);
    expect(body.meta).toEqual(META);
    expect(body.problem).toEqual(problem());
  });

  it('sends the same problem once an hour and at most twenty an hour, so a loop does not flood', async () => {
    let t = 0;
    const { reports, fetch } = make({ enabled: true, installationId: ID }, { now: () => t });
    await reports.noted(problem());
    await reports.noted(problem({ at: '2026-11-22T10:01:00.000Z' }));
    expect(fetch).toHaveBeenCalledTimes(1);
    t = 61 * 60_000;
    await reports.noted(problem());
    expect(fetch).toHaveBeenCalledTimes(2);
    // The first send left the hour; the one at 61 minutes and nineteen more fill it.
    for (let i = 0; i < 30; i++) await reports.noted(problem({ code: `code_${i}` }));
    expect(fetch).toHaveBeenCalledTimes(21);
    t = 130 * 60_000;
    await reports.noted(problem({ code: 'later' }));
    expect(fetch).toHaveBeenCalledTimes(22);
  });

  it('never throws: an unreachable or refusing server only answers false', async () => {
    expect(await make({ enabled: true, installationId: ID }, { throws: true }).reports.noted(problem())).toBe(false);
    expect(await make({ enabled: true, installationId: ID }, { ok: false }).reports.noted(problem())).toBe(false);
    const failing = new ErrorReports({ consent: async () => { throw new Error('runtime down'); }, meta: META, fetch: vi.fn() });
    expect(await failing.noted(problem())).toBe(false);
  });

  it('a malformed installation id sends nothing', async () => {
    const { reports, fetch } = make({ enabled: true, installationId: 'not-an-id' });
    expect(await reports.noted(problem())).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the last answer for a runtime that cannot start, and drops the id with a no', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'orq-reports-')), 'error-reports.json');
    expect(readSavedConsent(path)).toBeNull();
    saveConsent(path, { enabled: true, installationId: ID });
    expect(readSavedConsent(path)).toEqual({ enabled: true, installationId: ID });
    saveConsent(path, { enabled: false, installationId: ID });
    expect(readSavedConsent(path)).toEqual({ enabled: false, installationId: null });
    writeFileSync(path, '{"enabled":true,"installationId":"x"}');
    expect(readSavedConsent(path)).toBeNull();
  });
});
