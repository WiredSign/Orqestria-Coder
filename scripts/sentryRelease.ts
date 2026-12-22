/**
 * Registers a published release in the developers' Sentry (orqestria@<version>, with its commit), so an issue
 * Orqestria marked "resolved in the next release" names the version that fixed it, and a person who reported
 * the problem hears that version (docs/superpowers/specs/2026-12-12-person-problem-reports-design.md).
 *
 * The token (scope project:releases) comes from SENTRY_RELEASE_TOKEN or ~/.orqestria/sentry-release-token.
 * Without one the step is skipped; a failure never fails the publish.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type SentryReleaseOutcome = 'registered' | 'skipped' | 'failed';

export function readReleaseToken(): string | undefined {
  const fromEnv = process.env.SENTRY_RELEASE_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const file = join(homedir(), '.orqestria', 'sentry-release-token');
  const fromFile = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  return fromFile || undefined;
}

export async function registerSentryRelease(o: {
  version: string;
  commit: string;
  token: string | undefined;
  apiUrl?: string;
  organization?: string;
  project?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<SentryReleaseOutcome> {
  if (!o.token) return 'skipped';
  const project = o.project ?? 'orqestria';
  const fetchFn = o.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  try {
    const res = await fetchFn(`${o.apiUrl ?? 'https://sentry.io'}/api/0/organizations/${encodeURIComponent(o.organization ?? 'laczkovszki-gabor-ev')}/releases/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${o.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: `${project}@${o.version}`, projects: [project], ref: o.commit }),
      signal: AbortSignal.timeout(20_000),
    });
    // 208: the release already exists, which is what this step wants.
    return res.ok ? 'registered' : 'failed';
  } catch {
    return 'failed';
  }
}
