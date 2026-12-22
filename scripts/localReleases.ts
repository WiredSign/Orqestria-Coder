/**
 * The releases kept on the computer that publishes (scripts/publish.ts): each is about 2 GB under
 * release/, so publishing removes all but the newest few. The source maps stay, and so does a build
 * newer than the published one, which another session may be making. The kept installers also give
 * packages/mac/scripts/buildWindows.ts a missing WSL image back.
 */
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions } from '../packages/server/src/version.ts';

const RELEASE_ENTRY = /^(?:orqestria-)?(\d+\.\d+\.\d+)(?:\.tar\.gz(?:\.sha256)?)?$/;

/** Removes from `dir` every release but the newest `keep` up to `published`; returns the removed versions, newest first. */
export function pruneLocalReleases(dir: string, published: string, keep: number): string[] {
  const entries = readdirSync(dir).flatMap((name) => {
    const version = RELEASE_ENTRY.exec(name)?.[1];
    return version && compareVersions(version, published) <= 0 ? [{ name, version }] : [];
  });
  const old = [...new Set(entries.map((entry) => entry.version))].sort((a, b) => compareVersions(b, a)).slice(keep);
  for (const { name, version } of entries) if (old.includes(version)) rmSync(join(dir, name), { recursive: true, force: true });
  return old;
}
