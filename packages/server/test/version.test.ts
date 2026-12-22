import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareVersions, parseVersion, runtimeVersion, stampedVersion, versionFromGit, versionLabel } from '../src/version.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanup(dir);
});

function checkout(version = '0.5.0'): string {
  const root = scratchDir();
  dirs.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
  return root;
}

describe('version numbers', () => {
  it('compares versions part by part', () => {
    expect(compareVersions('0.5.558', '0.5.571')).toBe(-1);
    expect(compareVersions('0.5.900', '0.6.10')).toBe(-1);
    expect(compareVersions('1.0.0', '0.99.999')).toBe(1);
    expect(compareVersions('0.5.571', '0.5.571')).toBe(0);
  });

  it('sorts an unparsable version below every release', () => {
    expect(parseVersion('0.5.0-dev')).toBeNull();
    expect(parseVersion('0.5')).toBeNull();
    expect(parseVersion('0.5.558')).toEqual([0, 5, 558]);
    expect(compareVersions('0.5.0-dev', '0.0.1')).toBe(-1);
    expect(compareVersions('0.0.1', '0.5.0-dev')).toBe(1);
    expect(compareVersions('garbage', 'x')).toBe(0);
  });

  it('labels a version with its commit', () => {
    expect(versionLabel('0.5.558', '6f87d25')).toBe('0.5.558 (6f87d25)');
    expect(versionLabel('0.5.558', null)).toBe('0.5.558');
  });

  it('reads MAJOR.MINOR from package.json and COUNT and the hash from git', () => {
    const git = (args: string[]) => (args[0] === 'rev-list' ? '558\n' : '6f87d25\n');
    expect(versionFromGit(checkout('0.5.0'), git)).toEqual({ version: '0.5.558', commit: '6f87d25', label: '0.5.558 (6f87d25)', source: 'git', date: null });
  });

  it('falls back to a dev version when git answers nothing', () => {
    expect(versionFromGit(checkout('0.5.0'), () => null)).toEqual({ version: '0.5.0-dev', commit: null, label: '0.5.0-dev', source: 'unknown', date: null });
  });

  it('reads this checkout from git', () => {
    const v = runtimeVersion();
    expect(v.source).toBe('git');
    expect(parseVersion(v.version)).not.toBeNull();
    expect(v.label).toBe(`${v.version} (${v.commit})`);
  });

  it('a release stamp carries its date; a checkout has none', () => {
    expect(stampedVersion({ version: '0.5.900', commit: 'abc1234', date: '2026-11-02' })).toEqual({ version: '0.5.900', commit: 'abc1234', label: '0.5.900 (abc1234)', source: 'release', date: '2026-11-02' });
    expect(runtimeVersion().date).toBeNull();
    expect(versionFromGit(checkout('0.5.0'), () => null).date).toBeNull();
  });
});
