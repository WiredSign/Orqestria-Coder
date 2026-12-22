import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Capabilities } from '../../src/publish/adapters/contract.ts';
import { analysisNotices, compatibility, recommend } from '../../src/publish/analysis/compat.ts';
import { detectProduction, summaryCodes } from '../../src/publish/analysis/detect.ts';
import { classifyEnv } from '../../src/publish/analysis/envClass.ts';
import { listFiles, openFolder } from '../../src/publish/analysis/folder.ts';
import type { ProjectAnalysis } from '../../src/publish/analysis/types.ts';
import type { ProviderKind, SourceRevision } from '../../src/publish/types.ts';
import { cleanup, scratchDir } from '../helpers.ts';

// Every file the code under test reads goes through here, so a test can say which ones it opened:
// the path it was given and the file that path leads to (a link is followed by the real read).
const reads = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    reads.paths.push(String(args[0]));
    try {
      reads.paths.push(actual.realpathSync(String(args[0])));
    } catch {
      // The read itself fails the same way.
    }
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/publish/projects');
const REVISION: SourceRevision = { sha: 'a'.repeat(40), subject: 'Add the app', date: '2026-10-21T10:00:00Z', treeHash: 'b'.repeat(40) };
const ALL_PROVIDERS: ProviderKind[] = ['vercel', 'do_app', 'ssh_docker', 'sftp'];
const FIXTURE_NAMES = ['static-vite', 'next-app', 'express-server', 'laravel-app', 'pnpm-monorepo'];

const VERCEL: Capabilities = {
  runtimes: ['static', 'node'], features: { serverProcess: false, persistentDisk: false, workers: false, cron: false },
  rollback: 'code', environments: ['test', 'live'], dns: false, purchase: false,
};
const SSH_DOCKER: Capabilities = {
  runtimes: ['static', 'node', 'php', 'python', 'other'], features: { serverProcess: true, persistentDisk: true, workers: true, cron: true, websockets: true },
  rollback: 'code', environments: ['test', 'live'], dns: true, purchase: false,
};
const APP_PLATFORM: Capabilities = {
  runtimes: ['static', 'node', 'php', 'python'], features: { serverProcess: true, persistentDisk: false, workers: true, cron: true, websockets: true },
  rollback: 'code', environments: ['test', 'live'], dns: true, purchase: false,
};

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) cleanup(dir);
});

/** A scratch folder with the fixture copied in. */
function copyOf(name: string): string {
  const dir = scratchDir();
  scratch.push(dir);
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  return dir;
}

/** The fixture is committed without any `.env`; the secrets are written into the copy, where the detector must not read them. */
function plantSecrets(dir: string): void {
  for (const folder of [dir, join(dir, 'apps/web'), join(dir, 'apps/api')]) {
    if (existsSync(folder)) writeFileSync(join(folder, '.env'), 'LEAK=x\n');
  }
}

function analyse(name: string, change?: (dir: string) => void): ProjectAnalysis {
  const dir = copyOf(name);
  change?.(dir);
  plantSecrets(dir);
  return detectProduction(dir, REVISION);
}

function analyseFolder(build: (dir: string) => void): ProjectAnalysis {
  const dir = scratchDir();
  scratch.push(dir);
  build(dir);
  return detectProduction(dir, REVISION);
}

function analyseFiles(files: Record<string, string>): ProjectAnalysis {
  return analyseFolder((dir) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  });
}

const names = (a: ProjectAnalysis) => a.envNames.map((env) => env.name);

describe('static-vite', () => {
  it('is a static site that builds into dist', () => {
    const a = analyse('static-vite');

    expect(a.commitSha).toBe(REVISION.sha);
    expect(a.runtime).toMatchObject({ value: 'static', source: 'detected', certainty: 'sure' });
    expect(a.framework).toMatchObject({ value: 'vite', certainty: 'sure' });
    expect(a.packageManager).toMatchObject({ value: 'npm', certainty: 'sure' });
    expect(a.packageManager.evidence).toEqual(['package-lock.json']);
    expect(a.root).toMatchObject({ value: '.', certainty: 'sure' });
    expect(a.build).toMatchObject({ value: ['npm', 'run', 'build'], certainty: 'sure' });
    expect(a.build.evidence).toEqual(['package.json']);
    expect(a.outputDir).toMatchObject({ value: 'dist', certainty: 'sure' });
    expect(a.needsServerProcess).toMatchObject({ value: false, certainty: 'sure' });
    expect(a.start).toMatchObject({ value: null, certainty: 'sure' });
    expect(a.workers.value).toEqual([]);
    expect(a.persistentFiles.value).toEqual([]);
    expect(a.database.value).toBeNull();
    expect(a.runtimeVersion).toMatchObject({ value: null, certainty: 'unknown' });
    expect(a.envNames).toEqual([{ name: 'VITE_API_URL', required: true, class: 'person' }]);
  });

  it('recommends Vercel for it, and Vercel accepts it', () => {
    const a = analyse('static-vite');

    expect(recommend(a, ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'vercel', reason: 'static_site' });
    expect(compatibility(a, 'vercel', VERCEL, { hasGitRemote: false })).toEqual({ state: 'compatible' });
  });

  it('takes the output folder from a literal outDir, and falls back to a guess when the config computes it', () => {
    const literal = analyse('static-vite', (dir) => writeFileSync(join(dir, 'vite.config.js'), "export default { build: { outDir: 'public_html' } };\n"));
    const computed = analyse('static-vite', (dir) => writeFileSync(join(dir, 'vite.config.js'), 'export default { build: { outDir: process.env.OUT } };\n'));

    expect(literal.outputDir).toMatchObject({ value: 'public_html', certainty: 'sure', evidence: ['vite.config.js'] });
    expect(computed.outputDir).toMatchObject({ value: 'dist', certainty: 'guess', evidence: ['vite.config.js'] });
  });

  it('describes itself in typed codes', () => {
    expect(summaryCodes(analyse('static-vite'))).toEqual([{ code: 'app_static', params: { framework: 'vite' } }]);
  });
});

describe('next-app', () => {
  it('is a Next.js app that builds into .next and starts with npm start', () => {
    const a = analyse('next-app');

    expect(a.runtime).toMatchObject({ value: 'node', certainty: 'sure' });
    expect(a.framework).toMatchObject({ value: 'next', certainty: 'sure' });
    expect(a.outputDir).toMatchObject({ value: '.next', certainty: 'sure' });
    expect(a.build).toMatchObject({ value: ['npm', 'run', 'build'], certainty: 'sure' });
    expect(a.start).toMatchObject({ value: ['npm', 'start'], certainty: 'sure' });
    expect(a.port).toMatchObject({ value: 3000, certainty: 'guess' });
    expect(a.needsServerProcess).toMatchObject({ value: true, certainty: 'sure' });
    expect(a.healthPath).toMatchObject({ value: '/api/health', certainty: 'sure' });
    expect(a.database).toMatchObject({ value: { kind: 'postgres', envNames: ['DATABASE_URL'] }, certainty: 'sure' });
  });

  it('classifies the names of .env.example', () => {
    const a = analyse('next-app');

    expect(a.envNames).toEqual([
      { name: 'NEXTAUTH_SECRET', required: true, class: 'generated', format: 'base64_32' },
      { name: 'DATABASE_URL', required: true, class: 'derived' },
      { name: 'STRIPE_SECRET_KEY', required: true, class: 'person' },
      { name: 'NEXT_PUBLIC_SITE_NAME', required: true, class: 'person' },
    ]);
  });

  it('recommends Vercel, which runs Next.js without a server process of the person', () => {
    const a = analyse('next-app');

    expect(recommend(a, ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'vercel', reason: 'supported_framework' });
    expect(compatibility(a, 'vercel', VERCEL, { hasGitRemote: false })).toEqual({ state: 'compatible' });
  });

  it('does not recommend Vercel once the app has a queue worker, and a sure worker makes Vercel incompatible', () => {
    const a = analyse('next-app');
    const withWorker = { ...a, workers: { ...a.workers, value: ['npm run worker'], certainty: 'sure' as const } };

    expect(recommend(withWorker, ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'do_app', reason: 'needs_server_process' });
    expect(compatibility(withWorker, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({ state: 'incompatible', codes: ['needs_background_worker'] });
  });

  it('only warns about a worker that is a guess', () => {
    const a = analyse('next-app');
    const guessed = { ...a, workers: { ...a.workers, value: ['npm run worker'], certainty: 'guess' as const } };

    expect(compatibility(guessed, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({ state: 'warnings', codes: ['needs_background_worker'] });
  });
});

describe('express-server', () => {
  it('needs a server process started by npm start', () => {
    const a = analyse('express-server');

    expect(a.runtime).toMatchObject({ value: 'node', certainty: 'sure' });
    expect(a.framework).toMatchObject({ value: 'express', certainty: 'sure' });
    expect(a.start).toMatchObject({ value: ['npm', 'start'], certainty: 'sure' });
    expect(a.needsServerProcess).toMatchObject({ value: true, certainty: 'sure' });
    expect(a.outputDir).toMatchObject({ value: null, certainty: 'sure' });
    expect(a.healthPath).toMatchObject({ value: '/health', certainty: 'sure' });
    expect(a.healthPath.evidence).toEqual(['server.js']);
  });

  it('guesses the port from the server file', () => {
    const a = analyse('express-server');

    expect(a.port).toMatchObject({ value: 3000, certainty: 'guess' });
    expect(a.port.evidence).toEqual(['server.js']);
  });

  it('reads the port from the start script with more certainty, and doubts a disagreeing source file', () => {
    const script = (start: string) => (dir: string) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { start }, dependencies: { express: '^4' } }));
    const flagged = analyse('express-server', script('node server.js --port 8080'));
    const exported = analyse('express-server', script('PORT=4100 node server.js'));
    const agreeing = analyse('express-server', script('PORT=3000 node server.js'));

    expect(flagged.port).toMatchObject({ value: 8080, certainty: 'guess' });
    expect(flagged.port.evidence).toEqual(['package.json', 'server.js']);
    expect(exported.port.value).toBe(4100);
    expect(agreeing.port).toMatchObject({ value: 3000, certainty: 'sure', evidence: ['package.json', 'server.js'] });
  });

  it('has Vercel warn about the server process and recommends a host with one', () => {
    const a = analyse('express-server');

    expect(compatibility(a, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({ state: 'warnings', codes: ['needs_server_process'] });
    expect(compatibility(a, 'ssh_docker', SSH_DOCKER, { hasGitRemote: false })).toEqual({ state: 'compatible' });
    expect(recommend(a, ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'do_app', reason: 'needs_server_process' });
    expect(recommend(a, ALL_PROVIDERS, { hasGitRemote: false, hasHosting: false })).toEqual({ provider: 'do_app', reason: 'needs_server_process' });
    expect(recommend(a, ['vercel', 'ssh_docker'], { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'ssh_docker', reason: 'needs_server_process' });
  });

  it('describes itself in typed codes', () => {
    expect(summaryCodes(analyse('express-server'))).toEqual([
      { code: 'app_node', params: { framework: 'express' } },
      { code: 'needs_server_process' },
    ]);
  });
});

describe('laravel-app', () => {
  it('is a PHP app with a database, a queue worker and files on disk', () => {
    const a = analyse('laravel-app');

    expect(a.runtime).toMatchObject({ value: 'php', certainty: 'sure' });
    expect(a.framework).toMatchObject({ value: 'laravel', certainty: 'sure' });
    expect(a.packageManager).toMatchObject({ value: 'composer', certainty: 'sure' });
    expect(a.runtimeVersion).toMatchObject({ value: '^8.2', certainty: 'guess', evidence: ['composer.json'] });
    expect(a.build).toMatchObject({ value: ['npm', 'run', 'build'], certainty: 'sure' });
    expect(a.needsServerProcess).toMatchObject({ value: true, certainty: 'sure' });
    expect(a.workers).toMatchObject({ value: ['php artisan queue:listen --tries=1'], certainty: 'sure', evidence: ['composer.json'] });
    expect(a.cron.value).toEqual([]);
    expect(a.persistentFiles).toMatchObject({ value: ['storage/app'], certainty: 'guess' });
    expect(a.database).toMatchObject({
      value: { kind: 'mysql', envNames: ['DB_CONNECTION', 'DB_HOST', 'DB_PORT', 'DB_DATABASE', 'DB_USERNAME', 'DB_PASSWORD'] },
      certainty: 'sure',
      evidence: ['.env.example'],
    });
    expect(a.healthPath).toMatchObject({ value: '/up', certainty: 'sure', evidence: ['bootstrap/app.php'] });
  });

  it('gives APP_KEY the Laravel format and the other names their classes', () => {
    const a = analyse('laravel-app');
    const byName = Object.fromEntries(a.envNames.map((env) => [env.name, env]));

    expect(byName.APP_KEY).toEqual({ name: 'APP_KEY', required: true, class: 'generated', format: 'laravel_app_key' });
    expect(byName.DB_PASSWORD).toMatchObject({ class: 'derived', required: true });
    expect(byName.APP_ENV).toMatchObject({ class: 'platform' });
    expect(byName.MAIL_MAILER).toMatchObject({ required: false });
    expect(byName.STRIPE_SECRET).toMatchObject({ required: false, class: 'person' });
  });

  it('is incompatible with Vercel, which has no PHP, disk or worker, and fine on SSH + Docker', () => {
    const a = analyse('laravel-app');

    expect(compatibility(a, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({
      state: 'incompatible',
      codes: ['needs_server_process', 'needs_persistent_disk', 'needs_background_worker'],
    });
    expect(compatibility(a, 'ssh_docker', SSH_DOCKER, { hasGitRemote: false })).toEqual({ state: 'compatible' });
    expect(compatibility(a, 'do_app', APP_PLATFORM, { hasGitRemote: true })).toEqual({ state: 'warnings', codes: ['needs_persistent_disk'] });
  });

  it('recommends SSH + Docker, even with a git remote', () => {
    const a = analyse('laravel-app');

    expect(recommend(a, ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'ssh_docker', reason: 'php_app' });
  });

  it('finds the scheduler when routes/console.php schedules something', () => {
    const a = analyse('laravel-app', (dir) => {
      writeFileSync(join(dir, 'routes/console.php'), "<?php\n\nuse Illuminate\\Support\\Facades\\Schedule;\n\nSchedule::command('inspire')->daily();\n");
    });

    expect(a.cron).toMatchObject({ value: ['* * * * * php artisan schedule:run'], certainty: 'sure', evidence: ['routes/console.php'] });
    expect(compatibility(a, 'vercel', VERCEL, { hasGitRemote: true })).toMatchObject({ state: 'incompatible', codes: expect.arrayContaining(['needs_cron']) });
  });

  it('guesses a worker from the queue connection when composer.json has no queue script, and none for the sync queue', () => {
    const lines = (queue: string) => (dir: string) => {
      writeFileSync(join(dir, 'composer.json'), JSON.stringify({ require: { php: '^8.2', 'laravel/framework': '^11.0' } }));
      writeFileSync(join(dir, '.env.example'), `APP_KEY=\nQUEUE_CONNECTION=${queue}\n`);
    };

    expect(analyse('laravel-app', lines('database')).workers).toMatchObject({ value: ['php artisan queue:work'], certainty: 'guess', evidence: ['.env.example'] });
    expect(analyse('laravel-app', lines('sync')).workers.value).toEqual([]);
  });

  it('takes sqlite as a database that lives in a file on disk', () => {
    const a = analyse('laravel-app', (dir) => writeFileSync(join(dir, '.env.example'), 'APP_KEY=\nDB_CONNECTION=sqlite\n'));

    expect(a.database).toMatchObject({ value: { kind: 'sqlite' }, certainty: 'sure' });
    expect(a.persistentFiles.value).toEqual(['storage/app', 'database/database.sqlite']);
  });

  it('describes itself in typed codes', () => {
    expect(summaryCodes(analyse('laravel-app'))).toEqual([
      { code: 'app_php', params: { framework: 'laravel' } },
      { code: 'needs_server_process' },
      { code: 'needs_database', params: { kind: 'mysql' } },
      { code: 'needs_file_storage', params: { certainty: 'guess' } },
      { code: 'needs_background_worker' },
    ]);
  });
});

describe('pnpm-monorepo', () => {
  it('lists the workspace packages and asks which one to publish', () => {
    const a = analyse('pnpm-monorepo');

    expect(a.packages).toEqual(['apps/api', 'apps/web']);
    expect(a.packageKinds).toEqual({ 'apps/api': 'server', 'apps/web': 'web_app' });
    expect(a.root).toMatchObject({ value: null, certainty: 'unknown' });
    expect(a.root.evidence).toEqual(['pnpm-workspace.yaml', 'apps/api/package.json', 'apps/web/package.json']);
    expect(a.packageManager).toMatchObject({ value: 'pnpm', certainty: 'sure', evidence: ['pnpm-lock.yaml'] });
    expect(a.runtime).toMatchObject({ value: null, certainty: 'unknown' });
    expect(a.build).toMatchObject({ value: null, certainty: 'unknown' });
    expect(summaryCodes(a)).toEqual([{ code: 'choose_package', params: { count: '2' } }]);
  });

  it('takes the only deployable package as the root, as a guess', () => {
    const a = analyse('pnpm-monorepo', (dir) => rmSync(join(dir, 'apps/api'), { recursive: true }));

    expect(a.packages).toEqual(['apps/web']);
    expect(a.root).toMatchObject({ value: 'apps/web', certainty: 'guess' });
    expect(a.framework).toMatchObject({ value: 'next', certainty: 'sure' });
    expect(a.build).toMatchObject({ value: ['pnpm', 'run', 'build'], certainty: 'sure' });
    expect(a.start).toMatchObject({ value: ['pnpm', 'start'], certainty: 'sure' });
    expect(a.build.evidence).toEqual(['apps/web/package.json']);
  });

  it('analyses the package the person chose, exactly as the workspace lists it', () => {
    const dir = copyOf('pnpm-monorepo');
    plantSecrets(dir);
    const a = detectProduction(dir, REVISION, { root: 'apps/web' });

    expect(a.packages).toEqual(['apps/api', 'apps/web']);
    // What every package is stays known: the person can choose another one.
    expect(a.packageKinds).toEqual({ 'apps/api': 'server', 'apps/web': 'web_app' });
    expect(a.root).toEqual({ value: 'apps/web', source: 'user', certainty: 'sure', evidence: ['pnpm-workspace.yaml'] });
    expect(a.framework).toMatchObject({ value: 'next', certainty: 'sure' });
    expect(a.build).toMatchObject({ value: ['pnpm', 'run', 'build'], certainty: 'sure' });
    expect(a.build.evidence).toEqual(['apps/web/package.json']);
  });

  it('ignores a chosen root the workspace does not list', () => {
    const dir = copyOf('pnpm-monorepo');
    for (const root of ['apps/web/', './apps/web', 'apps', '../apps/web', 'apps/missing']) {
      const a = detectProduction(dir, REVISION, { root });
      expect(a.root, root).toMatchObject({ value: null, certainty: 'unknown', source: 'detected' });
    }
  });

  it('reads workspaces from package.json as well', () => {
    const a = analyse('pnpm-monorepo', (dir) => {
      rmSync(join(dir, 'pnpm-workspace.yaml'));
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, workspaces: ['apps/*'] }));
    });

    expect(a.packages).toEqual(['apps/api', 'apps/web']);
    expect(a.root.value).toBeNull();
  });
});

describe('what each package of a workspace is', () => {
  const json = JSON.stringify;
  const workspace = (packages: Record<string, unknown>): Record<string, string> => ({
    'package.json': json({ private: true, workspaces: ['apps/*', 'packages/*'] }),
    ...Object.fromEntries(Object.entries(packages).map(([dir, manifest]) => [`${dir}/package.json`, json(manifest)])),
  });

  it('names every package in the words the wizard gives it', () => {
    const a = analyseFiles(workspace({
      'apps/site': { scripts: { build: 'vite build' }, devDependencies: { vite: '5' } },
      'apps/shop': { scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '14' } },
      'apps/api': { scripts: { start: 'node index.js' }, dependencies: { express: '4' } },
      'apps/desktop': { scripts: { build: 'vite build' }, devDependencies: { electron: '31', vite: '5' } },
      'apps/phone': { scripts: { start: 'expo start' }, dependencies: { expo: '51', 'react-native': '0.74' } },
      'packages/e2e': { dependencies: { '@acme/api': '*' }, devDependencies: { 'playwright-core': '1', vitest: '2' } },
      'packages/checks': { devDependencies: { '@playwright/test': '1' } },
      'packages/i18n': { scripts: { build: 'tsc' }, devDependencies: { vitest: '2' } },
    }));

    expect(a.packageKinds).toEqual({
      'apps/api': 'server', 'apps/desktop': 'desktop', 'apps/phone': 'mobile', 'apps/shop': 'web_app', 'apps/site': 'website',
      'packages/checks': 'tests', 'packages/e2e': 'tests', 'packages/i18n': 'library',
    });
    // Three of them can go on the web: the person is asked which.
    expect(a.root).toMatchObject({ value: null, certainty: 'unknown' });
    expect(summaryCodes(a)).toEqual([{ code: 'choose_package', params: { count: '3' } }]);
  });

  it('takes the one package the web can serve, past a desktop app built with Vite and a test suite with a start script', () => {
    const a = analyseFiles(workspace({
      'apps/site': { scripts: { build: 'vite build' }, devDependencies: { vite: '5' } },
      'apps/desktop': { scripts: { build: 'vite build', start: 'electron .' }, devDependencies: { electron: '31', vite: '5' } },
      'packages/e2e': { scripts: { start: 'playwright test' }, devDependencies: { '@playwright/test': '1' } },
    }));

    expect(a.packageKinds).toEqual({ 'apps/desktop': 'desktop', 'apps/site': 'website', 'packages/e2e': 'tests' });
    expect(a.root).toMatchObject({ value: 'apps/site', certainty: 'guess' });
    expect(a.framework).toMatchObject({ value: 'vite' });
  });

  it('a Next.js app that shares code with a mobile app is still a web app', () => {
    const a = analyseFiles(workspace({
      'apps/next': { scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '14', 'react-native': '0.74', 'react-native-web': '0.19' } },
      'apps/expo': { scripts: { start: 'expo start' }, dependencies: { expo: '51' } },
    }));

    expect(a.packageKinds).toEqual({ 'apps/expo': 'mobile', 'apps/next': 'web_app' });
    expect(a.root).toMatchObject({ value: 'apps/next', certainty: 'guess' });
  });

  it('is empty for a project that is not a workspace', () => {
    expect(analyse('static-vite').packageKinds).toEqual({});
  });

  it('names a website or a web app by the title of its start page, else by the name its package.json gives it', () => {
    const vite = { scripts: { build: 'vite build' }, devDependencies: { vite: '5' } };
    const page = (title: string): string => `<!doctype html>\n<html><head>\n<meta charset="utf-8">\n<title data-x="1">${title}</title>\n</head><body></body></html>\n`;
    const a = analyseFiles({
      ...workspace({
        'apps/site': vite, 'apps/blog': vite, 'apps/docs': vite, 'apps/help': vite,
        'apps/shop': { productName: 'Acme Shop', scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '14' } },
        'apps/admin': { ...vite, displayName: 'Acme Admin' },
        'apps/scaffold': { ...vite, displayName: '  ' },
        'apps/api': { displayName: 'Acme API', scripts: { start: 'node index.js' }, dependencies: { express: '4' } },
        'apps/desktop': { productName: 'Acme Desktop', ...vite, devDependencies: { electron: '31', vite: '5' } },
      }),
      'apps/site/index.html': page('\n  Acme &amp; Co\n  Shoes  '),
      'apps/blog/public/index.html': page('The Acme Blog'),
      'apps/docs/src/index.html': page('Acme Docs'),
      'apps/help/app/index.html': page('Acme Help'),
      // A title the build fills in, and the one a template comes with, name nothing: the manifest's name is taken, or none.
      'apps/admin/index.html': page('%VITE_APP_TITLE%'),
      'apps/scaffold/index.html': page('Vite + React + TS'),
      'apps/desktop/index.html': page('Acme Desktop'),
    });

    expect(a.partTitles).toEqual({
      'apps/admin': 'Acme Admin', 'apps/blog': 'The Acme Blog', 'apps/docs': 'Acme Docs', 'apps/help': 'Acme Help', 'apps/shop': 'Acme Shop', 'apps/site': 'Acme & Co Shoes',
    });
  });

  it('cuts a long title at a word, and keeps the names once a part is chosen', () => {
    const vite = { scripts: { build: 'vite build' }, devDependencies: { vite: '5' } };
    const long = 'Acme Shoes for every season and every person who walks, runs or simply stands around in the city';
    const files = {
      ...workspace({ 'apps/site': vite, 'apps/api': { scripts: { start: 'node index.js' }, dependencies: { express: '4' } } }),
      'apps/site/index.html': `<title>${long}</title>`,
    };
    const undecided = analyseFiles(files);
    const title = undecided.partTitles?.['apps/site'] ?? '';

    expect(title.length).toBeLessThanOrEqual(80);
    expect(title.endsWith('…')).toBe(true);
    expect(long[title.length - 1]).toBe(' ');

    const dir = scratchDir();
    scratch.push(dir);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    expect(detectProduction(dir, REVISION, { root: 'apps/site' }).partTitles).toEqual(undecided.partTitles);
  });

  it('names a Next.js app by the static title of its metadata, or by the <title> its pages give', () => {
    const next = (over: Record<string, unknown> = {}) => ({ ...over, scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '14' } });
    const a = analyseFiles({
      ...workspace({
        'apps/shop': next(), 'apps/store': next(), 'apps/legacy': next(), 'apps/old': next(), 'apps/named': next({ productName: 'From the Manifest' }),
        'apps/site': { scripts: { build: 'vite build' }, devDependencies: { vite: '5' } },
      }),
      'apps/shop/app/layout.tsx': "import type { Metadata } from 'next';\n\nexport const metadata: Metadata = {\n  title: 'Acme  &amp; Shop',\n  description: 'Shoes',\n  openGraph: { title: 'Other' },\n};\n",
      'apps/store/src/app/layout.js': 'export const metadata = { title: { template: "%s | Acme Store", default: "Acme Store" } };\n',
      'apps/legacy/pages/_document.tsx': 'export default function Document() { return <Html><Head><title>Acme Legacy</title></Head></Html>; }\n',
      'apps/old/pages/_app.jsx': 'export default function App() { return <><Head><title>Acme Old</title></Head></>; }\n',
      // The layout's title comes before the manifest's name.
      'apps/named/app/layout.ts': "export const metadata = { title: 'From the Layout' };\n",
      // Next.js metadata is read for a Next.js app; a Vite site's own layout file is no such thing.
      'apps/site/app/layout.tsx': "export const metadata = { title: 'Not a Next.js App' };\n",
    });

    expect(a.partTitles).toEqual({
      'apps/legacy': 'Acme Legacy', 'apps/named': 'From the Layout', 'apps/old': 'Acme Old', 'apps/shop': 'Acme & Shop', 'apps/store': 'Acme Store',
    });
  });

  it('takes no Next.js title it would have to work out: a template literal, an expression, or metadata made at runtime', () => {
    const next = { scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '14' } };
    const a = analyseFiles({
      ...workspace({ 'apps/shop': next, 'apps/store': next, 'apps/blog': next, 'apps/docs': next }),
      // A template literal comes first: the title is not taken, nor a title further down.
      'apps/shop/app/layout.tsx': 'export const metadata = {\n  title: `Acme ${process.env.SHOP_NAME}`,\n  openGraph: { title: \'Other\' },\n};\n',
      'apps/store/app/layout.tsx': 'const name = "Acme";\nexport const metadata = { title: name + " Store" };\n',
      'apps/blog/app/layout.tsx': "export async function generateMetadata() { return { title: 'Acme Blog' }; }\n",
      'apps/docs/pages/_document.tsx': 'export default function Document() { return <Head><title>{siteName}</title></Head>; }\n',
    });

    expect(a.partTitles).toEqual({});
  });

  it('reads only the title of the metadata object itself, never one of an object inside it', () => {
    const next = { scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '14' } };
    const a = analyseFiles({
      ...workspace({ 'apps/shop': next, 'apps/store': next, 'apps/blog': next, 'apps/docs': next }),
      // Open Graph's and Twitter's titles come first; the metadata's own comes after them.
      'apps/shop/app/layout.tsx': [
        'export const metadata: Metadata = {',
        "  openGraph: { title: 'Shop on Social', images: [{ url: '/og.png', alt: 'title: nope' }] },",
        "  twitter: { card: 'summary', title: 'Shop on Twitter' },",
        "  title: 'Acme Shop',",
        '};',
        '',
      ].join('\n'),
      // Only a nested title: the metadata has none of its own.
      'apps/store/app/layout.tsx': "export const metadata = { openGraph: { title: 'Store on Social' } };\nexport const other = { title: 'Not the Metadata' };\n",
      // Braces and keys inside strings and comments are text, not the object's shape.
      'apps/blog/app/layout.tsx': "export const metadata = {\n  description: 'Shoes {and} boots, title: no',\n  // title: 'A Comment'\n  title: 'Acme Blog',\n};\n",
      // The title object's own default, not one nested deeper.
      'apps/docs/app/layout.tsx': "export const metadata = { title: { absolute: { default: 'Nested' }, default: 'Acme Docs' } };\n",
    });

    expect(a.partTitles).toEqual({ 'apps/blog': 'Acme Blog', 'apps/docs': 'Acme Docs', 'apps/shop': 'Acme Shop' });
  });

  it('writes the names of a workspace even when no part gives one, and none for a project that is not a workspace', () => {
    // Empty, not missing: an analysis made by a version that named the parts, whatever it found.
    expect(analyse('pnpm-monorepo').partTitles).toEqual({});
    expect(analyse('static-vite').partTitles).toBeUndefined();
  });
});

describe('plain folders', () => {
  it('takes a folder with an index.html as a static site published as it is', () => {
    const a = analyseFolder((dir) => writeFileSync(join(dir, 'index.html'), '<h1>Hi</h1>\n'));

    expect(a.runtime).toMatchObject({ value: 'static', certainty: 'sure', evidence: ['index.html'] });
    expect(a.outputDir).toMatchObject({ value: '.', certainty: 'sure' });
    expect(a.build).toMatchObject({ value: null, certainty: 'sure' });
    expect(a.needsServerProcess).toMatchObject({ value: false, certainty: 'sure' });
    expect(recommend(a, ALL_PROVIDERS, { hasGitRemote: false, hasHosting: false })).toEqual({ provider: 'vercel', reason: 'static_site' });
  });

  it('knows nothing about an empty folder, without failing', () => {
    const a = analyseFolder(() => undefined);

    expect(a.runtime).toMatchObject({ value: null, certainty: 'unknown' });
    expect(a.framework).toMatchObject({ value: null, certainty: 'unknown' });
    expect(a.packageManager.value).toBeNull();
    expect(a.envNames).toEqual([]);
    expect(a.packages).toEqual([]);
    expect(a.existingConfig).toEqual([]);
    expect(summaryCodes(a)).toEqual([{ code: 'app_unknown' }]);
  });

  it('survives a package.json that is not JSON', () => {
    const a = analyseFolder((dir) => writeFileSync(join(dir, 'package.json'), '{ broken'));

    expect(a.runtime.certainty).not.toBe('sure');
    expect(a.build.value).toBeNull();
  });

  it('lists the hosting files the project already has', () => {
    const a = analyseFolder((dir) => {
      mkdirSync(join(dir, '.do'));
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node index.js' }, dependencies: { express: '^4' } }));
      writeFileSync(join(dir, 'Dockerfile'), 'FROM node:24\n');
      writeFileSync(join(dir, 'docker-compose.prod.yml'), 'services: {}\n');
      writeFileSync(join(dir, 'vercel.json'), '{}\n');
      writeFileSync(join(dir, '.do/app.yaml'), 'name: x\n');
      writeFileSync(join(dir, 'Procfile'), 'web: node index.js\nworker: node queue.js\nclock: node clock.js\n');
    });

    expect(a.existingConfig).toEqual(['.do/app.yaml', 'Dockerfile', 'Procfile', 'docker-compose.prod.yml', 'vercel.json']);
    expect(a.workers).toMatchObject({ value: ['node queue.js'], certainty: 'sure', evidence: ['Procfile'] });
    expect(a.cron).toMatchObject({ value: ['node clock.js'], certainty: 'sure', evidence: ['Procfile'] });
  });

  it('reads the runtime version a project pins', () => {
    const node = analyse('express-server', (dir) => writeFileSync(join(dir, '.nvmrc'), 'v22.11.0\n'));
    const engines = analyse('express-server', (dir) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { node: '>=20' }, scripts: { start: 'node server.js' } })));

    expect(node.runtimeVersion).toMatchObject({ value: '22.11.0', certainty: 'sure', evidence: ['.nvmrc'] });
    expect(engines.runtimeVersion).toMatchObject({ value: '>=20', certainty: 'guess', evidence: ['package.json'] });
  });
});

describe('other stacks', () => {
  const json = JSON.stringify;

  it('Django: Python, started and worked by the Procfile', () => {
    const a = analyseFiles({
      'requirements.txt': 'Django==5.0\ngunicorn\n', 'manage.py': '', '.python-version': '3.12\n',
      Procfile: 'web: gunicorn app.wsgi\nworker: celery -A app worker\n',
    });

    expect(a.runtime).toMatchObject({ value: 'python', certainty: 'sure' });
    expect(a.framework).toMatchObject({ value: 'django', certainty: 'sure' });
    expect(a.runtimeVersion).toMatchObject({ value: '3.12', certainty: 'sure', evidence: ['.python-version'] });
    expect(a.start).toMatchObject({ value: ['gunicorn', 'app.wsgi'], certainty: 'sure', evidence: ['Procfile'] });
    expect(a.workers.value).toEqual(['celery -A app worker']);
    expect(a.port).toMatchObject({ value: null, certainty: 'unknown' });
    expect(compatibility(a, 'vercel', VERCEL, { hasGitRemote: true })).toMatchObject({ state: 'incompatible' });
  });

  it('WordPress: PHP, with the uploads folder on disk wherever it sits', () => {
    const a = analyseFiles({ 'wp-config-sample.php': '<?php', 'index.php': '<?php', 'wp-content/uploads/a.jpg': 'x' });

    expect(a.framework).toMatchObject({ value: 'wordpress', certainty: 'sure' });
    expect(a.persistentFiles).toMatchObject({ value: ['wp-content/uploads'], certainty: 'guess', evidence: ['wp-content/uploads/a.jpg'] });
    expect(recommend(a, ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'ssh_docker', reason: 'php_app' });
  });

  it('Prisma with SQLite: the database file is a persistent file next to the schema', () => {
    const a = analyseFiles({
      'package.json': json({ scripts: { start: 'node dist/index.js', build: 'tsc' }, dependencies: { express: '4', '@prisma/client': '5' } }),
      'prisma/schema.prisma': 'datasource db {\n  provider = "sqlite"\n  url = env("DATABASE_URL")\n}\n',
      '.env.example': 'DATABASE_URL="file:./dev.db"\n', 'package-lock.json': '{}', 'src/index.ts': 'app.listen(Number(process.env.PORT ?? 4000))',
    });

    expect(a.database).toMatchObject({ value: { kind: 'sqlite', envNames: ['DATABASE_URL'] }, certainty: 'sure' });
    expect(a.persistentFiles.value).toEqual(['prisma/dev.db']);
    expect(a.port).toMatchObject({ value: 4000, certainty: 'guess', evidence: ['src/index.ts'] });
    expect(names(a)).toEqual(['DATABASE_URL', 'PORT']);
  });

  it('Astro: a static site until its config asks for server output', () => {
    const pkg = json({ scripts: { build: 'astro build', start: 'node dist/server/entry.mjs' }, dependencies: { astro: '4' } });
    const site = analyseFiles({ 'package.json': pkg, 'astro.config.mjs': 'export default {};\n' });
    const server = analyseFiles({ 'package.json': pkg, 'astro.config.mjs': "export default { output: 'server' };\n" });

    expect(site.runtime.value).toBe('static');
    expect(site.needsServerProcess.value).toBe(false);
    expect(server.runtime.value).toBe('node');
    expect(server.needsServerProcess).toMatchObject({ value: true, certainty: 'sure' });
    expect(server.outputDir.value).toBe('dist');
  });

  it('a front end with an own server is a Node app that also builds a client', () => {
    const a = analyseFiles({
      'package.json': json({ scripts: { build: 'vite build', start: 'node server.js' }, dependencies: { express: '4' }, devDependencies: { vite: '5' } }),
      'yarn.lock': '', 'server.js': 'app.listen(8080);\n',
    });

    expect(a.runtime.value).toBe('node');
    expect(a.framework.value).toBe('vite');
    expect(a.outputDir.value).toBe('dist');
    expect(a.needsServerProcess.value).toBe(true);
    expect(a.start.value).toEqual(['yarn', 'start']);
    expect(a.port).toMatchObject({ value: 8080, certainty: 'guess' });
  });

  it('a front end built by a bundler only is a guess, and its output folder is not found', () => {
    const a = analyseFiles({
      'package.json': json({ scripts: { build: 'webpack', dev: 'webpack serve' }, devDependencies: { webpack: '5' } }), 'index.html': '<p></p>',
    });

    expect(a.runtime).toMatchObject({ value: 'static', certainty: 'guess' });
    expect(a.outputDir).toMatchObject({ value: null, certainty: 'unknown' });
    expect(summaryCodes(a)).toEqual([
      { code: 'app_static', params: { certainty: 'guess' } },
      { code: 'not_found', params: { field: 'output_dir' } },
    ]);
  });

  it('a Node package with no framework, start script or server dependency is not taken for a server', () => {
    const a = analyseFiles({ 'package.json': json({ name: 'lib', main: 'index.js' }), 'index.js': 'module.exports = 1;\n' });

    expect(a.runtime).toMatchObject({ value: 'node', certainty: 'guess' });
    expect(a.needsServerProcess).toMatchObject({ value: null, certainty: 'unknown' });
    expect(a.start).toMatchObject({ value: ['node', 'index.js'], certainty: 'guess' });
  });

  it('Nuxt without a start script starts from its build output, with the lock file choosing the manager', () => {
    const a = analyseFiles({ 'package.json': json({ scripts: { build: 'nuxt build' }, dependencies: { nuxt: '3' } }), 'pnpm-lock.yaml': '' });

    expect(a.outputDir).toMatchObject({ value: '.output', certainty: 'sure' });
    expect(a.start).toMatchObject({ value: ['node', '.output/server/index.mjs'], certainty: 'guess' });
    expect(a.build.value).toEqual(['pnpm', 'run', 'build']);
  });

  it('a Next.js config can move the build folder', () => {
    const a = analyseFiles({
      'package.json': json({ scripts: { build: 'next build', start: 'next start -p 5000' }, dependencies: { next: '14' } }),
      'next.config.js': "module.exports = { distDir: 'build' };\n",
    });

    expect(a.outputDir).toMatchObject({ value: 'build', certainty: 'sure', evidence: ['next.config.js'] });
    expect(a.port).toMatchObject({ value: 5000, certainty: 'sure' });
  });

  it('a Turborepo with one deployable package and a library picks the app', () => {
    const a = analyseFiles({
      'package.json': json({ private: true }), 'turbo.json': '{}', 'bun.lockb': '',
      'apps/site/package.json': json({ scripts: { build: 'astro build' }, dependencies: { astro: '4' } }),
      'packages/ui/package.json': json({ scripts: { build: 'tsc' } }),
    });

    expect(a.packages).toEqual(['apps/site', 'packages/ui']);
    expect(a.root).toMatchObject({ value: 'apps/site', certainty: 'guess' });
    expect(a.build).toMatchObject({ value: ['bun', 'run', 'build'], certainty: 'sure' });
    expect(a.packageManager).toMatchObject({ value: 'bun', certainty: 'sure' });
  });
});

describe('stays inside its folder', () => {
  it('opens no file outside the folder, even when package.json and routes/console.php are links to one', () => {
    const outside = scratchDir();
    scratch.push(outside);
    const secretPackage = join(outside, 'package.json');
    const secretRoutes = join(outside, 'console.php');
    writeFileSync(secretPackage, JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '5' } }));
    writeFileSync(secretRoutes, "<?php\nSchedule::command('inspire')->daily();\n");

    reads.paths.length = 0;
    const a = analyse('laravel-app', (dir) => {
      rmSync(join(dir, 'package.json'));
      rmSync(join(dir, 'routes/console.php'));
      symlinkSync(secretPackage, join(dir, 'package.json'));
      symlinkSync(secretRoutes, join(dir, 'routes/console.php'));
    });

    // The control: the reads of the folder's own files are seen.
    expect(reads.paths.some((path) => path.endsWith('composer.json'))).toBe(true);
    const places = [outside, realpathSync(outside)];
    expect(reads.paths.filter((path) => places.some((place) => path.startsWith(place)))).toEqual([]);
    // And nothing in the answer came from them: no schedule, no build script.
    expect(a.cron.value).toEqual([]);
    expect(a.build).toMatchObject({ value: null, certainty: 'sure' });
  });

  it('finds the Laravel queue worker and scheduler in the files of the folder itself', () => {
    const a = analyse('laravel-app', (dir) => {
      mkdirSync(join(dir, 'app/Console'), { recursive: true });
      writeFileSync(join(dir, 'app/Console/Kernel.php'), "<?php\nclass Kernel\n{\n    protected function schedule($schedule)\n    {\n        $schedule->command('x')->daily();\n    }\n}\n");
    });

    expect(a.workers.value).toEqual(['php artisan queue:listen --tries=1']);
    expect(a.cron).toMatchObject({ value: ['* * * * * php artisan schedule:run'], certainty: 'sure', evidence: ['app/Console/Kernel.php'] });
  });
});

describe('evidence and certainty', () => {
  const json = JSON.stringify;

  it('cites the file that gave the framework, not the manifests that happen to exist', () => {
    const wordpress = analyseFiles({ 'wp-config-sample.php': '<?php', 'index.php': '<?php' });
    const artisanOnly = analyseFiles({ artisan: '', 'composer.json': '{ broken' });
    const artisanEmpty = analyseFiles({ artisan: '', 'composer.json': '{}' });
    const angular = analyseFiles({ 'angular.json': '{}', 'package.json': json({ scripts: { build: 'ng build' } }) });
    const laravel = analyse('laravel-app');

    for (const found of [wordpress, artisanOnly, artisanEmpty]) {
      expect(found.runtime.evidence).toEqual(found.framework.evidence);
      expect(found.needsServerProcess.evidence).toEqual(found.framework.evidence);
    }
    expect(wordpress.framework).toMatchObject({ value: 'wordpress', certainty: 'sure', evidence: ['wp-config-sample.php'] });
    expect(artisanOnly.framework).toMatchObject({ value: 'laravel', evidence: ['artisan'] });
    expect(artisanEmpty.framework).toMatchObject({ value: 'laravel', evidence: ['artisan'] });
    expect(angular.framework).toMatchObject({ value: 'angular', evidence: ['angular.json'] });
    expect(laravel.framework.evidence).toEqual(['composer.json', 'artisan']);
    expect(analyse('next-app').framework.evidence).toEqual(['package.json']);
  });

  it('names the lock file as the evidence of Composer when there is one', () => {
    expect(analyse('laravel-app').packageManager).toMatchObject({ value: 'composer', certainty: 'sure', evidence: ['composer.lock'] });
    expect(analyseFiles({ 'composer.json': json({ require: { php: '^8.2' } }) }).packageManager.evidence).toEqual(['composer.json']);
  });

  it('is never surer about what it derives from a guessed runtime than it is about the runtime', () => {
    const a = analyseFiles({
      'package.json': json({ scripts: { build: 'webpack', dev: 'webpack serve' }, devDependencies: { webpack: '5' } }), 'package-lock.json': '{}', 'index.html': '<p></p>',
    });

    expect(a.runtime.certainty).toBe('guess');
    for (const derived of [a.build, a.start, a.port, a.needsServerProcess, a.workers, a.cron, a.persistentFiles, a.database, a.websockets, a.healthPath]) {
      expect(derived.certainty).not.toBe('sure');
    }
    expect(a.build).toMatchObject({ value: ['npm', 'run', 'build'], certainty: 'guess' });
    expect(a.needsServerProcess).toMatchObject({ value: false, certainty: 'guess' });
    expect(a.packageManager.certainty).toBe('sure');
  });

  it('is never surer about a command than about the package manager that runs it', () => {
    const vite = analyseFiles({ 'package.json': json({ scripts: { build: 'vite build' }, devDependencies: { vite: '5' } }), 'index.html': '<p></p>' });
    const express = analyseFiles({ 'package.json': json({ scripts: { start: 'node server.js' }, dependencies: { express: '4' } }), 'server.js': 'app.listen(3000);\n' });
    const declared = analyseFiles({ 'package.json': json({ packageManager: 'pnpm@9.1.0', scripts: { build: 'vite build' }, devDependencies: { vite: '5' } }) });

    expect(vite.packageManager).toMatchObject({ value: 'npm', certainty: 'guess' });
    expect(vite.build).toMatchObject({ value: ['npm', 'run', 'build'], certainty: 'guess' });
    expect(express.start).toMatchObject({ value: ['npm', 'start'], certainty: 'guess' });
    expect(declared.build).toMatchObject({ value: ['pnpm', 'run', 'build'], certainty: 'sure' });
    expect(analyse('express-server').start.certainty).toBe('sure');
  });

  it('takes a server framework in devDependencies, or one nothing runs, for a guess', () => {
    const vite = { scripts: { build: 'vite build' } };
    const devOnly = analyseFiles({ 'package.json': json({ ...vite, devDependencies: { vite: '5', express: '4' } }), 'package-lock.json': '{}', 'index.html': '<p></p>' });
    const unbacked = analyseFiles({ 'package.json': json({ ...vite, dependencies: { express: '4' }, devDependencies: { vite: '5' } }), 'package-lock.json': '{}', 'index.html': '<p></p>' });
    const started = analyseFiles({ 'package.json': json({ ...vite, scripts: { build: 'vite build', start: 'node server.js' }, dependencies: { express: '4' }, devDependencies: { vite: '5' } }), 'package-lock.json': '{}' });
    const listening = analyseFiles({ 'package.json': json({ ...vite, dependencies: { express: '4' }, devDependencies: { vite: '5' } }), 'package-lock.json': '{}', 'server.js': 'app.listen(3000);\n' });
    const library = analyseFiles({ 'package.json': json({ devDependencies: { express: '4' } }), 'package-lock.json': '{}' });

    for (const guessed of [devOnly, unbacked]) {
      expect(guessed.runtime).toMatchObject({ value: 'static', certainty: 'guess' });
      expect(guessed.needsServerProcess).toMatchObject({ value: false, certainty: 'guess' });
    }
    for (const server of [started, listening]) {
      expect(server.runtime).toMatchObject({ value: 'node', certainty: 'sure' });
      expect(server.needsServerProcess).toMatchObject({ value: true, certainty: 'sure' });
    }
    expect(library.runtime).toMatchObject({ value: 'node', certainty: 'guess' });
    expect(library.needsServerProcess).toMatchObject({ value: true, certainty: 'guess' });
  });
});

describe('upload folders', () => {
  it('does not take a route or a handler named upload for files on disk', () => {
    const route = analyse('next-app', (dir) => {
      mkdirSync(join(dir, 'app/api/upload'), { recursive: true });
      writeFileSync(join(dir, 'app/api/upload/route.ts'), 'export function POST() { return new Response("ok"); }\n');
    });
    const handler = analyse('express-server', (dir) => {
      mkdirSync(join(dir, 'src/uploads'), { recursive: true });
      writeFileSync(join(dir, 'src/uploads/handler.js'), 'module.exports = () => {};\n');
    });

    expect(route.persistentFiles.value).toEqual([]);
    expect(handler.persistentFiles.value).toEqual([]);
    expect(compatibility(route, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({ state: 'compatible' });
    expect(recommend(route, ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'vercel', reason: 'supported_framework' });
  });

  it('takes a folder that holds data, or sits under a data folder, for files on disk', () => {
    const placeholder = analyseFiles({ 'package.json': JSON.stringify({ scripts: { start: 'node server.js' }, dependencies: { express: '4' } }), 'uploads/.gitkeep': '' });
    const underPublic = analyseFiles({ 'package.json': JSON.stringify({ scripts: { start: 'node server.js' }, dependencies: { express: '4' } }), 'public/uploads/index.js': '' });
    const picture = analyseFiles({ 'package.json': JSON.stringify({ scripts: { start: 'node server.js' }, dependencies: { express: '4' } }), 'src/upload/photo.png': '' });

    expect(placeholder.persistentFiles).toMatchObject({ value: ['uploads'], certainty: 'guess', evidence: ['uploads/.gitkeep'] });
    expect(underPublic.persistentFiles.value).toEqual(['public/uploads']);
    expect(picture.persistentFiles.value).toEqual(['src/upload']);
  });
});

describe('a guess is a warning, not a blocker', () => {
  it('keeps the same code but the warnings state for a guessed requirement', () => {
    const express = analyse('express-server');
    const guessedRuntime = analyseFiles({ 'composer.json': JSON.stringify({ require: { php: '^8.2' } }), 'index.php': '<?php' });

    expect(guessedRuntime.runtime.certainty).toBe('guess');
    expect(compatibility(guessedRuntime, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({ state: 'warnings', codes: ['needs_server_process'] });
    expect(compatibility({ ...express, needsServerProcess: { ...express.needsServerProcess, certainty: 'guess' } }, 'vercel', { ...VERCEL, runtimes: ['static'] }, { hasGitRemote: true })).toEqual({ state: 'warnings', codes: ['needs_server_process'] });
    expect(compatibility(analyse('laravel-app'), 'vercel', VERCEL, { hasGitRemote: true })).toMatchObject({ state: 'incompatible' });
  });
});

describe('web sockets', () => {
  const json = JSON.stringify;
  const sockets = () => analyseFiles({
    'package.json': json({ scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '14', 'socket.io': '4' } }), 'package-lock.json': '{}',
  });

  it('are incompatible with a target that cannot hold them open', () => {
    const a = sockets();

    expect(a.websockets).toMatchObject({ value: true, certainty: 'sure', evidence: ['package.json'] });
    expect(compatibility(a, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({ state: 'incompatible', codes: ['needs_websockets'] });
    expect(compatibility(a, 'ssh_docker', SSH_DOCKER, { hasGitRemote: true })).toEqual({ state: 'compatible' });
    expect(compatibility(a, 'vercel', { ...VERCEL, features: { ...VERCEL.features, websockets: true } }, { hasGitRemote: true })).toEqual({ state: 'compatible' });
  });

  it('keep a Next.js app off Vercel in the recommendation', () => {
    expect(recommend(sockets(), ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'do_app', reason: 'needs_server_process' });
  });
});

describe('analysisNotices', () => {
  const json = JSON.stringify;
  const codes = (notices: Array<{ code: string }>) => notices.map((n) => n.code);

  it('has nothing to say about a project that is pinned and has a health route, except the runtime version', () => {
    const next = analyse('next-app');
    const pinned = analyse('next-app', (dir) => writeFileSync(join(dir, '.nvmrc'), '22.11.0\n'));

    expect(analysisNotices(next, 'vercel', VERCEL)).toEqual({ blockers: [], warnings: [{ code: 'runtime_unpinned' }] });
    expect(analysisNotices(pinned, 'vercel', VERCEL)).toEqual({ blockers: [], warnings: [] });
  });

  it('blocks a server process that has no start command to run it with', () => {
    const django = analyseFiles({ 'requirements.txt': 'Django==5.0\n', 'manage.py': '' });

    expect(django.start).toMatchObject({ value: null, certainty: 'unknown' });
    expect(analysisNotices(django, 'ssh_docker', SSH_DOCKER).blockers).toEqual([{ code: 'no_start_command' }]);
    // A target that does not run the person's server process has no start command to miss.
    expect(codes(analysisNotices(django, 'vercel', VERCEL).blockers)).toEqual(['incompatible']);
    // PHP is served by the host, a static site needs no process, and Next.js has its start script.
    expect(analysisNotices(analyse('laravel-app'), 'ssh_docker', SSH_DOCKER).blockers).toEqual([]);
    expect(analysisNotices(analyse('static-vite'), 'ssh_docker', SSH_DOCKER).blockers).toEqual([]);
  });

  it('blocks each requirement the analysis is sure of that the target cannot meet, and asks to check a guessed one', () => {
    const notices = analysisNotices(analyse('laravel-app'), 'vercel', VERCEL);

    expect(notices.blockers).toEqual([
      { code: 'incompatible', params: { reason: 'needs_server_process' } },
      { code: 'incompatible', params: { reason: 'needs_background_worker' } },
    ]);
    expect(notices.warnings).toContainEqual({ code: 'please_check', params: { reason: 'needs_persistent_disk' } });
  });

  it('asks to check a requirement the target may adapt to', () => {
    expect(analysisNotices(analyse('express-server'), 'vercel', VERCEL).warnings).toContainEqual({ code: 'please_check', params: { reason: 'needs_server_process' } });
    expect(analysisNotices(analyse('express-server'), 'vercel', VERCEL).blockers).toEqual([]);
  });

  it('warns about a missing health route', () => {
    const without = analyse('express-server', (dir) => writeFileSync(join(dir, 'server.js'), 'require("express")().listen(3000);\n'));

    expect(codes(analysisNotices(without, 'ssh_docker', SSH_DOCKER).warnings)).toContain('health_path_missing');
    expect(codes(analysisNotices(analyse('express-server'), 'ssh_docker', SSH_DOCKER).warnings)).not.toContain('health_path_missing');
    expect(codes(analysisNotices(analyse('static-vite'), 'vercel', VERCEL).warnings)).not.toContain('health_path_missing');
  });

  it('warns about dependencies no lock file pins', () => {
    const noLock = analyse('express-server', (dir) => rmSync(join(dir, 'package-lock.json')));
    const declaredOnly = analyseFiles({ 'package.json': json({ packageManager: 'pnpm@9.1.0', scripts: { start: 'node server.js' }, dependencies: { express: '4' } }) });
    const noComposerLock = analyseFiles({ 'composer.json': json({ require: { php: '^8.2', 'laravel/framework': '^11' } }), artisan: '' });

    for (const unpinned of [noLock, declaredOnly, noComposerLock]) expect(codes(analysisNotices(unpinned, 'ssh_docker', SSH_DOCKER).warnings)).toContain('no_lockfile');
    expect(codes(analysisNotices(analyse('express-server'), 'ssh_docker', SSH_DOCKER).warnings)).not.toContain('no_lockfile');
    expect(codes(analysisNotices(analyse('laravel-app'), 'ssh_docker', SSH_DOCKER).warnings)).not.toContain('no_lockfile');
    expect(codes(analysisNotices(analyseFiles({ 'index.html': '<p></p>' }), 'vercel', VERCEL).warnings)).not.toContain('no_lockfile');
  });

  it('warns about a runtime version that is not pinned', () => {
    const exact = analyse('express-server', (dir) => writeFileSync(join(dir, '.nvmrc'), 'v22.11.0\n'));
    const range = analyse('express-server', (dir) => writeFileSync(join(dir, 'package.json'), json({ engines: { node: '>=20' }, scripts: { start: 'node server.js' }, dependencies: { express: '4' } })));

    expect(codes(analysisNotices(analyse('express-server'), 'ssh_docker', SSH_DOCKER).warnings)).toContain('runtime_unpinned');
    expect(codes(analysisNotices(range, 'ssh_docker', SSH_DOCKER).warnings)).toContain('runtime_unpinned');
    expect(codes(analysisNotices(exact, 'ssh_docker', SSH_DOCKER).warnings)).not.toContain('runtime_unpinned');
    // Plain files have no runtime to pin.
    expect(codes(analysisNotices(analyseFiles({ 'index.html': '<p></p>' }), 'vercel', VERCEL).warnings)).not.toContain('runtime_unpinned');
  });

  it('says nothing about an analysis that has no app yet', () => {
    expect(analysisNotices(analyse('pnpm-monorepo'), 'vercel', VERCEL)).toEqual({ blockers: [], warnings: [] });
  });
});

describe('never reads .env', () => {
  it.each(FIXTURE_NAMES)('%s: no value or evidence mentions what a .env holds', (name) => {
    const a = analyse(name, (dir) => {
      for (const file of ['.env.local', '.env.production', '.env.development']) writeFileSync(join(dir, file), 'LEAK=x\nPORT=9999\nDB_CONNECTION=pgsql\nDATABASE_URL=postgres://leak\n');
    });

    expect(JSON.stringify(a)).not.toContain('LEAK');
    expect(JSON.stringify(a)).not.toContain('9999');
    expect(JSON.stringify(a)).not.toContain('postgres://');
    expect(names(a)).not.toContain('LEAK');
    expect(JSON.stringify(summaryCodes(a))).not.toContain('LEAK');
  });

  it('lets a .env change nothing: the answers are the same with and without it', () => {
    const plain = analyse('laravel-app');
    const noisy = analyse('laravel-app', (dir) => writeFileSync(join(dir, '.env.local'), 'DB_CONNECTION=pgsql\nQUEUE_CONNECTION=sync\nEXTRA_NAME=1\n'));

    expect(noisy).toEqual(plain);
  });

  it('does not follow a symlinked .env.example out of the folder', () => {
    const outside = scratchDir();
    scratch.push(outside);
    writeFileSync(join(outside, 'secrets'), 'LEAK_SYMLINK=1\n');

    const a = analyse('express-server', (dir) => {
      rmSync(join(dir, '.env.example'));
      symlinkSync(join(outside, 'secrets'), join(dir, '.env.example'));
    });

    expect(names(a)).not.toContain('LEAK_SYMLINK');
    expect(names(a)).not.toContain('SESSION_SECRET');
  });

  it('reads no value of .env.example into a field either: a database URL gives its kind, never its text', () => {
    const a = analyse('next-app', (dir) => writeFileSync(join(dir, '.env.example'), 'DATABASE_URL=postgresql://admin:hunter2@db.internal:5432/app\n'));

    expect(JSON.stringify(a)).not.toContain('hunter2');
    expect(a.database.value).toEqual({ kind: 'postgres', envNames: ['DATABASE_URL'] });
  });

  it('keeps the fixtures free of any .env', () => {
    for (const name of FIXTURE_NAMES) {
      const dir = join(FIXTURES, name);
      expect(() => readFileSync(join(dir, '.env'))).toThrow();
    }
  });
});

describe('listing the folder', () => {
  function tree(): string {
    const dir = scratchDir();
    scratch.push(dir);
    mkdirSync(join(dir, 'apps/web'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/x'), { recursive: true });
    mkdirSync(join(dir, '.git'), { recursive: true });
    for (const file of ['.env', '.env.local', '.env.production', '.envrc', 'apps/web/.env']) writeFileSync(join(dir, file), 'LEAK=x\n');
    for (const file of ['.env.example', '.env.sample', 'apps/web/.env.example', 'package.json', 'node_modules/x/index.js', '.git/HEAD']) writeFileSync(join(dir, file), 'ok\n');
    return dir;
  }

  it('lists no file that may hold secrets, and keeps the two example files', () => {
    expect(listFiles(tree())).toEqual(['.env.example', '.env.sample', 'apps/web/.env.example', 'package.json']);
  });

  it('reads nothing it did not list', () => {
    const dir = tree();
    const folder = openFolder(dir, '', listFiles(dir));

    expect(folder.text('.env')).toBeNull();
    expect(folder.text('.env.local')).toBeNull();
    expect(folder.sub('apps/web').text('.env')).toBeNull();
    expect(folder.text('package.json')).toBe('ok\n');
  });

  it('lists no symbolic link, to a file or to a folder', () => {
    const dir = tree();
    const outside = scratchDir();
    scratch.push(outside);
    writeFileSync(join(outside, 'secret.txt'), 'LEAK=x\n');
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'));
    symlinkSync(outside, join(dir, 'linked-folder'));

    const files = listFiles(dir);
    expect(files).not.toContain('link.txt');
    expect(files.some((f) => f.startsWith('linked-folder'))).toBe(false);
  });
});

describe('classifyEnv', () => {
  it.each([
    ['PORT', 'platform'],
    ['NODE_ENV', 'platform'],
    ['VERCEL_URL', 'platform'],
    ['APP_ENV', 'platform'],
    ['DATABASE_URL', 'derived'],
    ['DB_HOST', 'derived'],
    ['DB_PASSWORD', 'derived'],
    ['REDIS_URL', 'derived'],
    ['STRIPE_SECRET_KEY', 'person'],
    ['MAILGUN_API_KEY', 'person'],
    ['STRIPE_WEBHOOK_SECRET', 'person'],
    ['GOOGLE_CLIENT_SECRET', 'person'],
    ['NEXT_PUBLIC_ANALYTICS_ID', 'person'],
    ['NEXTAUTH_SECRET', 'generated'],
    ['SESSION_SECRET', 'generated'],
    ['JWT_SECRET', 'generated'],
    ['SOMETHING_SECRET', 'generated'],
  ] as const)('%s is %s', (name, expected) => {
    expect(classifyEnv(name, null).class).toBe(expected);
  });

  it('gives generated names the format they are generated in', () => {
    expect(classifyEnv('APP_KEY', 'laravel')).toEqual({ class: 'generated', format: 'laravel_app_key' });
    expect(classifyEnv('APP_KEY', 'express')).toEqual({ class: 'generated', format: 'hex32' });
    expect(classifyEnv('NEXTAUTH_SECRET', 'next')).toEqual({ class: 'generated', format: 'base64_32' });
    expect(classifyEnv('SESSION_SECRET', null)).toEqual({ class: 'generated', format: 'hex32' });
  });

  it('gives the other classes no format', () => {
    expect(classifyEnv('PORT', null)).toEqual({ class: 'platform' });
    expect(classifyEnv('STRIPE_SECRET_KEY', null)).toEqual({ class: 'person' });
  });
});

describe('compatibility', () => {
  let a: ProjectAnalysis;
  beforeEach(() => {
    a = analyse('express-server');
  });

  it('treats a missing feature as unsupported', () => {
    const bare: Capabilities = { ...VERCEL, features: {} };

    expect(compatibility(a, 'vercel', bare, { hasGitRemote: true })).toEqual({ state: 'warnings', codes: ['needs_server_process'] });
  });

  it('refuses a runtime the provider does not run, and says it needs a server process when it does', () => {
    const python: ProjectAnalysis = { ...a, runtime: { ...a.runtime, value: 'python' }, needsServerProcess: { ...a.needsServerProcess, value: false } };

    expect(compatibility(python, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({ state: 'incompatible', codes: ['unsupported_runtime'] });
    expect(compatibility(a, 'vercel', { ...VERCEL, runtimes: ['static'] }, { hasGitRemote: true })).toEqual({ state: 'incompatible', codes: ['needs_server_process'] });
  });

  it('takes a SQLite database for files on disk even when no file is named (a guess from the dependency, so a warning)', () => {
    const sqlite = analyseFiles({
      'package.json': JSON.stringify({ scripts: { start: 'node server.js' }, dependencies: { express: '4', 'better-sqlite3': '9' } }), 'package-lock.json': '{}', 'server.js': 'app.listen(3000);\n',
    });

    expect(sqlite.database).toMatchObject({ value: { kind: 'sqlite' }, certainty: 'guess' });
    expect(sqlite.persistentFiles.value).toEqual([]);
    expect(compatibility(sqlite, 'vercel', VERCEL, { hasGitRemote: true })).toEqual({ state: 'warnings', codes: ['needs_server_process', 'needs_persistent_disk'] });
    expect(recommend(sqlite, ALL_PROVIDERS, { hasGitRemote: true, hasHosting: false })).toEqual({ provider: 'ssh_docker', reason: 'needs_persistent_disk' });
  });

  it('accepts App Platform without a git remote because it publishes an immutable image', () => {
    expect(compatibility(a, 'do_app', APP_PLATFORM, { hasGitRemote: false })).toEqual({ state: 'compatible' });
    expect(compatibility(a, 'do_app', APP_PLATFORM, { hasGitRemote: true })).toEqual({ state: 'compatible' });
  });

  it('does not judge what the analysis does not know', () => {
    const empty = analyseFolder(() => undefined);

    expect(compatibility(empty, 'vercel', VERCEL, { hasGitRemote: false })).toEqual({ state: 'compatible' });
  });
});

describe('recommend', () => {
  const ctx = { hasGitRemote: true, hasHosting: false };

  it('falls to a plain file host only when the person has one and nothing before it is available', () => {
    const site = analyse('static-vite');

    expect(recommend(site, ['sftp'], { hasGitRemote: false, hasHosting: true })).toEqual({ provider: 'sftp', reason: 'plain_file_site' });
    expect(recommend(site, ['sftp'], { hasGitRemote: false, hasHosting: false })).toBeNull();
  });

  it('leaves a static site to SSH + Docker when Vercel is not available', () => {
    expect(recommend(analyse('static-vite'), ['do_app', 'ssh_docker'], ctx)).toEqual({ provider: 'ssh_docker', reason: 'static_site' });
  });

  it('keeps a project with files on disk away from App Platform', () => {
    const express = analyse('express-server');
    const withUploads = { ...express, persistentFiles: { ...express.persistentFiles, value: ['uploads'] } };

    expect(recommend(withUploads, ALL_PROVIDERS, ctx)).toEqual({ provider: 'ssh_docker', reason: 'needs_persistent_disk' });
  });

  it('recommends App Platform for a worker, a cron job or a managed database', () => {
    const express = analyse('express-server');
    const next = analyse('next-app');
    const worker = { ...express, needsServerProcess: { ...express.needsServerProcess, value: false }, workers: { ...express.workers, value: ['node queue.js'] } };
    const cron = { ...worker, workers: { ...worker.workers, value: [] }, cron: { ...worker.cron, value: ['node clock.js'] } };
    const database = { ...cron, cron: { ...cron.cron, value: [] }, database: next.database };

    expect(recommend(worker, ALL_PROVIDERS, ctx)).toEqual({ provider: 'do_app', reason: 'needs_background_worker' });
    expect(recommend(cron, ALL_PROVIDERS, ctx)).toEqual({ provider: 'do_app', reason: 'needs_cron' });
    expect(recommend(database, ALL_PROVIDERS, ctx)).toEqual({ provider: 'do_app', reason: 'needs_database' });
  });

  it('has nothing to recommend when nothing is available', () => {
    expect(recommend(analyse('express-server'), [], ctx)).toBeNull();
  });
});

describe('Dockerfile application port evidence', () => {
  it.each(['laravel-app', 'static-vite', 'express-server'])('reads one literal final-stage TCP port for %s', (name) => {
    const a = analyse(name, dir => writeFileSync(join(dir, 'Dockerfile'), 'FROM busybox AS build\nEXPOSE 9876\nFROM busybox\nEXPOSE 8080/tcp 5353/udp\n'));
    expect(a.port).toMatchObject({ value: 8080, certainty: 'sure', evidence: ['Dockerfile'] });
  });
  it.each(['EXPOSE 8080 9090', 'EXPOSE $PORT', 'EXPOSE 8000-8010', 'EXPOSE 0', 'EXPOSE 70000', 'EXPOSE 8080/udp'])('does not guess when final-stage evidence is ambiguous or invalid: %s', (expose) => {
    const a = analyse('express-server', dir => writeFileSync(join(dir, 'Dockerfile'), `FROM node:24\n${expose}\n`));
    expect(a.port).toMatchObject({ value: null, certainty: 'unknown' });
  });
  it('does not take a discarded build-stage port as final-stage evidence', () => {
    const a = analyse('static-vite', dir => writeFileSync(join(dir, 'Dockerfile'), 'FROM node:24 AS build\nEXPOSE 3000\nFROM nginx\n'));
    expect(a.port.value).toBeNull();
  });
  it('accepts repeated matching TCP declarations and continuation lines', () => {
    const a = analyse('static-vite', dir => writeFileSync(join(dir, 'Dockerfile'), 'FROM nginx\nEXPOSE 8080 \\\n8080/tcp\nEXPOSE 8080\n'));
    expect(a.port.value).toBe(8080);
  });
});
