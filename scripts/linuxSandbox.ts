/**
 * The Linux agent-sandbox launcher, built ahead for a release (packages/providers/src/linuxSandbox.ts):
 * the Windows app's own WSL distribution has no C compiler, so the runtime cannot build it there and
 * no agent could run. Built once per source hash and architecture in Docker, on the same pinned
 * Debian 13 as that distribution (packages/mac/wsl/Dockerfile), and kept in `.scratch/linux-sandbox`;
 * a release copies them to `runtime/linux-sandbox/` beside the bundled runtime.
 *
 *   node scripts/linuxSandbox.ts [repo]      (default: this checkout; prints the two files)
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARCHES = [['x64', 'linux/amd64'], ['arm64', 'linux/arm64']] as const;

/** The Debian image the WSL distribution is built from, read from its Dockerfile so both stay the same. */
function debianImage(repo: string): string {
  const dockerfile = readFileSync(join(repo, 'packages', 'mac', 'wsl', 'Dockerfile'), 'utf8');
  const digest = /^ARG DEBIAN_DIGEST=(sha256:[0-9a-f]{64})$/m.exec(dockerfile)?.[1];
  if (!digest) throw new Error('packages/mac/wsl/Dockerfile names no DEBIAN_DIGEST');
  return `debian:trixie-slim@${digest}`;
}

/**
 * The launchers for x64 and arm64 built from `repo`'s source (a release passes its clone), each
 * built only when `.scratch/linux-sandbox` does not have it yet.
 */
export async function linuxSandboxBinaries(repo: string, scratch = join(ROOT, '.scratch')): Promise<string[]> {
  const module = (await import(pathToFileURL(join(repo, 'packages', 'providers', 'src', 'linuxSandbox.ts')).href)) as typeof import('../packages/providers/src/linuxSandbox.ts');
  const cache = join(scratch, 'linux-sandbox');
  mkdirSync(cache, { recursive: true });
  const built: string[] = [];
  for (const [arch, platform] of ARCHES) {
    const name = module.linuxSandboxBinaryName(arch);
    const target = join(cache, name);
    if (!existsSync(target)) {
      const work = mkdtempSync(join(cache, 'build-'));
      try {
        writeFileSync(join(work, 'sandbox.c'), module.linuxSandboxSource());
        execFileSync('docker', ['run', '--rm', '--platform', platform, '-v', `${work}:/work`, debianImage(repo), 'sh', '-c',
          'set -eu; apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends gcc libc6-dev >/dev/null; cc -O2 -Wall -Wextra /work/sandbox.c -o /work/out'], { stdio: 'inherit' });
        copyFileSync(join(work, 'out'), target);
        chmodSync(target, 0o755);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    built.push(target);
  }
  return built;
}

/** Puts the launchers beside the bundled runtime in `runtimeDir`, where the runtime looks first. */
export async function addLinuxSandbox(runtimeDir: string, repo: string, scratch?: string): Promise<void> {
  const dir = join(runtimeDir, 'linux-sandbox');
  mkdirSync(dir, { recursive: true });
  for (const file of await linuxSandboxBinaries(repo, scratch)) {
    const target = join(dir, file.slice(file.lastIndexOf('/') + 1));
    copyFileSync(file, target);
    chmodSync(target, 0o755);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const file of await linuxSandboxBinaries(resolve(process.argv[2] ?? ROOT))) console.log(file);
}
