/**
 * Builds the Windows app's WSL root images (packages/mac/wsl/Dockerfile) with Docker:
 * `<out>/debian-13-x64.tar` and `<out>/debian-13-arm64.tar`, where buildWindows.ts looks for them,
 * each with a `.json` beside it naming the Node version and installed package versions.
 *
 *   node packages/mac/scripts/buildWslRootfs.ts [out]      (default: .scratch/wsl-rootfs)
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const out = resolve(process.argv[2] ?? join(REPO, '.scratch', 'wsl-rootfs'));
const context = join(REPO, 'packages', 'mac', 'wsl');
const run = (args: string[]) => execFileSync('docker', args, { stdio: 'inherit' });
const read = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

mkdirSync(out, { recursive: true });
for (const [arch, platform] of [['x64', 'linux/amd64'], ['arm64', 'linux/arm64']] as const) {
  const tag = `orqestria-wsl-rootfs:${arch}`;
  run(['build', '--platform', platform, '--tag', tag, context]);
  const container = read(['create', '--platform', platform, tag]);
  try {
    const tar = join(out, `debian-13-${arch}.tar`);
    rmSync(tar, { force: true });
    run(['export', '--output', tar, container]);
    const node = read(['run', '--rm', '--platform', platform, tag, 'node', '--version']);
    const packages = read(['run', '--rm', '--platform', platform, tag, 'dpkg-query', '-W', '-f', '${Package} ${Version}\\n']).split('\n'); // i18n-ignore: dpkg format
    writeFileSync(join(out, `debian-13-${arch}.json`), `${JSON.stringify({ arch, debianRelease: '13', node, packages }, null, 2)}\n`);
    console.log(tar);
  } finally {
    run(['rm', container]);
  }
}
