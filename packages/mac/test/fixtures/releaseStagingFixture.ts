import { createHash } from 'node:crypto';
import { planLinuxPublish, planPublish, planWindowsPublish } from '../../../../scripts/publishPlan.ts';
import type { StagingCandidate } from '../../../../scripts/releaseStaging.ts';

export function fixture(version: string): StagingCandidate {
  const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
  const packages = Object.fromEntries([`Orqestria-${version}.dmg`, ...['x64', 'arm64'].flatMap(arch => [`Orqestria-Setup-${version}-${arch}.exe`, `Orqestria-${version}-${arch}.AppImage`])].map(file => [file, Buffer.from(`FICTITIOUS ${file}`)]));
  const windows = Object.fromEntries(['x64', 'arm64'].map(arch => { const file = `Orqestria-Setup-${version}-${arch}.exe`; return [arch, { file, sha256: sha(packages[file]!), runtimeSha256: sha('runtime'), rootfsSha256: sha(arch) }]; }));
  const linux = Object.fromEntries(['x64', 'arm64'].map(arch => { const file = `Orqestria-${version}-${arch}.AppImage`; return [arch, { file, sha256: sha(packages[file]!) }]; }));
  const options = { version, commit: 'abc1234', date: '2026-12-07', files: Object.keys(packages), source: 'origin/main' as const, live: null, existing: [], keep: 3 };
  const mac = planPublish({ ...options, windows, linux }); const win = planWindowsPublish({ ...options, windows }); const lin = planLinuxPublish({ ...options, linux });
  return { packages, feeds: { 'latest.json': mac.latest, 'latest-windows.json': win.latest, 'latest-linux.json': lin.latest, 'releases.json': mac.releases, 'releases-windows.json': win.releases, 'releases-linux.json': lin.releases } };
}
