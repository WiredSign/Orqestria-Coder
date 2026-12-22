/**
 * Which Orqestria this is: `MAJOR.MINOR.COUNT`, where MAJOR.MINOR is set by hand in the root
 * package.json and COUNT is the number of commits on main, so a later release always has a higher
 * number (Mac app design, "Version number"). A release has it stamped in by the bundler
 * (`__ORQESTRIA_VERSION__`, scripts/bundle.ts); a source checkout asks Git once.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gitSync } from './git.ts';

declare const __ORQESTRIA_VERSION__: { version: string; commit: string; date?: string } | undefined;

export interface RuntimeVersion {
  /** `0.5.558`, or `0.5.0-dev` when Git could not say. */
  version: string;
  /** The short commit hash, when known. */
  commit: string | null;
  /** As people see it: `0.5.558 (6f87d25)`. */
  label: string;
  source: 'release' | 'git' | 'unknown';
  /** The day a release was built (YYYY-MM-DD), which a perpetual licence's support is judged against; null in a checkout. */
  date: string | null;
}

/** The three numbers of a release version; null for anything else, `0.5.0-dev` included. */
export function parseVersion(value: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Orders release versions part by part; an unparsable version sorts below every release. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

export function versionLabel(version: string, commit: string | null): string {
  return commit ? `${version} (${commit})` : version;
}

function runGit(root: string): (args: string[]) => string | null {
  return (args) => gitSync(root, args);
}

/** The version of a source checkout: MAJOR.MINOR from its package.json, COUNT and the hash from Git. */
export function versionFromGit(root: string, git: (args: string[]) => string | null = runGit(root)): RuntimeVersion {
  const declared = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.0.0';
  const [major = '0', minor = '0'] = declared.split('.');
  const count = git(['rev-list', '--count', 'HEAD'])?.trim();
  const commit = git(['rev-parse', '--short=7', 'HEAD'])?.trim();
  if (!count || !/^\d+$/.test(count) || !commit) {
    const version = `${major}.${minor}.0-dev`;
    return { version, commit: null, label: version, source: 'unknown', date: null };
  }
  const version = `${major}.${minor}.${count}`;
  return { version, commit, label: versionLabel(version, commit), source: 'git', date: null };
}

/** A release's version as the bundler stamped it (scripts/bundle.ts); a stamp from before dates has none. */
export function stampedVersion(stamp: { version: string; commit: string; date?: string }): RuntimeVersion {
  return { version: stamp.version, commit: stamp.commit, label: versionLabel(stamp.version, stamp.commit), source: 'release', date: stamp.date ?? null };
}

let cached: RuntimeVersion | undefined;

/** This runtime's version, worked out once. */
export function runtimeVersion(): RuntimeVersion {
  if (cached) return cached;
  if (typeof __ORQESTRIA_VERSION__ !== 'undefined') {
    cached = stampedVersion(__ORQESTRIA_VERSION__);
  } else {
    cached = versionFromGit(resolve(import.meta.dirname, '../../..'));
  }
  return cached;
}
