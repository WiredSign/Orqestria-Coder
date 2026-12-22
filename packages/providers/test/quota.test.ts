/**
 * Quota sources outside the run stream, against real CLI output captured on 2026-10-17
 * (agy 1.4.0 `/usage`; a sanitized codex-cli 0.155.0 `codex exec` session file).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { adapters, codexQuotaFromSession, parseAntigravityUsage, readCodexQuota } from '../src/index.ts';

const fixture = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name), 'utf8');
const observedAt = '2026-10-17T05:25:00.000Z';

describe('Antigravity /usage', () => {
  const usage = fixture('antigravity-1.4.0-usage.json');

  it('turns the buckets of the group a model belongs to into used percentages', () => {
    expect(parseAntigravityUsage(usage, observedAt, ['gemini-3.8-flash-low'])).toEqual([
      { provider: 'antigravity', window: 'Gemini weekly', usedPercent: 0.5, resetsAt: '2026-10-24T01:23:27.000Z', source: 'agy -p /usage', observedAt },
      { provider: 'antigravity', window: 'Gemini 5h', usedPercent: 1.8, resetsAt: '2026-10-17T06:23:27.000Z', source: 'agy -p /usage', observedAt },
    ]);
  });

  it('leaves out the groups no agent model belongs to', () => {
    const claude = parseAntigravityUsage(usage, observedAt, ['claude-sonnet-4-6']);
    expect(claude.map((q) => [q.window, q.usedPercent])).toEqual([['Claude and GPT weekly', 81.8], ['Claude and GPT 5h', 0]]);
    expect(parseAntigravityUsage(usage, observedAt, ['gpt-oss-120b', 'gemini-4-argon-high'])).toHaveLength(4);
  });

  it('returns nothing for output it cannot read', () => {
    expect(parseAntigravityUsage('Not signed in', observedAt, ['gemini-3.8-flash-low'])).toEqual([]);
    expect(parseAntigravityUsage('{"status":"SUCCESS"}', observedAt, ['gemini-3.8-flash-low'])).toEqual([]);
  });
});

describe('Codex session files', () => {
  let home: string | undefined;
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it('reads the last reported rate limits with the time they were written', () => {
    expect(codexQuotaFromSession(fixture('codex-0.155.0-session-rollout.jsonl'))).toEqual([
      { provider: 'codex', window: 'primary (10080 min)', usedPercent: 5, resetsAt: '2026-10-22T10:02:09.000Z', source: 'codex session token_count', observedAt: '2026-10-17T05:11:01.900Z', plan: 'pro' },
      { provider: 'codex', window: 'secondary (300 min)', usedPercent: 12.5, resetsAt: '2026-10-17T05:20:00.000Z', source: 'codex session token_count', observedAt: '2026-10-17T05:11:01.900Z', plan: 'pro' },
    ]);
  });

  it('carries the plan Codex reports beside its rate limits', () => {
    const line = { timestamp: observedAt, type: 'event_msg', payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: 40, window_minutes: 10080, resets_at: 1792663329 }, secondary: null, credits: null, plan_type: 'plus' } } };
    const quota = codexQuotaFromSession(`${JSON.stringify(line)}\n`);
    expect(quota).toHaveLength(1);
    expect(quota[0]!.plan).toBe('plus');
  });

  it('takes the most recently written session file under CODEX_HOME', async () => {
    home = mkdtempSync(join(tmpdir(), 'codex-home-'));
    const write = (day: string, name: string, percent: number, timestamp: string, mtime: number) => {
      const folder = join(home!, 'sessions', '2026', '10', day);
      mkdirSync(folder, { recursive: true });
      const line = { timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: percent, window_minutes: 10080, resets_at: 1792663329 } } } };
      writeFileSync(join(folder, name), `${JSON.stringify(line)}\n`);
      utimesSync(join(folder, name), mtime, mtime);
    };
    write('16', 'rollout-2026-10-16T22-00-00-a.jsonl', 3, '2026-10-16T22:10:00.000Z', 1_792_190_000);
    write('17', 'rollout-2026-10-17T01-00-00-b.jsonl', 7, '2026-10-17T05:11:00.000Z', 1_792_213_000);
    write('17', 'rollout-2026-10-17T04-00-00-c.jsonl', 6, '2026-10-17T04:30:00.000Z', 1_792_210_000);
    const quota = await readCodexQuota({ home });
    expect(quota).toEqual([expect.objectContaining({ usedPercent: 7, observedAt: '2026-10-17T05:11:00.000Z' })]);
  });

  it('reads nothing when there are no session files', async () => {
    expect(await readCodexQuota({ home: join(tmpdir(), 'no-such-codex-home') })).toEqual([]);
  });

  it('agent runs keep their session file so the rate limits can be read after the run', () => {
    expect(adapters.codex.taskArgs('x', { cwd: '/w', mode: 'workspace_write' })).not.toContain('--ephemeral');
    expect(adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only' })).not.toContain('--ephemeral');
    expect(adapters.codex.smokeArgs('x', '/w')).toContain('--ephemeral');
  });
});
