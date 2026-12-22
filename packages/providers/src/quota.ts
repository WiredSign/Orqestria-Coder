/**
 * quota_if_supported for the CLIs that do not put usage limits in their run output:
 *
 * - Codex writes them to its session files ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl,
 *   `event_msg` lines of type `token_count` with `rate_limits`), `codex exec` sessions included
 *   (verified codex-cli 0.155.0, 2026-10-17). Agent runs therefore keep their session file.
 * - Antigravity answers `agy -p /usage --output-format json` without an agent turn (0 tokens,
 *   agy 1.4.0, 2026-10-17): model groups, each with a weekly and a 5-hour bucket of
 *   `remaining_fraction`. Only the groups the agents' models belong to are reported, so a
 *   nearly used-up Claude group does not hold an agent that runs Gemini.
 *
 * Values are read, never estimated; anything unreadable gives no observation.
 */
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeCode } from './adapters/claude.ts';
import { codexQuota } from './adapters/codex.ts';
import { runProcess, whichBinary } from './process.ts';
import { isRecord, num, parseJsonLines, str, toIso } from './stream.ts';
import type { ProviderId, QuotaObservation } from './types.ts';

export const ANTIGRAVITY_USAGE_ARGS = ['-p', '/usage', '--output-format', 'json'];
const AGY_SOURCE = 'agy -p /usage';
const CODEX_SOURCE = 'codex session token_count';

// ------------------------------------------------------------------ Antigravity

/** "Gemini Models" → "Gemini"; "Claude and GPT models" → "Claude and GPT". */
function groupLabel(name: string): string {
  return name.replace(/\s+models?$/i, '').trim() || name;
}

/**
 * Model families of a group, from "Models within this group: Gemini Flash, Gemini Pro" (the
 * first word of each listed model), else from the group name.
 */
function groupFamilies(group: Record<string, unknown>): string[] {
  const listed = /:\s*(.+)$/.exec(str(group.description) ?? '')?.[1];
  const words = listed
    ? listed.split(',').map((m) => m.trim().split(/\s+/)[0] ?? '')
    : groupLabel(str(group.name) ?? '').split(/\s+/).filter((w) => !/^(and|or)$/i.test(w));
  return [...new Set(words.map((w) => w.toLowerCase().split('-')[0]!).filter(Boolean))];
}

export function parseAntigravityUsage(stdout: string, observedAt: string, models: readonly string[]): QuotaObservation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const data = isRecord(parsed) && isRecord(parsed.command) && isRecord(parsed.command.data) ? parsed.command.data : null;
  if (!data || !Array.isArray(data.groups)) return [];
  const wanted = models.map((m) => m.toLowerCase());
  const out: QuotaObservation[] = [];
  for (const group of data.groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    const families = groupFamilies(group);
    if (wanted.length && !wanted.some((m) => families.some((f) => m.includes(f)))) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      const observation: QuotaObservation = {
        provider: 'antigravity',
        window: `${groupLabel(str(group.name) ?? 'models')} ${str(bucket.window) ?? str(bucket.name) ?? str(bucket.id) ?? 'limit'}`,
        source: AGY_SOURCE,
        observedAt,
      };
      const remaining = num(bucket.remaining_fraction);
      if (remaining !== undefined) observation.usedPercent = Math.max(0, Math.round((1 - remaining) * 1000) / 10);
      const resetsAt = toIso(bucket.reset_time);
      if (resetsAt) observation.resetsAt = resetsAt;
      out.push(observation);
    }
  }
  return out;
}

// ------------------------------------------------------------------ Codex

/** The last rate limits in a Codex session file, stamped with the time Codex wrote them. */
export function codexQuotaFromSession(text: string): QuotaObservation[] {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"rate_limits":{')) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event) || !isRecord(event.payload) || event.payload.type !== 'token_count') continue;
    const observedAt = toIso(event.timestamp);
    if (!observedAt) continue;
    const quota = codexQuota(event.payload.rate_limits, observedAt, CODEX_SOURCE);
    if (quota.length) return quota;
  }
  return [];
}

const TAIL_BYTES = 512 * 1024;
const FILES_TO_READ = 5;

/** Names in a folder, newest first (session folders and files sort by date). */
async function newestNames(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).sort().reverse();
  } catch {
    return [];
  }
}

async function readTail(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    return length < size ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    await handle.close();
  }
}

/**
 * The rate limits Codex last wrote to any of its recent session files (the account's limits, so
 * a session the user ran themselves counts as much as an agent run).
 */
export async function readCodexQuota(options: { home?: string } = {}): Promise<QuotaObservation[]> {
  const sessions = join(options.home ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  // The three newest day folders are enough to find the most recently written files.
  const days: string[] = [];
  for (const year of await newestNames(sessions)) {
    for (const month of await newestNames(join(sessions, year))) {
      for (const day of await newestNames(join(sessions, year, month))) {
        days.push(join(sessions, year, month, day));
        if (days.length >= 3) break;
      }
      if (days.length >= 3) break;
    }
    if (days.length >= 3) break;
  }
  const files: Array<{ path: string; mtime: number }> = [];
  for (const day of days) {
    for (const name of await newestNames(day)) {
      if (!/^rollout-.*\.jsonl$/.test(name)) continue;
      const path = join(day, name);
      try {
        files.push({ path, mtime: (await stat(path)).mtimeMs });
      } catch {
        // Removed meanwhile.
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  let best: QuotaObservation[] = [];
  for (const file of files.slice(0, FILES_TO_READ)) {
    let quota: QuotaObservation[];
    try {
      quota = codexQuotaFromSession(await readTail(file.path));
    } catch {
      continue;
    }
    if (quota.length && (!best.length || Date.parse(quota[0]!.observedAt) > Date.parse(best[0]!.observedAt))) best = quota;
  }
  return best;
}

// ------------------------------------------------------------------ probe

/**
 * Usage limits of one CLI outside a run. `models` are the models its agents use (Antigravity
 * reports per model group). Claude Code reports `rate_limit_event` in its run stream, so probing
 * it sends a minimal tool-less Haiku ping (`smokeArgs`).
 */
export async function probeQuota(provider: ProviderId, options: { cwd: string; models: readonly string[]; timeoutMs?: number; run?: typeof runProcess }): Promise<QuotaObservation[]> {
  if (provider === 'codex') return readCodexQuota();
  if (provider === 'claude-code') {
    const binary = await whichBinary(claudeCode.binary);
    if (!binary) return [];
    const observedAt = new Date().toISOString();
    const run = await (options.run ?? runProcess)(binary, claudeCode.smokeArgs('ok', options.cwd, claudeCode.cheapModel), { cwd: options.cwd, timeoutMs: options.timeoutMs ?? 60_000 });
    return claudeCode.parseRun(parseJsonLines(run.stdout), observedAt).quota;
  }
  if (provider !== 'antigravity') return [];
  const binary = await whichBinary('agy');
  if (!binary) return [];
  const observedAt = new Date().toISOString();
  const run = await (options.run ?? runProcess)(binary, ANTIGRAVITY_USAGE_ARGS, { cwd: options.cwd, timeoutMs: options.timeoutMs ?? 30_000 });
  return run.exitCode === 0 ? parseAntigravityUsage(run.stdout, observedAt, options.models) : [];
}
