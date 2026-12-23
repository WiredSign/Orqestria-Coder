import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codeStats, detectStack, languageOf, parseAuthors, parseNumstat, parseTree } from '../src/codeStats.ts';
import { git, gitText } from '../src/git.ts';
import type { Project } from '../src/projects.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

let dir: string;
let repo: string;

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
});

afterEach(() => cleanup(dir));

const PERSON = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];
const AGENT = ['-c', 'user.name=Orqestria', '-c', 'user.email=orqestria@localhost', '-c', 'commit.gpgsign=false'];

async function commit(identity: string[], message: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), content);
  }
  await git(repo, ['add', '-A']);
  await git(repo, [...identity, 'commit', '-q', '-m', message]);
}

const project = (repoPath: string): Project => ({
  id: 'p1', name: 'Shop', repoPath, defaultBranch: 'main', priority: 0, settings: {}, status: 'active', createdAt: '', updatedAt: '',
});

describe('languageOf', () => {
  it('takes the longest extension and GitHub-style file names', () => {
    expect(languageOf('resources/views/home.blade.php')?.name).toBe('Blade');
    expect(languageOf('app/Http/Kernel.php')?.name).toBe('PHP');
    expect(languageOf('src/types.d.ts')?.name).toBe('TypeScript');
    expect(languageOf('src/App.TSX')?.name).toBe('TypeScript');
    expect(languageOf('Dockerfile')?.name).toBe('Dockerfile');
    expect(languageOf('deploy/Dockerfile.prod')?.name).toBe('Dockerfile');
  });

  it('leaves out vendored, built and documentation files and anything that is not code', () => {
    for (const path of ['node_modules/x/index.js', 'vendor/laravel/a.php', 'docs/index.html', 'public/js/app.min.js', 'backend/.next/static/chunks/a.js', 'public/build/assets/app.js', 'README.md', 'package.json', 'logo.png']) {
      expect(languageOf(path), path).toBeNull();
    }
  });
});

describe('detectStack', () => {
  it('reads dependencies from manifests and tools from file names, in a fixed order', () => {
    const stack = detectStack(
      ['artisan', 'angular.json', '.github/workflows/ci.yml', 'docker-compose.yml', 'node_modules/next/package.json'],
      [
        { ecosystem: 'npm', text: JSON.stringify({ dependencies: { '@angular/core': '^18' }, devDependencies: { vite: '^5', vitest: '^2' } }) },
        { ecosystem: 'composer', text: JSON.stringify({ require: { 'laravel/framework': '^11' }, 'require-dev': { 'phpunit/phpunit': '^11' } }) },
        { ecosystem: 'python', text: 'Django==5.0\nrequests>=2\n' },
        { ecosystem: 'gem', text: "source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\n" },
        { ecosystem: 'npm', text: 'not json' },
      ],
    );
    expect(stack).toEqual(['Angular', 'Laravel', 'Django', 'Ruby on Rails', 'Vite', 'Vitest', 'PHPUnit', 'Docker', 'GitHub Actions']);
  });

  it('does not take a name that only starts like a package', () => {
    expect(detectStack([], [{ ecosystem: 'python', text: 'flask-login==0.6\ndjangorestframework\n' }])).toEqual([]);
  });
});

describe('parsers', () => {
  it('reads blobs from ls-tree, line counts from numstat and authors from shortlog', () => {
    const sha = 'a'.repeat(40);
    expect(parseTree(`100644 blob ${sha}     120\tsrc/a b.ts\x00160000 commit ${sha}       -\tlib\x00`)).toEqual([{ mode: '100644', object: sha, size: 120, path: 'src/a b.ts' }]);
    expect([...parseNumstat('3\t0\tsrc/a.ts\x00-\t-\tlogo.png\x00')]).toEqual([['src/a.ts', 3]]);
    expect(parseAuthors('    12\tAda <ada@example.com>\n     5\tOrqestria <orqestria@localhost>\n     4\tOrqestria <noreply@orqestria.com>\n     1\tBo <bo@example.com>\n')).toEqual({ ai: 9, people: 2 });
  });
});

describe('codeStats', () => {
  it('measures the committed tree and the history of the local branches', async () => {
    await commit(PERSON, 'app', {
      'src/app.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
      'web/style.css': 'body { margin: 0; }\n',
      'package.json': JSON.stringify({ devDependencies: { vite: '^5' } }),
      'node_modules/lib/index.js': 'x'.repeat(5000),
    });
    await commit(AGENT, 'agent work', { 'src/more.ts': 'export const d = 4;\n' });
    await git(repo, ['branch', 'feature']);

    const [stats] = await codeStats([project(repo)]);
    const r = stats!.repo!;
    expect(r.files).toBe(6);
    expect(r.lines).toBe(5);
    expect(r.languages.map((l) => l.name)).toEqual(['TypeScript', 'CSS']);
    expect(r.languages[0]!.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(r.stack).toEqual(['Vite']);
    expect(r).toMatchObject({ commits: 3, aiCommits: 1, people: 1, branches: 2 });
    const today = await gitText(repo, ['log', '-1', '--format=%cs']);
    expect(r.activity[today]).toBe(3);
    expect(Date.parse(r.lastCommitAt!)).toBeGreaterThanOrEqual(Date.parse(r.firstCommitAt!));
  });

  it('answers null for a folder without commits or without a repository', async () => {
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    await git(empty, ['init', '-q']);
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    const stats = await codeStats([project(empty), project(plain), project(join(dir, 'missing'))]);
    expect(stats.map((s) => s.repo)).toEqual([null, null, null]);
  });

  it('runs no textconv program of the repository', async () => {
    const marker = join(dir, 'textconv-ran');
    await git(repo, ['config', 'diff.evil.textconv', `touch ${marker}; cat`]);
    await commit(PERSON, 'attributes', { '.gitattributes': '*.ts diff=evil\n', 'src/app.ts': 'export {};\n' });
    const [stats] = await codeStats([project(repo)]);
    expect(stats!.repo!.lines).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });
});
