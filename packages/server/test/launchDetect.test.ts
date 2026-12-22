/**
 * Recipe detection (launch/detect.ts): the recipe a folder gets when the project has none of its
 * own. Laravel, a Node front end, Prisma migrations and the configurations in
 * `.claude/launch.json`, each built from fixture folders.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { detectRecipe } from '../src/launch/detect.ts';
import { parseRecipe, type Recipe } from '../src/launch/recipe.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanup(dir);
});

/** A folder with these files (a string is written as it is, anything else as JSON, null is no file); a path ending in `/` is an empty folder. */
function folder(files: Record<string, unknown>): string {
  const dir = scratchDir();
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
    if (path.endsWith('/')) {
      mkdirSync(join(dir, path), { recursive: true });
      continue;
    }
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const CONCURRENTLY = 'npx concurrently "php artisan serve" "php artisan queue:listen --queue=a,b --tries=1" "npm run dev"';

/** A Laravel app with the files the detection looks at; `more` adds or replaces files. */
function laravel(more: Record<string, unknown> = {}): string {
  return folder({
    artisan: '#!/usr/bin/env php\n',
    'composer.json': { scripts: { dev: [CONCURRENTLY] } },
    'composer.lock': '{}',
    'package.json': { scripts: { dev: 'vite' } },
    'package-lock.json': '{}',
    'database/migrations/': '',
    'routes/console.php': "<?php\nSchedule::command('inspire')->daily();\n",
    ...more,
  });
}

function detected(dir: string): Recipe {
  const recipe = detectRecipe(dir);
  expect(recipe).not.toBeNull();
  return recipe!;
}

function composerWithDev(dev: unknown): Record<string, unknown> {
  return { 'composer.json': { scripts: { dev } } };
}

function refused(fn: () => unknown): DomainError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return error as DomainError;
  }
  throw new Error('expected a DomainError');
}

describe('Laravel', () => {
  it('detects a Laravel app like ContentTrail', () => {
    const r = detected(laravel());
    expect(r.url).toBe('http://localhost:{port}');
    expect(r.mainPort).toBe(8000);
    expect(r.env).toEqual({ APP_URL: 'http://localhost:{port}' });
    expect(r.steps.map((s) => [s.id, s.when])).toEqual([['composer', 'changed:composer.lock'], ['app-key', 'missing:.env'], ['npm', 'changed:package-lock.json'], ['migrate', 'migrations']]);
    expect(r.steps[0]!.run).toEqual(['composer', 'install', '--no-interaction']);
    // a fresh checkout's .env comes from its template with an empty key: Laravel cannot boot without one
    expect(r.steps[1]!.run).toEqual(['php', 'artisan', 'key:generate', '--no-interaction']);
    expect(r.steps[2]!.run).toEqual(['npm', 'ci']);
    expect(r.steps[3]!.run).toEqual(['php', 'artisan', 'migrate', '--no-interaction']);
    expect(r.services.map((s) => [s.id, s.kind])).toEqual([['serve', 'web'], ['vite', 'other'], ['queue', 'queue'], ['scheduler', 'scheduler']]);
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(['php', 'artisan', 'queue:listen', '--queue=a,b', '--tries=1']);
    expect(r.database).toEqual({ migrations: 'database/migrations', pendingCheck: { run: ['php', 'artisan', 'migrate:status'], pattern: '\\bPending\\b' } });
    expect(r.taskMode).toBeUndefined();
    expect(r.targets).toEqual([]);
  });

  it('starts the app on its own port, Vite until it says it is ready, and the scheduler as a worker', () => {
    const r = detected(laravel());
    expect(r.services.find((s) => s.id === 'serve')).toMatchObject({ run: ['php', 'artisan', 'serve', '--port={port}'], ready: { http: '/' } });
    expect(r.services.find((s) => s.id === 'vite')).toMatchObject({ run: ['npm', 'run', 'dev'], ready: { log: 'ready in' } });
    expect(r.services.find((s) => s.id === 'scheduler')!.run).toEqual(['php', 'artisan', 'schedule:work']);
  });

  it('falls back to php artisan queue:work and leaves out the scheduler when nothing is scheduled', () => {
    const r = detected(folder({ artisan: '', 'composer.json': { name: 'acme/app' }, 'composer.lock': '{}' }));
    expect(r.services.map((s) => [s.id, s.kind])).toEqual([['serve', 'web'], ['queue', 'queue']]);
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(['php', 'artisan', 'queue:work']);
    // Without package.json or migrations there is no npm step, no migrate step and no database block.
    expect(r.steps.map((s) => s.id)).toEqual(['composer', 'app-key']);
    expect(r.database).toBeUndefined();
  });

  it('needs both artisan and composer.json', () => {
    expect(detectRecipe(folder({ artisan: '' }))).toBeNull();
    expect(detectRecipe(folder({ 'composer.json': {}, 'composer.lock': '{}' }))).toBeNull();
  });

  it('keeps going when composer.json is not valid JSON', () => {
    const r = detected(folder({ artisan: '', 'composer.json': '{ not json' }));
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(['php', 'artisan', 'queue:work']);
  });

  it('installs on every start when there is no lock file to compare', () => {
    const r = detected(folder({ artisan: '', 'composer.json': {}, 'package.json': { scripts: { dev: 'vite' } } }));
    expect(r.steps.map((s) => [s.id, s.run, s.when])).toEqual([
      ['composer', ['composer', 'install', '--no-interaction'], 'always'],
      ['app-key', ['php', 'artisan', 'key:generate', '--no-interaction'], 'missing:.env'],
      ['npm', ['npm', 'install'], 'always'],
    ]);
  });

  it('installs with the package manager the lock file belongs to', () => {
    const r = detected(laravel({ 'package-lock.json': null, 'pnpm-lock.yaml': '' }));
    const step = r.steps.find((s) => s.id === 'pnpm')!;
    expect(step).toMatchObject({ run: ['pnpm', 'install', '--frozen-lockfile'], when: 'changed:pnpm-lock.yaml' });
    expect(r.steps.map((s) => s.id)).not.toContain('npm');
    expect(r.services.find((s) => s.id === 'vite')!.run).toEqual(['pnpm', 'run', 'dev']);
  });

  it('runs a front-end dev script that is not Vite without waiting for a Vite message', () => {
    const r = detected(laravel({ 'package.json': { scripts: { dev: 'mix watch' } } }));
    const assets = r.services.find((s) => s.id === 'assets')!;
    expect(assets).toMatchObject({ run: ['npm', 'run', 'dev'], kind: 'other' });
    expect(assets.ready).toBeUndefined();
    expect(r.services.map((s) => s.id)).not.toContain('vite');
  });

  it('leaves out the npm step and the front end when package.json has no dev script', () => {
    const r = detected(laravel({ 'package.json': { scripts: { build: 'vite build' } } }));
    expect(r.steps.map((s) => s.id)).toEqual(['composer', 'app-key', 'migrate']);
    expect(r.services.map((s) => s.id)).toEqual(['serve', 'queue', 'scheduler']);
  });

  it('ignores .claude/launch.json and Prisma, because Laravel is in charge', () => {
    const r = detected(laravel({
      '.claude/launch.json': { configurations: [{ name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 3000 }] },
      'prisma/migrations/': '',
    }));
    expect(r.url).toBe('http://localhost:{port}');
    expect(r.services.map((s) => s.id)).toEqual(['serve', 'vite', 'queue', 'scheduler']);
    expect(r.steps.map((s) => s.id)).toEqual(['composer', 'app-key', 'npm', 'migrate']);
  });
});

describe('the Laravel queue command', () => {
  // The real shape: a composer script array whose concurrently entry quotes each process.
  const contentTrail = [
    'Composer\\Config::disableProcessTimeout',
    'npx concurrently -c "#93c5fd,#c4b5fd,#fb7185,#fdba74" "php artisan serve" "php artisan queue:listen --queue=agent-tasks,social-replies,default --tries=1 --timeout=0" "php artisan pail --timeout=0" "npm run dev" --names=server,queue,logs,vite --kill-others',
  ];
  const expected = ['php', 'artisan', 'queue:listen', '--queue=agent-tasks,social-replies,default', '--tries=1', '--timeout=0'];

  it.each([
    ['an array of scripts, searching every one', contentTrail],
    ['a single string', contentTrail[1]],
    ['single quotes', "npx concurrently 'php artisan serve' 'php artisan queue:listen --queue=agent-tasks,social-replies,default --tries=1 --timeout=0'"],
    ['escaped double quotes left in the decoded text', 'npx concurrently \\"php artisan serve\\" \\"php artisan queue:listen --queue=agent-tasks,social-replies,default --tries=1 --timeout=0\\"'],
  ])('is read from %s', (_name, dev) => {
    const r = detected(laravel(composerWithDev(dev)));
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(expected);
  });

  it('is queue:work when that is what the script runs', () => {
    const r = detected(laravel(composerWithDev('npx concurrently "php artisan serve" "php artisan queue:work --sleep=3"')));
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(['php', 'artisan', 'queue:work', '--sleep=3']);
  });

  it('takes the first quoted part that has a queue command', () => {
    const r = detected(laravel(composerWithDev('npx concurrently "php artisan queue:work --queue=first" "php artisan queue:listen --queue=second"')));
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(['php', 'artisan', 'queue:work', '--queue=first']);
  });

  it('keeps only the command that has the queue worker when a quoted part chains several', () => {
    const r = detected(laravel(composerWithDev('npx concurrently "php artisan migrate:fresh && php artisan queue:work --tries=3 && npm run dev"')));
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(['php', 'artisan', 'queue:work', '--tries=3']);
  });

  it.each([
    ['an environment variable in front', 'npx concurrently "APP_ENV=local php artisan queue:work"'],
    ['a shell substitution', 'npx concurrently "php artisan queue:work --queue=$(hostname)"'],
    ['a redirection', 'npx concurrently "php artisan queue:work > queue.log"'],
    ['no artisan in the command', 'npx concurrently "supervisorctl restart queue:work"'],
    ['the command outside any quotes', 'php artisan queue:work --tries=9'],
  ])('is php artisan queue:work when the script has %s, which cannot be split into an argv list safely', (_name, dev) => {
    const r = detected(laravel(composerWithDev(dev)));
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(['php', 'artisan', 'queue:work']);
  });

  it('is php artisan queue:work when the dev script is not text', () => {
    const r = detected(laravel(composerWithDev({ nope: 1 })));
    expect(r.services.find((s) => s.id === 'queue')!.run).toEqual(['php', 'artisan', 'queue:work']);
  });
});

describe('the Laravel scheduler', () => {
  const idsOf = (dir: string): string[] => detected(dir).services.map((s) => s.id);

  it('is there when routes/console.php schedules something', () => {
    expect(idsOf(laravel())).toContain('scheduler');
  });

  it('is there when the older app/Console/Kernel.php schedules something', () => {
    const dir = laravel({
      'routes/console.php': null,
      'app/Console/Kernel.php': "<?php\nclass Kernel {\n  protected function schedule(Schedule $schedule): void\n  {\n    $schedule->command('inspire')->hourly();\n  }\n}\n",
    });
    expect(idsOf(dir)).toContain('scheduler');
  });

  it('is there when Kernel.php calls ->schedule(', () => {
    expect(idsOf(laravel({ 'routes/console.php': null, 'app/Console/Kernel.php': '<?php\n$this->app->booted(fn () => $this->schedule($x));\n$kernel->schedule($y);\n' }))).toContain('scheduler');
  });

  it.each([
    ['no scheduling files', { 'routes/console.php': null }],
    ['a console.php that only defines commands', { 'routes/console.php': "<?php\nArtisan::command('inspire', fn () => 1);\nuse Illuminate\\Support\\Facades\\Schedule;\n" }],
    ['a commented-out Schedule:: call', { 'routes/console.php': "<?php\n// Schedule::command('inspire')->daily();\n# Schedule::command('x')->daily();\n/*\n * Schedule::command('y')->daily();\n */\n" }],
    ['the Kernel.php stub with the example commented out', { 'routes/console.php': null, 'app/Console/Kernel.php': "<?php\nclass Kernel {\n  protected function schedule(Schedule $schedule): void\n  {\n    // $schedule->command('inspire')->hourly();\n  }\n}\n" }],
  ])('is left out with %s', (_name, more) => {
    expect(idsOf(laravel(more))).not.toContain('scheduler');
  });
});

describe('a Node front end', () => {
  it('detects it through detectCommand, with no url so the printed one is used', () => {
    const r = detected(folder({ 'package.json': { scripts: { dev: 'vite' }, devDependencies: { vite: '^5.0.0' } } }));
    expect(r.services).toEqual([{ id: 'dev', kind: 'web', run: ['npm', 'run', 'dev', '--', '--port', '{port}'] }]);
    expect(r.url).toBeUndefined();
    expect(r.mainPort).toBeUndefined();
    expect(r.steps).toEqual([]);
    expect(r.database).toBeUndefined();
  });

  it('uses the package manager of the lock file', () => {
    const r = detected(folder({ 'package.json': { scripts: { dev: 'next dev' } }, 'pnpm-lock.yaml': '' }));
    expect(r.services[0]!.run).toEqual(['pnpm', 'run', 'dev', '--port', '{port}']);
  });

  it('is nothing when the dev script is not a front-end tool or package.json is broken', () => {
    expect(detectRecipe(folder({ 'package.json': { scripts: { dev: 'tsx watch src/server.ts' } } }))).toBeNull();
    expect(detectRecipe(folder({ 'package.json': '{ not json' }))).toBeNull();
  });
});

describe('Prisma', () => {
  it('adds prisma migrate deploy when prisma/migrations exists', () => {
    const r = detected(folder({ 'package.json': { scripts: { dev: 'vite' } }, 'prisma/migrations/': '' }));
    expect(r.steps).toEqual([{ id: 'migrate', run: ['npx', 'prisma', 'migrate', 'deploy'], when: 'migrations' }]);
    expect(r.database).toEqual({ migrations: 'prisma/migrations' });
    expect(r.services.map((s) => s.id)).toEqual(['dev']);
  });

  it('is not detected without migrations', () => {
    const r = detected(folder({ 'package.json': { scripts: { dev: 'vite' } }, 'prisma/schema.prisma': 'model A { id Int @id }' }));
    expect(r.steps).toEqual([]);
    expect(r.database).toBeUndefined();
  });

  it('does not make a recipe of its own, because it would only migrate a database and start nothing', () => {
    expect(detectRecipe(folder({ 'prisma/migrations/': '' }))).toBeNull();
    expect(detectRecipe(folder({ 'package.json': { scripts: { dev: 'tsx watch src/server.ts' } }, 'prisma/migrations/': '' }))).toBeNull();
  });

  it('migrates a project that only has .claude/launch.json services', () => {
    const r = detected(folder({
      '.claude/launch.json': { configurations: [{ name: 'api', runtimeExecutable: 'node', runtimeArgs: ['server.mjs'] }] },
      'prisma/migrations/': '',
    }));
    expect(r.steps.map((s) => s.id)).toEqual(['migrate']);
    expect(r.services.map((s) => s.id)).toEqual(['api']);
  });
});

describe('.claude/launch.json', () => {
  const config = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name, runtimeExecutable: 'npm', runtimeArgs: ['run', name], ...extra });
  const launch = (...configurations: unknown[]): string => folder({ '.claude/launch.json': { version: '0.0.1', configurations } });

  it('reads configurations as services', () => {
    const r = detected(folder({ '.claude/launch.json': { configurations: [{ name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 3000 }] } }));
    expect(r.services).toEqual([{ id: 'web', label: 'web', kind: 'web', run: ['npm', 'run', 'dev'] }]);
    expect(r.url).toBe('http://localhost:{port}');
    expect(r.mainPort).toBe(3000);
    expect(r.steps).toEqual([]);
  });

  it('takes a configuration without arguments as its program alone', () => {
    expect(detected(launch({ name: 'tool', runtimeExecutable: 'mailhog' })).services[0]!.run).toEqual(['mailhog']);
  });

  it('makes the id from the name', () => {
    const r = detected(launch(config('My Web App!'), config('--Admin_panel--'), config('A'.repeat(40))));
    expect(r.services.map((s) => s.id)).toEqual(['my-web-app', 'admin-panel', 'a'.repeat(31)]);
    expect(r.services.map((s) => s.label)).toEqual(['My Web App!', '--Admin_panel--', 'A'.repeat(40)]);
  });

  it('does not end an id in a dash after cutting it to 31 characters', () => {
    const r = detected(launch(config(`${'b'.repeat(30)} tail`)));
    expect(r.services[0]!.id).toBe('b'.repeat(30));
  });

  it('skips a configuration with no id to make, a reserved id, a duplicate or no program', () => {
    const r = detected(launch(
      config('!!!'),
      config('3000 dev'),
      config('env'),
      config('Database'),
      config('taskMode'),
      config('first'),
      config('First'),
      { name: 'no-program', runtimeArgs: ['run', 'x'] },
      { name: 'blank-program', runtimeExecutable: '  ' },
      { runtimeExecutable: 'npm' },
      'a string',
      null,
      config('last'),
    ));
    expect(r.services.map((s) => s.id)).toEqual(['first', 'last']);
  });

  it('skips a configuration whose arguments are not text', () => {
    const r = detected(launch({ name: 'odd', runtimeExecutable: 'npm', runtimeArgs: ['run', 3] }, { name: 'odder', runtimeExecutable: 'npm', runtimeArgs: 'run dev' }, config('fine')));
    expect(r.services.map((s) => s.id)).toEqual(['fine']);
  });

  it('takes the url from the first usable configuration only, and only from a valid port', () => {
    expect(detected(launch(config('a'), config('b', { port: 4000 }))).url).toBeUndefined();
    expect(detected(launch({ name: 'skipped', port: 9999 }, config('a', { port: 4000 }), config('b', { port: 5000 })))).toMatchObject({ url: 'http://localhost:{port}', mainPort: 4000 });
    expect(detected(launch(config('a', { port: '4000' }))).url).toBeUndefined();
    expect(detected(launch(config('a', { port: 0 }))).url).toBeUndefined();
    expect(detected(launch(config('a', { port: 70000 }))).url).toBeUndefined();
    expect(detected(launch(config('a', { port: 80.5 }))).url).toBeUndefined();
  });

  it('marks the service that sets the url as the web one, and the others as other', () => {
    const r = detected(launch(config('a', { port: 4000 }), config('b', { port: 5000 }), config('c')));
    expect(r.services.map((s) => [s.id, s.kind])).toEqual([['a', 'web'], ['b', 'other'], ['c', 'other']]);
  });

  it('keeps the Node service and the configurations, and drops a later one with the same id', () => {
    const r = detected(folder({
      'package.json': { scripts: { dev: 'vite' } },
      '.claude/launch.json': { configurations: [{ name: 'dev', runtimeExecutable: 'npm', runtimeArgs: ['run', 'storybook'], port: 5173 }, config('docs')] },
    }));
    expect(r.services.map((s) => [s.id, s.run])).toEqual([['dev', ['npm', 'run', 'dev', '--', '--port', '{port}']], ['docs', ['npm', 'run', 'docs']]]);
    expect(r.url).toBe('http://localhost:{port}');
    expect(r.mainPort).toBe(5173);
  });

  it('does not start the same command twice, but still takes its port', () => {
    const r = detected(folder({
      'package.json': { scripts: { dev: 'vite' } },
      '.claude/launch.json': { configurations: [{ name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 3000 }] },
    }));
    expect(r.services.map((s) => s.id)).toEqual(['dev']);
    expect(r.url).toBe('http://localhost:{port}');
    expect(r.mainPort).toBe(3000);
  });

  it('drops a service whose id is already a step', () => {
    const r = detected(folder({
      'package.json': { scripts: { dev: 'vite' } },
      'prisma/migrations/': '',
      '.claude/launch.json': { configurations: [config('migrate'), config('worker')] },
    }));
    expect(r.steps.map((s) => s.id)).toEqual(['migrate']);
    expect(r.services.map((s) => s.id)).toEqual(['dev', 'worker']);
  });

  it('is nothing when the file is not valid JSON, has no configurations or none that can run', () => {
    expect(detectRecipe(folder({ '.claude/launch.json': '{ not json' }))).toBeNull();
    expect(detectRecipe(folder({ '.claude/launch.json': { configurations: 'web' } }))).toBeNull();
    expect(detectRecipe(folder({ '.claude/launch.json': [] }))).toBeNull();
    expect(detectRecipe(folder({ '.claude/launch.json': { configurations: [{ name: 'x' }] } }))).toBeNull();
  });

  it('refuses a configuration that erases data, with the reason', () => {
    const dir = launch({ name: 'reset', runtimeExecutable: 'php', runtimeArgs: ['artisan', 'migrate:fresh'] });
    const error = refused(() => detectRecipe(dir));
    expect(error.code).toBe('validation_error');
    expect(error.message).toMatch(/migrate:fresh/);
  });
});

describe('nothing to detect', () => {
  it('returns null for a folder with nothing it knows', () => {
    expect(detectRecipe(folder({ 'README.md': '# hello\n', 'main.py': 'print(1)\n' }))).toBeNull();
  });

  it('returns null for a folder that does not exist', () => {
    expect(detectRecipe(join(folder({}), 'missing'))).toBeNull();
  });
});

describe('every result is a valid recipe', () => {
  it('survives parseRecipe unchanged', () => {
    for (const dir of [laravel(), folder({ 'package.json': { scripts: { dev: 'vite' } }, 'prisma/migrations/': '' })]) {
      const r = detected(dir);
      expect(parseRecipe(r)).toEqual(r);
    }
  });
});
