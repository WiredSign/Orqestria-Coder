/**
 * The Node the app brings (Mac app design, "Decisions"): the official build from nodejs.org for
 * Apple Silicon and for Intel, each checked against the published SHA-256 sums, merged into one
 * universal binary with lipo; the Linux app brings the official build for its own processor. The runtime needs Node 24's built-in SQLite, so it never runs on
 * Electron's own Node.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const NODE_VERSION = '24.21.0';

export function nodeArchives(version: string, platform: 'darwin' | 'linux' = 'darwin'): Array<{ arch: 'arm64' | 'x64'; url: string; file: string }> {
  return (['arm64', 'x64'] as const).map((arch) => {
    const file = `node-v${version}-${platform}-${arch}.tar.gz`;
    return { arch, url: `https://nodejs.org/dist/v${version}/${file}`, file };
  });
}

export function checksumFor(shasums: string, file: string): string {
  for (const line of shasums.split('\n')) {
    const [sum, name] = line.trim().split(/\s+/);
    if (name === file && sum) return sum;
  }
  throw new Error(`no checksum for ${file}`);
}

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** A universal `node` in workDir; kept between builds once it is there and complete. */
export async function universalNode(o: { version: string; workDir: string }): Promise<string> {
  const out = join(o.workDir, 'node');
  const archs = () => execFileSync('lipo', ['-archs', out], { encoding: 'utf8' }).trim().split(/\s+/).sort().join(' ');
  if (existsSync(out) && archs() === 'arm64 x86_64') return out;
  mkdirSync(o.workDir, { recursive: true });
  const shasums = (await download(`https://nodejs.org/dist/v${o.version}/SHASUMS256.txt`)).toString('utf8');
  const thin: string[] = [];
  for (const archive of nodeArchives(o.version)) {
    const bytes = await download(archive.url);
    const sum = createHash('sha256').update(bytes).digest('hex');
    if (sum !== checksumFor(shasums, archive.file)) throw new Error(`checksum mismatch for ${archive.file}`);
    const tarball = join(o.workDir, archive.file);
    writeFileSync(tarball, bytes);
    const inner = `node-v${o.version}-darwin-${archive.arch}/bin/node`;
    execFileSync('tar', ['-xzf', tarball, '-C', o.workDir, inner]);
    thin.push(join(o.workDir, inner));
  }
  execFileSync('lipo', ['-create', ...thin, '-output', out]);
  if (archs() !== 'arm64 x86_64') throw new Error(`the merged node has ${archs()}`);
  return out;
}

/** The Linux `node` for one processor in workDir, checked against the published sums; kept between builds. */
export async function linuxNode(o: { version: string; arch: 'x64' | 'arm64'; workDir: string }): Promise<string> {
  const archive = nodeArchives(o.version, 'linux').find((a) => a.arch === o.arch)!;
  const inner = `node-v${o.version}-linux-${o.arch}/bin/node`;
  const out = join(o.workDir, inner);
  if (existsSync(out)) return out;
  mkdirSync(o.workDir, { recursive: true });
  const shasums = (await download(`https://nodejs.org/dist/v${o.version}/SHASUMS256.txt`)).toString('utf8');
  const bytes = await download(archive.url);
  if (createHash('sha256').update(bytes).digest('hex') !== checksumFor(shasums, archive.file)) throw new Error(`checksum mismatch for ${archive.file}`);
  const tarball = join(o.workDir, archive.file);
  writeFileSync(tarball, bytes);
  execFileSync('tar', ['-xzf', tarball, '-C', o.workDir, inner]);
  return out;
}
