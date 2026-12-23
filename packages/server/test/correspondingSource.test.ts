import { prepareSource, checkSource } from '../../../scripts/correspondingSource.ts';
import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

it('requires a reviewed, unmodified archive of the exact source revision before publishing', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'orq-source-fixture-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  for (const name of ['LICENSE', 'TRADEMARKS.md', 'LICENSING.md', 'README.md', 'package.json',
    'package-lock.json', 'tsconfig.base.json', 'tsconfig.scripts.json', 'bin/orqestria.mjs',
    'docs/examples/pdf-studio/hero.png', 'docs/examples/pdf-studio/brand.json', 'docs/examples/pdf-studio/prospektus.typ',
    'img/orqestria-logo.png', 'img/orqestria-fav.png', 'img/readme/cover.jpg', 'CONTRIBUTING.md', '.github/ISSUE_TEMPLATE/bug.yml', '.github/PULL_REQUEST_TEMPLATE.md', 'deploy/orqestria-web/Caddyfile.staging', '.gitignore',
    'scripts/bundle.ts', 'packages/server/src/runtime.ts', 'packages/ui/app/phoneSettings.ts', '.claude/private', '.github/workflows/private.yml', 'img/private.png', 'deploy/private.service']) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), name === '.gitignore' ? 'node_modules/' : name);
  }
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  writeFileSync(join(repo, 'packages/.env'), 'untracked');
  const root = mkdtempSync(join(tmpdir(), 'orq-source-test-'));
  const version = '0.5.123';
  const commit = git('rev-parse', '--short=7', 'HEAD');
  const receipt = prepareSource(repo, root, version, commit);
  const file = join(root, receipt.file);
  const names = execFileSync('tar', ['-tzf', file], { encoding: 'utf8', maxBuffer: 8 * 1024 ** 2 }).trim().split('\n');
  for (const name of ['LICENSE', 'LICENSING.md', 'TRADEMARKS.md', 'package-lock.json', 'docs/examples/pdf-studio/hero.png', 'docs/examples/pdf-studio/brand.json', 'docs/examples/pdf-studio/prospektus.typ',
    'img/orqestria-logo.png', 'img/orqestria-fav.png', 'img/readme/cover.jpg', 'CONTRIBUTING.md', '.github/ISSUE_TEMPLATE/bug.yml', '.github/PULL_REQUEST_TEMPLATE.md', 'deploy/orqestria-web/Caddyfile.staging', '.gitignore',
    'scripts/bundle.ts', 'packages/server/src/runtime.ts', 'packages/ui/app/phoneSettings.ts']) {
    expect(names).toContain('Orqestria-' + version + '/' + name);
  }
  expect(names.some(n => n.endsWith('/private.png') || n.includes('/.github/workflows/') || n.endsWith('/private.service') || n.includes('/.git/') || n.includes('/.claude/') || n.includes('/.orqestria/') || n.endsWith('/.env'))).toBe(false);
  expect(() => checkSource(root, version, commit)).toThrow();
  const review = { ...receipt, publicFiles: true, thirdParty: true, branding: true };
  writeFileSync(join(root, 'source-review.json'), JSON.stringify(review));
  checkSource(root, version, commit);
  expect(() => checkSource(root, version, '0000000')).toThrow();
  for (const name of ['packages/private/.env.local', 'packages/service/.git-credentials', 'scripts/storage.db-wal', 'bin/cache.sqlite3']) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), 'fixture');
    git('add', '-f', name);
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'restricted fixture');
    const next = git('rev-parse', 'HEAD');
    expect(() => prepareSource(repo, root, version, next)).toThrow(name);
    git('rm', '--cached', name);
  }
  appendFileSync(file, 'changed');
  expect(() => checkSource(root, version, commit)).toThrow();
}, 60_000);

it('accepts longer Git abbreviations and rejects a different release version in the runtime stamp', async () => {
  const { runtimeCommit } = await import('../../../scripts/correspondingSource.ts');
  expect(runtimeCommit('Orqestria 0.1.2 (f01ba12c) 2026-12-20', '0.1.2')).toBe('f01ba12c');
  expect(runtimeCommit('Orqestria 0.1.2 (f01ba12)', '0.1.2')).toBe('f01ba12');
  expect(() => runtimeCommit('Orqestria 0.1.3 (f01ba12)', '0.1.2')).toThrow();
  expect(() => runtimeCommit('Orqestria 0.1.2 (unknown)', '0.1.2')).toThrow();
});
