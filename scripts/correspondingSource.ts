/** The public source is a tracked Git snapshot. Never archive a working directory, its
 * account data, installed dependencies, signing material or Git history. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sourceFile = (version: string) => `Orqestria-${version}-source.tar.gz`;
const paths = ['.gitignore', 'img/orqestria-logo.png', 'img/orqestria-fav.png', 'img/readme', 'deploy/orqestria-web/Caddyfile.staging',
  'docs/examples/pdf-studio/hero.png', 'docs/examples/pdf-studio/brand.json', 'docs/examples/pdf-studio/prospektus.typ',
  'LICENSE', 'LICENSING.md', 'TRADEMARKS.md', 'README.md', 'CONTRIBUTING.md', '.github/ISSUE_TEMPLATE', '.github/PULL_REQUEST_TEMPLATE.md', 'package.json',
  'package-lock.json', 'tsconfig.base.json', 'tsconfig.scripts.json', 'bin', 'packages', 'scripts'];

function checksum(path: string) {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular source file');
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function prepareSource(repo: string, dir: string, version: string, commit: string) {
  const fullCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{7,40}$/.test(commit) || !fullCommit.startsWith(commit)) {
    throw new Error('Source revision does not match the binary');
  }
  const file = sourceFile(version);
  const target = join(dir, file);
  const entries = execFileSync('git', ['ls-tree', '-r', '-z', fullCommit, '--', ...paths],
    { cwd: repo, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 }).split('\0').filter(Boolean);
  for (const entry of entries) {
    const name = entry.slice(entry.indexOf('\t') + 1);
    if (!/^100(644|755) blob /.test(entry) || /(^|\/)(\.env(?!\.example$)(\..*)?|\.npmrc|\.git-credentials|\.netrc|id_(rsa|ed25519)|.*\.(key|pem|pfx|p12|p8|jks|keystore|kdbx|(?:sqlite3?|db)(?:-wal|-shm|-journal)?))$/i.test(name)) {
      throw new Error(`Review excluded or non-regular source input: ${name}`);
    }
  }
  execFileSync('git', ['archive', '--format=tar.gz', '--prefix=Orqestria-' + version + '/', '--output=' + target, fullCommit, '--', ...paths], { cwd: repo });
  const result = { version, commit: fullCommit, file, sha256: checksum(target) };
  writeFileSync(join(dir, 'source-receipt.json'), JSON.stringify(result, null, 2) + '\n');
  return result;
}

/** Release-specific human review is separate from build, before any publisher network activity. */
export function checkSource(dir: string, version: string, commit: string): void {
  const file = sourceFile(version);
  const receipt = JSON.parse(readFileSync(join(dir, 'source-receipt.json'), 'utf8'));
  const review = JSON.parse(readFileSync(join(dir, 'source-review.json'), 'utf8'));
  if (!/^[0-9a-f]{40}$/.test(receipt.commit) || !receipt.commit.startsWith(commit)
    || receipt.version !== version || receipt.file !== file || receipt.sha256 !== checksum(join(dir, file))
    || review.version !== version || review.commit !== receipt.commit || review.file !== file || review.sha256 !== receipt.sha256
    || review.publicFiles !== true || review.thirdParty !== true || review.branding !== true) {
    throw new Error('Unreviewed or mismatched corresponding source');
  }
}

export function runtimeCommit(printed: string, version: string): string {
  const match = /^Orqestria (\d+\.\d+\.\d+) \(([0-9a-f]{7,40})\)(?:\s|$)/.exec(printed.trim());
  if (!match || match[1] !== version) throw new Error(`cannot read the commit of release ${version}: ${printed.trim()}`);
  return match[2]!;
}
