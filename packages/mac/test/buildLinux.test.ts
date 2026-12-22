import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildLinuxReleaseManifest, linuxAppImageFileName } from '../scripts/buildLinux.ts';

describe('the Linux AppImages of a release and their manifest', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('names one AppImage per processor and records the SHA-256 of each', () => {
    expect(linuxAppImageFileName('0.5.810', 'x64')).toBe('Orqestria-0.5.810-x64.AppImage');
    expect(linuxAppImageFileName('0.5.810', 'arm64')).toBe('Orqestria-0.5.810-arm64.AppImage');
    expect(() => linuxAppImageFileName('0.5', 'x64')).toThrow('0.5');

    const dir = mkdtempSync(join(tmpdir(), 'orq-linux-build-'));
    dirs.push(dir);
    const x64 = join(dir, 'Orqestria-0.5.810-x64.AppImage');
    const arm64 = join(dir, 'Orqestria-0.5.810-arm64.AppImage');
    writeFileSync(x64, 'x64-appimage');
    writeFileSync(arm64, 'arm64-appimage');
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');

    expect(buildLinuxReleaseManifest({ version: '0.5.810', commit: '1234abc', x64, arm64 })).toEqual({
      version: '0.5.810',
      commit: '1234abc',
      linux: {
        x64: { file: 'Orqestria-0.5.810-x64.AppImage', sha256: sha('x64-appimage') },
        arm64: { file: 'Orqestria-0.5.810-arm64.AppImage', sha256: sha('arm64-appimage') },
      },
    });
    // Another file than the one this version's name says is refused.
    expect(() => buildLinuxReleaseManifest({ version: '0.5.811', commit: '1234abc', x64, arm64 })).toThrow('Orqestria-0.5.811-x64.AppImage');
  });
});
