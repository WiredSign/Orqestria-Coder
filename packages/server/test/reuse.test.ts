import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as api from '../src/workflow/reuse.ts';
import { git } from '../src/git.ts';
import { scratchDir, makeRepo, cleanup } from './helpers.ts';

let dir: string, repo: string;
beforeEach(async () => { dir = scratchDir(); repo = await makeRepo(dir); });
afterEach(() => cleanup(dir));
function file(path: string, text: string) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); }
const decision = (report: api.ReuseReport, mode = 'reuse') => JSON.stringify({
  mode, reason: 'The existing notifier already provides delivery.',
  candidates: report.candidates.map((c, i) => ({ id: c.id, action: mode === 'new' || i ? 'reject' : mode, reason: i ? 'Only a caller or a test; use its service.' : 'The service owns notification delivery.' })),
});

describe('source-grounded reuse discovery', () => {

  it('excludes secret source filenames and tracked files covered by current ignore rules', async () => {
    file('local/notifier.ts', 'export const notify = "ignored credential";');
    await git(repo, ['add', 'local/notifier.ts']);
    file('.gitignore', 'local/\n');
    file('.env.ts', 'export const notify = "environment credential";');
    file('config/secrets.php', '<?php $notify = "secret credential";');
    file('notifier.ts', 'export const notify = () => true;');
    const report = await api.discoverReuse(repo, ['notify'], ['local/notifier.ts', '.env.ts', 'config/secrets.php']);
    expect(report.candidates.map(c => c.path)).toEqual(['notifier.ts']);
    expect(JSON.stringify(report)).not.toContain('credential');
  });
  it('finds existing implementation, usages and tests with actual file fingerprints', async () => {
    file('src/notices.ts', 'export function notify(message: string) { return deliver(message); }\n');
    file('src/export.ts', "import { notify } from './notices';\nexport function finish() { notify('Export finished'); }\n");
    file('test/notices.test.ts', "import { notify } from '../src/notices';\nit('delivers', () => expect(notify('Done')).toBeTruthy());\n");
    file('src/unrelated.ts', 'export const sum = (a: number, b: number) => a + b;\n');
    const report = await api.discoverReuse(repo, ['notify']);
    expect(report.available).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.candidates.map(c => c.path).sort()).toEqual(['src/export.ts', 'src/notices.ts', 'test/notices.test.ts']);
    expect(report.candidates.every(c => /^[a-f0-9]{64}$/.test(c.hash) && c.snippet.includes('notify'))).toBe(true);
    expect(report.candidates.map(c => c.id)).toHaveLength(new Set(report.candidates.map(c => c.id)).size);
  });

  it('uses roadmap paths as hints even when task words use another language, and supports English follow-up searches', async () => {
    file('lib/mail.ts', 'export function sendNotice() { return queueMail(); }\n');
    const hinted = await api.discoverReuse(repo, ['értesítés küldése'], ['lib/mail.ts']);
    expect(hinted.candidates.map(c => c.path)).toContain('lib/mail.ts');
    const expanded = await api.discoverReuse(repo, ['értesítés küldése', 'sendNotice queueMail']);
    expect(expanded.candidates.map(c => c.path)).toContain('lib/mail.ts');
  });

  it('never reads ignored, secret, generated or symlinked files, including a symlinked directory', async () => {
    file('.gitignore', 'ignored/\n');
    file('ignored/notifier.ts', 'export const notify = "ignored";');
    file('node_modules/notifier.ts', 'export const notify = "vendor";');
    file('dist/notifier.js', 'export const notify = "generated";');
    file('.env', 'notify=secret');
    writeFileSync(join(dir, 'outside.ts'), 'export const notify = "outside secret";');
    symlinkSync(join(dir, 'outside.ts'), join(repo, 'leak.ts'));
    symlinkSync(dir, join(repo, 'linked'));
    file('notifier.ts', 'export const notify = () => true;');
    const report = await api.discoverReuse(repo, ['notify'], ['../outside.ts', 'leak.ts', 'linked/outside.ts', '.env']);
    expect(report.candidates.map(c => c.path)).toEqual(['notifier.ts']);
    expect(JSON.stringify(report)).not.toContain('outside secret');
  });

  it('reports a bounded partial scan honestly and distinguishes unavailable repositories', async () => {
    file('large.ts', 'notify();\n'.repeat(30_000));
    const report = await api.discoverReuse(repo, ['notify']);
    expect(report.complete).toBe(false);
    expect(JSON.stringify(report).length).toBeLessThan(20_000);
    const unavailable = await api.discoverReuse(join(dir, 'missing'), ['notify']);
    expect(unavailable.available).toBe(false);
    expect(unavailable.complete).toBe(false);
  });

  it('requires decisions to assess actual candidates and explain a new implementation', async () => {
    file('notify.ts', 'export function notify() {}');
    const report = await api.discoverReuse(repo, ['notify']);
    expect(api.parseReuseDecision(decision(report), report)).toHaveProperty('decision.mode', 'reuse');
    expect(api.parseReuseDecision('{}', report)).toHaveProperty('error');
    expect(api.parseReuseDecision(JSON.stringify({ mode: 'new', reason: 'Missing scheduling.', candidates: [] }), report)).toHaveProperty('error');
    const forged = JSON.parse(decision(report)); forged.candidates[0].id = 'invented';
    expect(api.parseReuseDecision(JSON.stringify(forged), report)).toHaveProperty('error');
    const extension = JSON.parse(decision(report, 'extend'));
    expect(api.parseReuseDecision(JSON.stringify(extension), report)).toHaveProperty('decision.mode', 'extend');
    const fresh = JSON.parse(decision(report, 'new')); fresh.reason = 'Existing notices have no durable schedule; this task requires a separate scheduler.';
    expect(api.parseReuseDecision(JSON.stringify(fresh), report)).toHaveProperty('decision.mode', 'new');
  });

  it('names what is wrong with a decision, and lets a candidate carry its path', async () => {
    // ugyfelkapu-letolto: a lead was told only "return reuse, extend or new" three times and the task blocked.
    file('notify.ts', 'export function notify() {}');
    const report = await api.discoverReuse(repo, ['notify']);
    // A sound decision that only says too much is shortened, never refused (owner, 2026-11-06: ugyfelkapu stalled on a long limitation).
    const long = JSON.parse(decision(report)); long.reason = 'x'.repeat(1700); long.limitations = 'y'.repeat(1200);
    const clipped = api.parseReuseDecision(JSON.stringify(long), report) as { decision: { reason: string; limitations: string } };
    expect(clipped.decision.reason.length).toBeLessThanOrEqual(1600);
    expect(clipped.decision.limitations.length).toBeLessThanOrEqual(800);
    expect(clipped.decision.limitations.endsWith('…')).toBe(true);
    const short = JSON.parse(decision(report)); short.reason = 'too short';
    expect(api.parseReuseDecision(JSON.stringify(short), report)).toEqual({ error: expect.stringMatching(/reason/) });
    const withPath = JSON.parse(decision(report)); withPath.candidates[0].path = report.candidates[0]!.path;
    const parsed = api.parseReuseDecision(JSON.stringify(withPath), report);
    expect(parsed).toHaveProperty('decision.mode', 'reuse');
    expect(JSON.stringify(parsed)).not.toContain('"path"');
    const builtOn = JSON.parse(decision(report)); builtOn.mode = 'new';
    expect(api.parseReuseDecision(JSON.stringify(builtOn), report)).toEqual({ error: expect.stringContaining('mode extend') });
    builtOn.mode = 'extend';
    expect(api.parseReuseDecision(JSON.stringify(builtOn), report)).toHaveProperty('decision.mode', 'extend');
  });

  it('requires broader search for a no-match decision and accepts bounded query expansion', async () => {
    file('email.ts', 'export function sendNotice() {}');
    const report = await api.discoverReuse(repo, ['értesítés']);
    expect(report.candidates).toEqual([]);
    expect(api.parseReuseDecision(decision(report, 'new'), report)).toHaveProperty('error');
    expect(api.parseReuseDecision('{"queries":["notification notice email"]}', report)).toEqual({ queries: ['notification notice email'] });
    const expanded = await api.discoverReuse(repo, ['értesítés', 'calendar schedule']);
    expect(api.parseReuseDecision(decision(expanded, 'new'), expanded)).toHaveProperty('decision.mode', 'new');
  });

  it('explains the query limit when an inspection requests too many searches', async () => {
    const report = await api.discoverReuse(repo, ['notification']);
    expect(api.parseReuseDecision(JSON.stringify({ queries: ['first search', 'second search', 'third search', 'fourth search'] }), report))
      .toEqual({ error: 'Return one to three additional search queries, each between 3 and 240 characters.' });
  });

  it('rejects changed or removed evidence before it can authorize writing', async () => {
    file('notify.ts', 'export function notify() { return true; }');
    const report = await api.discoverReuse(repo, ['notify']);
    expect(await api.validateReuseReport(repo, report)).toBe(true);
    file('notify.ts', 'export function replacement() {}');
    expect(await api.validateReuseReport(repo, report)).toBe(false);
    const updated = await api.discoverReuse(repo, ['notify']);
    file('other.ts', 'export const added = true;');
    expect(await api.validateReuseReport(repo, updated)).toBe(false);
  });
});

describe('reuse decision prompt', () => {
  it('asks for the reason the person reads in the language of the task description', () => {
    const prompt = api.reusePrompt({ candidates: [] } as unknown as api.ReuseReport, { title: 'Építs portfóliókezelőt', description: 'Az ügynököknek.', acceptance: [] });
    expect(prompt).toContain('write both "reason" values in the language of the task description');
  });
});
