/** Publishing keeps the newest few releases on the publishing computer (scripts/localReleases.ts). */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pruneLocalReleases } from '../../../scripts/localReleases.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'orq-local-releases-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function release(version: string): void {
  mkdirSync(join(dir, version));
  writeFileSync(join(dir, version, `Orqestria-${version}.dmg`), 'package');
  mkdirSync(join(dir, `orqestria-${version}`));
  writeFileSync(join(dir, `orqestria-${version}.tar.gz`), 'runtime');
  writeFileSync(join(dir, `orqestria-${version}.tar.gz.sha256`), 'hash');
  mkdirSync(join(dir, 'sourcemaps', version), { recursive: true });
}

describe('the local releases after publishing', () => {
  it('keeps the newest ones by version number, and every source map', () => {
    for (const version of ['0.5.9', '0.5.10', '0.5.99', '0.5.100', '0.6.1']) release(version);
    expect(pruneLocalReleases(dir, '0.6.1', 3)).toEqual(['0.5.10', '0.5.9']);
    expect(readdirSync(dir).filter((name) => /0\.5\.(9|10)(\.tar|$)/.test(name))).toEqual([]);
    for (const version of ['0.5.99', '0.5.100', '0.6.1']) {
      for (const name of [version, `orqestria-${version}`, `orqestria-${version}.tar.gz`, `orqestria-${version}.tar.gz.sha256`]) expect(existsSync(join(dir, name))).toBe(true);
    }
    expect(readdirSync(join(dir, 'sourcemaps'))).toHaveLength(5);
  });

  it('leaves a newer build another session is making, and files that are not releases', () => {
    for (const version of ['0.5.1', '0.5.2', '0.5.3']) release(version);
    writeFileSync(join(dir, 'notes-0.5.1.txt'), 'mine');
    expect(pruneLocalReleases(dir, '0.5.2', 1)).toEqual(['0.5.1']);
    expect(existsSync(join(dir, '0.5.3'))).toBe(true);
    expect(existsSync(join(dir, 'notes-0.5.1.txt'))).toBe(true);
  });
});
