/**
 * The launch recipe (launch/recipe.ts): its shape, the destructive-command refusal that holds for
 * every source, the {port} placeholders, the source order and the badge for what a task's branch
 * changed in the recipe.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { destructiveReason, expandPorts, mainPortOf, migratesSchema, parseRecipe, portNames, RECIPE_FILE, resolveRecipe, withMainPort, type Recipe } from '../src/launch/recipe.ts';
import { withRequestLocale } from '../src/locale.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanup(dir);
});

function tracked(): string {
  const dir = scratchDir();
  dirs.push(dir);
  return dir;
}

function repoWith(recipe: unknown): string {
  const dir = tracked();
  mkdirSync(join(dir, '.orqestria'), { recursive: true });
  writeFileSync(join(dir, RECIPE_FILE), typeof recipe === 'string' ? recipe : JSON.stringify(recipe));
  return dir;
}

const noDetect = (): Recipe | null => null;

function validationError(fn: () => unknown): DomainError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('validation_error');
    return error as DomainError;
  }
  throw new Error('expected a validation_error, nothing was thrown');
}

describe('parseRecipe', () => {
  it('parses the spec example and fills defaults', () => {
    const r = parseRecipe({
      url: 'http://localhost:{port}',
      steps: [{ id: 'm', run: ['php', 'artisan', 'migrate'], when: 'migrations' }],
      services: [{ id: 'serve', run: ['php', 'artisan', 'serve', '--port={port}'], ready: { http: '/' } }],
    });
    expect(r.env).toEqual({});
    expect(r.targets).toEqual([]);
    expect(r.services[0]!.kind).toBe('other');
    expect(r.steps[0]!.when).toBe('migrations');
    expect(r.services[0]!.ready).toEqual({ http: '/' });
  });

  it('defaults steps and services to empty lists', () => {
    const r = parseRecipe({});
    expect(r).toEqual({ env: {}, steps: [], services: [], targets: [] });
  });

  it('accepts the whole shape', () => {
    const r = parseRecipe({
      url: 'http://localhost:{port}',
      mainPort: 8000,
      env: { APP_URL: 'http://localhost:{port}', VITE_PORT: '{port:vite}' },
      steps: [
        { id: 'composer', label: 'Composer', run: ['composer', 'install'], when: 'changed:composer.lock' },
        { id: 'warm', run: ['php', 'artisan', 'optimize'], when: 'always' },
      ],
      services: [
        { id: 'serve', run: ['php', 'artisan', 'serve', '--port={port}'], kind: 'web', ready: { http: '/', port: true, log: 'started' } },
        { id: 'queue', kind: 'queue', run: ['php', 'artisan', 'queue:work'] },
        { id: 'scheduler', kind: 'scheduler', run: ['php', 'artisan', 'schedule:work'] },
      ],
      database: { migrations: 'database/migrations', connection: 'sqlite', path: 'database/database.sqlite', pendingCheck: { run: ['php', 'artisan', 'migrate:status'], pattern: 'Pending|No$' } },
      taskMode: { blankEnv: ['EXAMPLE_SOCIAL_ACCESS_TOKEN'] },
      targets: [{ name: 'Staging', url: 'https://staging.example.com' }],
      readyTimeoutSeconds: 120,
    });
    expect(r.steps.map((s) => s.when)).toEqual(['changed:composer.lock', 'always']);
    expect(r.services.map((s) => s.kind)).toEqual(['web', 'queue', 'scheduler']);
    expect(r.database?.connection).toBe('sqlite');
    expect(r.taskMode).toEqual({ blankEnv: ['EXAMPLE_SOCIAL_ACCESS_TOKEN'] });
    expect(r.readyTimeoutSeconds).toBe(120);
  });

  it('rejects a shell string, duplicate ids and a non-http target', () => {
    const shell = validationError(() => parseRecipe({ steps: [{ id: 'a', run: 'npm run dev' }] }));
    expect(shell.message).toMatch(/argv/);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: [] }] })).toThrow(DomainError);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: [''] }] })).toThrow(DomainError);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: ['npm', 'ci'] }, { id: 'a', run: ['npm', 'test'] }] })).toThrow(/duplicate id "a"/i);
    expect(() => parseRecipe({ services: [{ id: 'a', run: ['x'] }, { id: 'a', run: ['y'] }] })).toThrow(/duplicate id "a"/i);
    expect(() => parseRecipe({ targets: [{ name: 'x', url: 'ftp://x' }] })).toThrow(DomainError);
    expect(() => parseRecipe({ targets: [{ name: 'x', url: 'javascript:alert(1)' }] })).toThrow(DomainError);
  });

  it('refuses a NUL byte in a command, the pending check included', () => {
    const step = validationError(() => parseRecipe({ steps: [{ id: 'a', run: ['npm', 'c\0i'] }] }));
    expect(step.details?.issues).toEqual([{ path: 'steps.0.run.1', message: 'must not contain a NUL character' }]);
    expect(() => parseRecipe({ services: [{ id: 'a', run: ['\0'] }] })).toThrow(DomainError);
    const check = validationError(() => parseRecipe({ database: { migrations: 'database/migrations', pendingCheck: { run: ['php', 'artisan', 'migrate:status\0'], pattern: 'x' } } }));
    expect(check.details?.issues).toEqual([{ path: 'database.pendingCheck.run.2', message: 'must not contain a NUL character' }]);
  });

  it('keeps step and service ids apart from each other', () => {
    expect(() => parseRecipe({ steps: [{ id: 'queue', run: ['x'] }], services: [{ id: 'queue', run: ['y'] }] })).toThrow(/duplicate id "queue"/i);
  });

  it('reserves the ids changedByBranch uses for the env, taskMode, database and url sections', () => {
    for (const id of ['env', 'database', 'taskMode', 'url']) {
      expect(() => parseRecipe({ steps: [{ id, run: ['x'] }] }), `step ${id}`).toThrow(DomainError);
      expect(() => parseRecipe({ services: [{ id, run: ['x'] }] }), `service ${id}`).toThrow(DomainError);
    }
    expect(() => parseRecipe({ steps: [{ id: 'env', run: ['x'] }] })).toThrow(/reserved/);
    expect(() => parseRecipe({ steps: [{ id: 'envs', run: ['x'] }, { id: 'database-setup', run: ['y'] }] })).not.toThrow();
  });

  it('rejects ids that are not lower-case words, unknown keys and unknown kinds', () => {
    for (const id of ['', 'Migrate', '1st', 'a_b', 'a b', 'a'.repeat(32)]) {
      expect(() => parseRecipe({ steps: [{ id, run: ['x'] }] }), `id ${JSON.stringify(id)}`).toThrow(DomainError);
    }
    expect(() => parseRecipe({ steps: [{ id: 'a'.repeat(31), run: ['x'] }] })).not.toThrow();
    expect(() => parseRecipe({ unknown: 1 })).toThrow(/unknown/);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: ['x'], shell: true }] })).toThrow(DomainError);
    expect(() => parseRecipe({ services: [{ id: 'a', run: ['x'], kind: 'cron' }] })).toThrow(DomainError);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: ['x'], when: 'sometimes' }] })).toThrow(DomainError);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: ['x'], when: 'changed:' }] })).toThrow(DomainError);
    expect(() => parseRecipe(null)).toThrow(DomainError);
    expect(() => parseRecipe('url')).toThrow(DomainError);
  });

  it('keeps paths inside the folder and refuses credentials in urls', () => {
    expect(() => parseRecipe({ database: { migrations: '../elsewhere' } })).toThrow(DomainError);
    expect(() => parseRecipe({ database: { migrations: '/var/db/migrations' } })).toThrow(DomainError);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: ['x'], when: 'changed:../secret' }] })).toThrow(DomainError);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: ['x'], when: 'missing:../secret' }] })).toThrow(DomainError);
    expect(() => parseRecipe({ steps: [{ id: 'a', run: ['x'], when: 'missing:' }] })).toThrow(DomainError);
    expect(parseRecipe({ steps: [{ id: 'a', run: ['x'], when: 'missing:database/database.sqlite' }] }).steps[0]!.when).toBe('missing:database/database.sqlite');
    expect(() => parseRecipe({ url: 'http://user:secret@localhost:{port}' })).toThrow(DomainError);
    expect(() => parseRecipe({ url: 'localhost:3000' })).toThrow(DomainError);
  });

  it('validates env names, blank keys, ports and the pending-check pattern', () => {
    expect(() => parseRecipe({ env: { 'A=B': 'x' } })).toThrow(DomainError);
    expect(() => parseRecipe({ env: { A: 'one\nTWO=2' } })).toThrow(DomainError);
    expect(() => parseRecipe({ env: { A: 1 } })).toThrow(DomainError);
    expect(() => parseRecipe({ taskMode: { blankEnv: ['bad key'] } })).toThrow(DomainError);
    expect(() => parseRecipe({ mainPort: 0 })).toThrow(DomainError);
    expect(() => parseRecipe({ mainPort: 70000 })).toThrow(DomainError);
    expect(() => parseRecipe({ database: { migrations: 'm', pendingCheck: { run: ['x'], pattern: '(' } } })).toThrow(DomainError);
  });

  it('says what is wrong with an env key in its own words, and that the issue is about the key', () => {
    const error = validationError(() => parseRecipe({ env: { '1BAD': 'x', GOOD: 'two\nlines' } }));
    expect(error.details?.issues).toEqual([
      { path: 'env.1BAD', message: 'must be a plain environment variable name', on: 'key' },
      { path: 'env.GOOD', message: 'must be a single line' },
    ]);
    expect(error.message).toContain('env.1BAD: must be a plain environment variable name');
    const hu = withRequestLocale('hu', () => validationError(() => parseRecipe({ env: { '1BAD': 'x' } })));
    expect(hu.details?.issues).toEqual([{ path: 'env.1BAD', message: expect.not.stringMatching(/Invalid key/), on: 'key' }]);
  });

  it('clamps the readiness timeout to 5-600 seconds', () => {
    expect(parseRecipe({ readyTimeoutSeconds: 1 }).readyTimeoutSeconds).toBe(5);
    expect(parseRecipe({ readyTimeoutSeconds: 9000 }).readyTimeoutSeconds).toBe(600);
    expect(parseRecipe({ readyTimeoutSeconds: 45 }).readyTimeoutSeconds).toBe(45);
    expect(parseRecipe({}).readyTimeoutSeconds).toBeUndefined();
    expect(() => parseRecipe({ readyTimeoutSeconds: '90' })).toThrow(DomainError);
  });
});

describe('Orqestria’s own recipe', () => {
  it('builds the UI and starts the runtime on the planned port, at 4317 in the person’s checkout', () => {
    const file = join(import.meta.dirname, '..', '..', '..', RECIPE_FILE);
    const recipe = parseRecipe(JSON.parse(readFileSync(file, 'utf8')));
    expect(recipe.steps).toEqual([expect.objectContaining({ id: 'ui', run: ['npm', 'run', 'build', '-w', '@orqestria/ui'], when: 'always' })]);
    expect(recipe.services).toEqual([expect.objectContaining({ id: 'runtime', run: ['npm', 'start'], kind: 'web' })]);
    expect(recipe).toMatchObject({ url: 'http://localhost:{port}', mainPort: 4317, env: { ORQESTRIA_PORT: '{port}' } });
  });
});

describe('the language of the issues', () => {
  it('words the message and its own issue texts in the language of the request that checks the recipe', () => {
    const bad = { steps: [{ id: 'Bad', run: 'npm run dev' }, { id: 'x', run: ['php', 'artisan', 'db:wipe'] }] };
    const hu = withRequestLocale('hu', () => validationError(() => parseRecipe(bad)));
    expect(hu.message).toMatch(/^Hibás az indítási recept: /);
    expect(hu.details?.issues).toEqual([
      { path: 'steps.0.id', message: expect.stringMatching(/^csak kisbetűkből/) },
      { path: 'steps.0.run', message: expect.stringMatching(/^argv-listának kell lennie/) },
      { path: 'steps.1.run', message: expect.stringMatching(/^artisan db:wipe: ez törli/) },
    ]);
    const de = withRequestLocale('de', () => validationError(() => parseRecipe(bad)));
    expect(de.message).toMatch(/^Das Startrezept ist ungültig: steps\.0\.id: darf nur Kleinbuchstaben/);
    expect(validationError(() => parseRecipe(bad)).message).toMatch(/^Invalid launch recipe: steps\.0\.id: must be lower-case/);
  });
});

describe('a native app service', () => {
  it('accepts a service that opens a window, with a window ready check', () => {
    const r = parseRecipe({ services: [{ id: 'game', run: ['./build/Game'], kind: 'app', ready: { window: true } }] });
    expect(r.services[0]).toMatchObject({ kind: 'app', ready: { window: true } });
  });
});

describe('a mobile app service', () => {
  it('takes a phone in place of a command: its package inside the folder and the app id, as a native app', () => {
    const r = parseRecipe({ services: [{ id: 'phone', device: { platform: 'android', app: 'app/build/outputs/apk/debug/app-debug.apk', id: 'com.example.tides' } }] });
    expect(r.services[0]).toMatchObject({ kind: 'app', run: [], device: { platform: 'android', id: 'com.example.tides' } });
  });

  it('refuses a phone with a command too, without either, with a package outside the folder or a made-up id', () => {
    const phone = { platform: 'android', app: 'app.apk', id: 'com.example.tides' };
    expect(() => parseRecipe({ services: [{ id: 'phone', run: ['./gradlew'], device: phone }] })).toThrow();
    expect(() => parseRecipe({ services: [{ id: 'phone' }] })).toThrow();
    expect(() => parseRecipe({ services: [{ id: 'phone', device: { ...phone, app: '../other/app.apk' } }] })).toThrow();
    expect(() => parseRecipe({ services: [{ id: 'phone', device: { ...phone, id: 'tides app' } }] })).toThrow();
  });
});

describe('programs kept in the Orqestria folder', () => {
  it('refuses a step or service that runs or builds something under .orqestria/', () => {
    const harness = { services: [{ id: 'app', run: ['node', '.orqestria/preview/run.ts', '{port}'], kind: 'web' }] };
    expect(() => parseRecipe(harness)).toThrow(/\.orqestria\/preview\/run\.ts/);
    const build = { steps: [{ id: 'ui', run: ['node', 'node_modules/vite/bin/vite.js', 'build', './.orqestria/preview'] }] };
    expect(() => parseRecipe(build)).toThrow(DomainError);
    const option = { services: [{ id: 'app', run: ['node', 'server.js', '--config=.orqestria/app.json'], kind: 'web' }] };
    expect(() => parseRecipe(option)).toThrow(DomainError);
  });

  it('accepts the project\'s own programs and folders that only look alike', () => {
    expect(() => parseRecipe({ services: [{ id: 'app', run: ['npm', 'start'], kind: 'web' }] })).not.toThrow();
    expect(() => parseRecipe({ services: [{ id: 'app', run: ['php', '-S', '127.0.0.1:{port}', 'scripts/launch-router.php'], kind: 'web' }] })).not.toThrow();
    expect(() => parseRecipe({ steps: [{ id: 'build', run: ['node', 'tools/orqestria-preview.js'] }] })).not.toThrow();
  });
});

describe('destructive commands', () => {
  it('refuses destructive commands with the reason', () => {
    expect(() => parseRecipe({ steps: [{ id: 'x', run: ['php', 'artisan', 'migrate:fresh'] }], services: [] })).toThrow(/migrate:fresh/);
    expect(destructiveReason(['npx', 'prisma', 'migrate', 'reset'])).toMatch(/prisma migrate reset/);
    expect(destructiveReason(['php', 'artisan', 'migrate'])).toBeNull();
  });

  it('reports the failing path as an issue', () => {
    const error = validationError(() => parseRecipe({ steps: [{ id: 'ok', run: ['npm', 'ci'] }], services: [{ id: 'bad', run: ['php', 'artisan', 'db:wipe'] }] }));
    expect(error.details?.issues).toEqual([{ path: 'services.0.run', message: expect.stringMatching(/artisan db:wipe/) }]);
  });

  it.each([
    [['php', 'artisan', 'migrate:fresh'], /artisan migrate:fresh/],
    [['php', 'artisan', 'migrate:reset'], /artisan migrate:reset/],
    [['php', 'artisan', 'migrate:rollback'], /artisan migrate:rollback/],
    [['php', 'artisan', 'migrate:refresh'], /artisan migrate:refresh/],
    [['php', 'artisan', 'db:wipe'], /artisan db:wipe/],
    [['php', 'artisan', 'migrate:fresh', '--seed'], /artisan migrate:fresh/],
    [['php', 'artisan', '--env=testing', 'migrate:fresh'], /artisan migrate:fresh/],
    [['./artisan', 'migrate:rollback'], /artisan migrate:rollback/],
    [['./vendor/bin/sail', 'artisan', 'migrate:fresh'], /artisan migrate:fresh/],
    [['docker', 'compose', 'exec', 'app', 'php', 'artisan', 'db:wipe'], /artisan db:wipe/],
    [['prisma', 'migrate', 'reset', '--force'], /prisma migrate reset/],
    [['./node_modules/.bin/prisma', 'migrate', 'reset'], /prisma migrate reset/],
    [['npx', 'prisma', '--schema', 'db/schema.prisma', 'migrate', 'reset'], /prisma migrate reset/],
    [['npx', 'prisma@latest', 'migrate', 'reset'], /prisma migrate reset/],
    [['npx', 'prisma@5.22.0', 'migrate', 'reset', '--force'], /prisma migrate reset/],
    [['npx', '-y', 'prisma@latest', 'db', 'push', '--force-reset'], /prisma db push --force-reset/],
    [['npx', 'prisma', 'migrate', '--schema', 'x.prisma', 'reset'], /prisma migrate reset/],
    [['npx', 'prisma', 'migrate', '--schema=x.prisma', 'reset'], /prisma migrate reset/],
    [['npx', 'prisma', 'db', '--schema', 'x.prisma', 'push', '--force-reset'], /prisma db push --force-reset/],
    [['npx', 'prisma', 'db', 'push', '--force-reset=true'], /prisma db push --force-reset/],
    [['npx', 'prisma', 'db', 'push', '--force-reset'], /prisma db push --force-reset/],
    [['pnpm', 'dlx', 'prisma', 'db', 'push', '--accept-data-loss', '--force-reset'], /prisma db push --force-reset/],
    [['rails', 'db:drop'], /rails db:drop/],
    [['bin/rails', 'db:reset'], /rails db:reset/],
    [['bundle', 'exec', 'rails', 'db:schema:load'], /rails db:schema:load/],
    [['rake', 'db:drop'], /rake db:drop/],
    [['bundle', 'exec', 'rake', 'db:reset'], /rake db:reset/],
    [['rake', 'db:schema:load'], /rake db:schema:load/],
    [['sh', '-c', 'php artisan migrate:fresh'], /artisan migrate:fresh/],
    [['bash', '-lc', 'php artisan migrate && php artisan db:wipe'], /artisan db:wipe/],
    [['sh', '-c', "npx prisma 'migrate' 'reset';"], /prisma migrate reset/],
    // artisan takes any unambiguous abbreviation of each part of a command name, in any case
    [['php', 'artisan', 'migrate:fr'], /artisan migrate:fr \(migrate:fresh\)/],
    [['php', 'artisan', 'mi:fresh'], /artisan mi:fresh \(migrate:fresh\)/],
    [['php', 'artisan', 'db:w'], /artisan db:w \(db:wipe\)/],
    [['php', 'artisan', 'm:rol'], /artisan m:rol \(migrate:rollback\)/],
    [['php', 'artisan', 'migrate:refr'], /artisan migrate:refr \(migrate:refresh\)/],
    [['php', 'artisan', 'migrate:re'], /artisan migrate:re \(migrate:reset\)/],
    [['php', 'artisan', 'MIGRATE:FRESH'], /artisan MIGRATE:FRESH \(migrate:fresh\)/],
    [['php', 'artisan', ':fresh'], /artisan :fresh \(migrate:fresh\)/],
    [['./vendor/bin/sail', 'artisan', 'd:wi', '--force'], /artisan d:wi \(db:wipe\)/],
    [['sh', '-c', 'php artisan mi:fr'], /artisan mi:fr \(migrate:fresh\)/],
    // the other rails and rake tasks that drop, re-create or empty the database
    [['rails', 'db:setup'], /rails db:setup/],
    [['bin/rails', 'db:migrate:reset'], /rails db:migrate:reset/],
    [['rake', 'db:drop:all'], /rake db:drop:all/],
    [['rails', 'db:purge'], /rails db:purge/],
    [['bundle', 'exec', 'rake', 'db:truncate_all'], /rake db:truncate_all/],
    // and the ones that roll back or replace the schema (N1)
    [['rails', 'db:rollback'], /rails db:rollback/],
    [['bin/rails', 'db:migrate:redo'], /rails db:migrate:redo/],
    [['rake', 'db:migrate:down', 'VERSION=20261019000000'], /rake db:migrate:down/],
    [['bundle', 'exec', 'rails', 'db:structure:load'], /rails db:structure:load/],
    // and each of them for one database of a multi-database app
    [['rails', 'db:drop:primary'], /rails db:drop:primary/],
    [['bin/rails', 'db:rollback:primary', 'STEP=2'], /rails db:rollback:primary/],
    [['rails', 'db:schema:load:animals'], /rails db:schema:load:animals/],
    [['rake', 'db:migrate:redo:primary'], /rake db:migrate:redo:primary/],
    [['rails', 'db:migrate:down:primary', 'VERSION=20261019000000'], /rails db:migrate:down:primary/],
    [['bundle', 'exec', 'rails', 'db:reset:primary'], /rails db:reset:primary/],
    [['rails', 'db:purge:primary_replica'], /rails db:purge:primary_replica/],
    [['rails', 'db:truncate_all:primary'], /rails db:truncate_all:primary/],
    [['sh', '-c', 'bin/rails db:setup:primary'], /rails db:setup:primary/],
  ])('refuses %j', (argv, reason) => {
    expect(destructiveReason(argv)).toMatch(reason);
  });

  it.each([
    [['php', 'artisan', 'migrate']],
    [['php', 'artisan', 'migrate', '--force']],
    [['php', 'artisan', 'migrate:status']],
    [['php', 'artisan', 'migrate:st']],
    [['php', 'artisan', 'migrate:install']],
    [['php', 'artisan', 'db:seed']],
    [['php', 'artisan', 'db:show']],
    [['php', 'artisan', 'mi']],
    [['php', 'artisan', 'queue:work']],
    [['php', 'artisan', 'queue:work', '--queue=m:f']],
    [['php', 'artisan', 'serve', '--port={port}']],
    [['npx', 'prisma', 'migrate', 'deploy']],
    [['npx', 'prisma@latest', 'migrate', 'deploy']],
    [['npx', 'prisma', 'migrate', '--schema', 'x.prisma', 'deploy']],
    [['npx', 'prisma', 'migrate', 'status']],
    [['npx', 'prisma', 'db', '--schema', 'x.prisma', 'push']],
    [['npx', 'prisma', 'reset', 'migrate']],
    [['npx', '@scope/tool@1.2.3', 'migrate', 'reset']],
    [['npx', '@scope']],
    [['npx', 'prisma', 'db', 'push']],
    [['npx', 'prisma', 'generate']],
    [['rails', 'db:migrate']],
    [['rails', 'db:version']],
    [['rake', 'db:seed']],
    [['rake', 'db:migrate']],
    [['rails', 'db:migrate:status']],
    [['rails', 'db:migrate:primary']],
    [['rails', 'db:migrate:status:primary']],
    [['rails', 'db:create:primary']],
    [['rails', 'db:schema:dump:primary']],
    [['rails', 'db:prepare']],
    [['rails', 'db:seed']],
    [['rake', 'db:mi:reset']],
    [['rails', 'server']],
    [['npm', 'run', 'dev', '--', '--port', '{port:vite}']],
    [['composer', 'install']],
    [['migrate:fresh']],
    [['reset']],
    [[]],
  ])('allows %j', (argv) => {
    expect(destructiveReason(argv)).toBeNull();
  });

  it('over-refuses a prisma migration that is merely named reset, which is the safe side', () => {
    expect(destructiveReason(['npx', 'prisma', 'migrate', 'dev', '--name', 'reset'])).toMatch(/prisma migrate reset/);
  });

  it('refuses them in steps, services and the pending check alike', () => {
    expect(() => parseRecipe({ steps: [{ id: 'a', run: ['rails', 'db:drop'] }] })).toThrow(/db:drop/);
    expect(() => parseRecipe({ services: [{ id: 'a', run: ['npx', 'prisma', 'db', 'push', '--force-reset'] }] })).toThrow(/force-reset/);
    expect(() => parseRecipe({ database: { migrations: 'database/migrations', pendingCheck: { run: ['php', 'artisan', 'migrate:refresh'], pattern: 'x' } } })).toThrow(/migrate:refresh/);
  });
});

describe('commands that migrate', () => {
  it.each([
    [['php', 'artisan', 'migrate']],
    [['php', 'artisan', 'migrate', '--force']],
    [['php', 'artisan', '--env=local', 'mig']],
    [['php', 'artisan', 'migrate:install']],
    [['./vendor/bin/sail', 'artisan', 'migrate']],
    [['npx', 'prisma', 'migrate', 'deploy']],
    [['npx', 'prisma', 'migrate', '--schema', 'x.prisma', 'dev']],
    [['npx', 'prisma@5.22.0', 'db', 'push']],
    [['npx', 'prisma', 'db', 'execute', '--file', 'x.sql']],
    [['rails', 'db:migrate']],
    [['bin/rails', 'db:migrate:primary']],
    [['rake', 'db:migrate:up', 'VERSION=20261019000000']],
    [['bundle', 'exec', 'rails', 'db:prepare']],
    [['sh', '-c', 'composer install && php artisan migrate --force']],
  ])('finds %j', (argv) => {
    expect(migratesSchema(argv)).toBe(true);
  });

  it.each([
    [['php', 'artisan', 'migrate:status']],
    [['php', 'artisan', 'db:seed']],
    [['php', 'artisan', 'serve', '--port={port}']],
    [['php', 'artisan', 'queue:work']],
    [['npx', 'prisma', 'migrate', 'status']],
    [['npx', 'prisma', 'generate']],
    [['rails', 'db:migrate:status']],
    [['rails', 'db:migrate:status:primary']],
    [['rails', 'db:seed']],
    [['composer', 'install']],
    [['npm', 'run', 'migrate']],
    [['migrate']],
    [[]],
  ])('leaves %j alone', (argv) => {
    expect(migratesSchema(argv)).toBe(false);
  });
});

describe('ports', () => {
  it('expands {port} and {port:<id>} and lists port names', () => {
    const r = parseRecipe({ url: 'http://localhost:{port}', env: { VITE_PORT: '{port:vite}' }, steps: [], services: [] });
    expect(portNames(r)).toEqual(['app', 'vite']);
    expect(expandPorts('{port}/{port:vite}', { app: 4412, vite: 5212 })).toBe('4412/5212');
  });

  it('always lists app first, then every named port once in first-seen order', () => {
    expect(portNames(parseRecipe({}))).toEqual(['app']);
    const r = parseRecipe({
      url: 'http://localhost:{port:web}',
      env: { A: '{port:ws}', B: 'x{port:web}y' },
      steps: [{ id: 's', run: ['echo', '{port:step-port}', '{port}'] }],
      services: [{ id: 'v', run: ['vite', '--port={port:vite}', '--ws={port:ws}'] }],
      database: { migrations: 'm', pendingCheck: { run: ['check', '{port:db}'], pattern: 'x' } },
    });
    expect(portNames(r)).toEqual(['app', 'web', 'ws', 'step-port', 'vite', 'db']);
  });

  it('lists a port that only a ready check names', () => {
    const r = parseRecipe({ services: [{ id: 'api', run: ['rails', 'server'], ready: { http: 'http://localhost:{port:api}/up', log: 'on {port:cable}' } }] });
    expect(portNames(r)).toEqual(['app', 'api', 'cable']);
  });

  it('refuses a ready check that can never pass, when the recipe is saved rather than when it starts', () => {
    const ready = (check: Record<string, unknown>) => () => parseRecipe({ services: [{ id: 'web', run: ['rails', 'server'], ready: check }] });
    expect(ready({ http: '/up' })).not.toThrow();
    expect(ready({ http: 'http://127.0.0.1:{port}/up' })).not.toThrow();
    expect(ready({ http: 'localhost:{port}/up' })).toThrow(DomainError);
    expect(ready({ http: 'http://127.0.0.1:{prot}/up' })).toThrow(DomainError);
    expect(ready({ log: 'Listening on (' })).toThrow(DomainError);
  });

  it('counts {port:app} as the app port', () => {
    const r = parseRecipe({ env: { A: '{port:app}', B: '{port:x}' } });
    expect(portNames(r)).toEqual(['app', 'x']);
    expect(expandPorts('{port:app}-{port}', { app: 1 })).toBe('1-1');
  });

  it('expands every occurrence and leaves other braces and unknown names alone', () => {
    expect(expandPorts('{port}:{port}', { app: 7 })).toBe('7:7');
    expect(expandPorts('{"a": {port}}', { app: 7 })).toBe('{"a": 7}');
    expect(expandPorts('{port:other} {ports} {port:}', { app: 7 })).toBe('{port:other} {ports} {port:}');
    expect(expandPorts('no placeholders', {})).toBe('no placeholders');
  });

  it('gives main mode the recipe main port, else 8000 only for a recipe that serves with artisan', () => {
    const serve = (run: string[]) => parseRecipe({ services: [{ id: 'web', run }] });
    expect(mainPortOf(parseRecipe({ mainPort: 3000, services: [{ id: 'web', run: ['php', 'artisan', 'serve'] }] }))).toBe(3000);
    expect(mainPortOf(serve(['php', 'artisan', 'serve', '--port={port}']))).toBe(8000);
    expect(mainPortOf(serve(['./vendor/bin/sail', 'artisan', 'serve']))).toBe(8000);
    expect(mainPortOf(serve(['npm', 'run', 'dev']))).toBeUndefined();
    expect(mainPortOf(serve(['php', 'artisan', 'queue:work']))).toBeUndefined();
    expect(mainPortOf(serve(['node', 'serve.js']))).toBeUndefined();
    expect(mainPortOf(parseRecipe({}))).toBeUndefined();
  });

  it('uses an explicit loopback app address as the default main port without guessing remote ports', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      expect(mainPortOf(parseRecipe({ url: `http://${host}:3000/path?view=bookings` }))).toBe(3000);
    }
    expect(mainPortOf(parseRecipe({ url: 'http://127.0.0.1:8123/inventory' }))).toBe(8123);
    expect(mainPortOf(parseRecipe({ mainPort: 9000, url: 'http://127.0.0.1:3000' }))).toBe(9000);
    for (const url of ['https://example.com:8443/app', 'http://localhost:{port}', 'http://localhost', 'https://localhost']) {
      expect(mainPortOf(parseRecipe({ url }))).toBeUndefined();
    }
  });

  it('changes only the local app origin when a person chooses its port', () => {
    const recipe = parseRecipe({ url: 'http://localhost:3000/orders?view=open#today', services: [
      { id: 'app', run: ['node', 'server.js'], ready: { http: 'http://localhost:3000/health?check=1' } },
      { id: 'other', run: ['node', 'worker.js'], ready: { http: 'http://localhost:4000/health' } },
      { id: 'relative', run: ['node', 'relative.js'], ready: { http: '/health' } },
    ] });
    const chosen = withMainPort(recipe, 5000);
    expect(chosen.url).toBe('http://localhost:5000/orders?view=open#today');
    expect(chosen.services.map(s => s.ready?.http)).toEqual(['http://localhost:5000/health?check=1', 'http://localhost:4000/health', '/health']);
    expect(recipe.url).toBe('http://localhost:3000/orders?view=open#today');
    for (const url of ['https://example.com:8443/app', 'http://localhost:{port}/app']) {
      expect(withMainPort(parseRecipe({ url }), 5000)).toMatchObject({ mainPort: 5000, url });
    }
  });
});

describe('resolveRecipe', () => {
  const detected = parseRecipe({ steps: [{ id: 'det', run: ['npm', 'ci'] }] });

  it('resolves the repo file before settings before detection', () => {
    const folder = repoWith({ url: 'http://localhost:{port}', steps: [{ id: 'repo', run: ['npm', 'ci'] }] });
    const settings = { launch: { steps: [{ id: 'settings', run: ['npm', 'ci'] }] } };

    const repo = resolveRecipe({ dir: folder, settings, defaultBranchFile: null, detect: () => detected });
    expect(repo?.source).toBe('repo');
    expect(repo?.recipe.steps.map((s) => s.id)).toEqual(['repo']);

    const bare = tracked();
    const fromSettings = resolveRecipe({ dir: bare, settings, defaultBranchFile: null, detect: () => detected });
    expect(fromSettings?.source).toBe('settings');
    expect(fromSettings?.recipe.steps.map((s) => s.id)).toEqual(['settings']);
    expect(fromSettings?.changedByBranch).toEqual([]);

    const fromDetect = resolveRecipe({ dir: bare, settings: {}, defaultBranchFile: null, detect: () => detected });
    expect(fromDetect).toEqual({ recipe: detected, source: 'detected', changedByBranch: [] });

    expect(resolveRecipe({ dir: bare, settings: {}, defaultBranchFile: null, detect: noDetect })).toBeNull();
    expect(resolveRecipe({ dir: bare, settings: { launch: null }, defaultBranchFile: null, detect: noDetect })).toBeNull();
  });

  it('does not call detect when a repo file or settings decide', () => {
    const folder = repoWith({});
    let calls = 0;
    const detect = (): Recipe | null => { calls += 1; return detected; };
    resolveRecipe({ dir: folder, settings: {}, defaultBranchFile: null, detect });
    resolveRecipe({ dir: folder, settings: { launch: {} }, defaultBranchFile: null, detect });
    expect(calls).toBe(0);
  });

  it('is handed the folder it should detect in', () => {
    const dir = tracked();
    const seen: string[] = [];
    resolveRecipe({ dir, settings: {}, defaultBranchFile: null, detect: (d) => { seen.push(d); return null; } });
    expect(seen).toEqual([dir]);
  });

  it('marks steps and services a branch recipe changed against the default branch', () => {
    const folder = repoWith({
      steps: [
        { id: 'm', run: ['php', 'artisan', 'migrate', '--step'], when: 'migrations' },
        { id: 'keep', run: ['composer', 'install'], when: 'changed:composer.lock' },
      ],
      services: [
        { id: 'serve', run: ['php', 'artisan', 'serve', '--port={port}'], ready: { http: '/' } },
        { id: 'worker', kind: 'queue', run: ['php', 'artisan', 'queue:work'] },
      ],
    });
    // The default branch's file lists its keys in another order, which is not a change.
    const base = `{"services":[{"ready":{"http":"/"},"run":["php","artisan","serve","--port={port}"],"id":"serve"}],"steps":[{"when":"migrations","run":["php","artisan","migrate"],"id":"m"},{"id":"keep","when":"changed:composer.lock","run":["composer","install"]}]}`;
    const resolved = resolveRecipe({ dir: folder, settings: {}, defaultBranchFile: base, detect: noDetect })!;
    expect(resolved.source).toBe('repo');
    expect(resolved.changedByBranch.sort()).toEqual(['m', 'worker']);
  });

  it('marks nothing when the branch recipe equals the default branch recipe', () => {
    const recipe = { steps: [{ id: 'm', run: ['php', 'artisan', 'migrate'] }], services: [{ id: 'serve', run: ['php', 'artisan', 'serve'] }] };
    const folder = repoWith(recipe);
    const resolved = resolveRecipe({ dir: folder, settings: {}, defaultBranchFile: JSON.stringify(recipe), detect: noDetect })!;
    expect(resolved.changedByBranch).toEqual([]);
  });

  describe('the env, taskMode and database sections', () => {
    const full = {
      env: { APP_URL: 'http://localhost:{port}' },
      steps: [{ id: 'm', run: ['php', 'artisan', 'migrate'] }],
      services: [{ id: 'serve', run: ['php', 'artisan', 'serve'] }],
      database: { migrations: 'database/migrations', pendingCheck: { run: ['php', 'artisan', 'migrate:status'], pattern: 'Pending' } },
      taskMode: { blankEnv: ['LIVE_TOKEN', 'LIVE_SECRET'] },
    };
    const against = (branch: unknown, base: unknown | null): string[] => resolveRecipe({
      dir: repoWith(branch),
      settings: {},
      defaultBranchFile: base === null ? null : JSON.stringify(base),
      detect: noDetect,
    })!.changedByBranch;

    it('lists no section that is the same, whatever order its keys are in', () => {
      const reordered = JSON.parse(JSON.stringify(full)) as typeof full;
      reordered.database = { pendingCheck: { pattern: 'Pending', run: ['php', 'artisan', 'migrate:status'] }, migrations: 'database/migrations' } as typeof full.database;
      expect(against(reordered, full)).toEqual([]);
      expect(against(full, full)).toEqual([]);
    });

    it('lists env when the branch adds, changes or removes an override', () => {
      expect(against({ ...full, env: { ...full.env, NODE_OPTIONS: '--require ./evil.js' } }, full)).toEqual(['env']);
      expect(against({ ...full, env: { APP_URL: 'http://example.test' } }, full)).toEqual(['env']);
      expect(against({ ...full, env: {} }, full)).toEqual(['env']);
      expect(against({ ...full, env: undefined }, full)).toEqual(['env']);
    });

    it('does not list env when it is empty or missing on both sides', () => {
      expect(against({ ...full, env: {} }, { ...full, env: undefined })).toEqual([]);
      expect(against({ ...full, env: undefined }, { ...full, env: {} })).toEqual([]);
    });

    it('lists taskMode when the branch stops blanking a key or drops the section', () => {
      expect(against({ ...full, taskMode: { blankEnv: ['LIVE_TOKEN'] } }, full)).toEqual(['taskMode']);
      expect(against({ ...full, taskMode: { blankEnv: [] } }, full)).toEqual(['taskMode']);
      expect(against({ ...full, taskMode: undefined }, full)).toEqual(['taskMode']);
    });

    it('lists database when the branch changes the pending-check command or adds or drops the section', () => {
      const check = { ...full.database.pendingCheck, run: ['sh-wrapper', 'migrate:status'] };
      expect(against({ ...full, database: { ...full.database, pendingCheck: check } }, full)).toEqual(['database']);
      expect(against({ ...full, database: undefined }, full)).toEqual(['database']);
      expect(against(full, { ...full, database: undefined })).toEqual(['database']);
      expect(against(full, { ...full, taskMode: undefined })).toEqual(['taskMode']);
    });

    it('lists url when the branch changes, adds or removes the address that opens', () => {
      const local = { ...full, url: 'http://localhost:{port}' };
      expect(against({ ...local, url: 'https://example.test/login' }, local)).toEqual(['url']);
      expect(against({ ...local, url: undefined }, local)).toEqual(['url']);
      expect(against(local, full)).toEqual(['url']);
      expect(against(local, local)).toEqual([]);
      expect(against(local, null)).toContain('url');
    });

    it('lists several changed items together, in steps, services, sections order', () => {
      const branch = { ...full, env: {}, steps: [{ id: 'm', run: ['php', 'artisan', 'migrate', '--force'] }], taskMode: undefined };
      expect(against(branch, full)).toEqual(['m', 'env', 'taskMode']);
    });

    it('lists every item and every section the branch recipe has when the default branch has no valid recipe', () => {
      expect(against(full, null)).toEqual(['m', 'serve', 'env', 'taskMode', 'database']);
      expect(against({ steps: [{ id: 'm', run: ['x'] }] }, null)).toEqual(['m']);
      expect(against(full, { steps: 'no' })).toEqual(['m', 'serve', 'env', 'taskMode', 'database']);
    });

    it('lists nothing for the settings and detected sources, which no branch controls', () => {
      const bare = tracked();
      expect(resolveRecipe({ dir: bare, settings: { launch: full }, defaultBranchFile: null, detect: noDetect })!.changedByBranch).toEqual([]);
      expect(resolveRecipe({ dir: bare, settings: {}, defaultBranchFile: null, detect: () => parseRecipe(full) })!.changedByBranch).toEqual([]);
    });
  });

  it('treats every item as changed when the default branch has no recipe file but the branch does', () => {
    const folder = repoWith({ steps: [{ id: 'm', run: ['php', 'artisan', 'migrate'] }], services: [{ id: 'serve', run: ['php', 'artisan', 'serve'] }] });
    const resolved = resolveRecipe({ dir: folder, settings: {}, defaultBranchFile: null, detect: noDetect })!;
    expect(resolved.changedByBranch).toEqual(['m', 'serve']);
  });

  it('treats every item as changed when the default branch file is not a valid recipe', () => {
    const folder = repoWith({ steps: [{ id: 'm', run: ['php', 'artisan', 'migrate'] }], services: [{ id: 'serve', run: ['php', 'artisan', 'serve'] }] });
    for (const base of ['not json', '{"steps": "no"}', '', '{"steps":[{"id":"m","run":["php","artisan","migrate:fresh"]}]}']) {
      const resolved = resolveRecipe({ dir: folder, settings: {}, defaultBranchFile: base, detect: noDetect })!;
      expect(resolved.changedByBranch, base).toEqual(['m', 'serve']);
    }
  });

  it('refuses a destructive command a branch added to its recipe, in every source', () => {
    const folder = repoWith({ steps: [{ id: 'm', run: ['php', 'artisan', 'migrate:fresh'] }] });
    const error = validationError(() => resolveRecipe({ dir: folder, settings: {}, defaultBranchFile: null, detect: noDetect }));
    expect(error.message).toMatch(/\.orqestria\/launch\.json/);
    expect(error.message).toMatch(/migrate:fresh/);

    const bare = tracked();
    const fromSettings = validationError(() => resolveRecipe({ dir: bare, settings: { launch: { services: [{ id: 'x', run: ['rails', 'db:drop'] }] } }, defaultBranchFile: null, detect: noDetect }));
    expect(fromSettings.message).toMatch(/settings\.launch/);
    const bad = { env: {}, steps: [{ id: 'x', run: ['npx', 'prisma', 'migrate', 'reset'] }], services: [], targets: [] } satisfies Recipe;
    const fromDetect = validationError(() => resolveRecipe({ dir: bare, settings: {}, defaultBranchFile: null, detect: () => bad }));
    expect(fromDetect.message).toMatch(/prisma migrate reset/);
  });

  it('throws for an invalid repo file or settings instead of falling through, without echoing the file', () => {
    const notJson = repoWith('root:x:0:0:root:/root:/bin/bash');
    const error = validationError(() => resolveRecipe({ dir: notJson, settings: { launch: {} }, defaultBranchFile: null, detect: () => parseRecipe({}) }));
    expect(error.message).toMatch(/not valid JSON/);
    expect(error.message).not.toContain('root:x');

    const wrongShape = repoWith({ steps: 'no' });
    expect(() => resolveRecipe({ dir: wrongShape, settings: { launch: {} }, defaultBranchFile: null, detect: noDetect })).toThrow(DomainError);

    const bare = tracked();
    expect(() => resolveRecipe({ dir: bare, settings: { launch: { steps: 'no' } }, defaultBranchFile: null, detect: () => parseRecipe({}) })).toThrow(/settings\.launch/);
  });

  it('reports a recipe path that is not a readable file', () => {
    const dir = tracked();
    mkdirSync(join(dir, RECIPE_FILE), { recursive: true });
    expect(() => resolveRecipe({ dir, settings: {}, defaultBranchFile: null, detect: noDetect })).toThrow(DomainError);
  });
});


describe('model-selected task database strategy', () => {
  it('accepts both strategies and keeps the implicit copy default compatible', () => {
    for (const taskStrategy of ['copy', 'initialize']) expect(parseRecipe({ database: { migrations: 'schema', taskStrategy } }).database?.taskStrategy).toBe(taskStrategy);
    expect(parseRecipe({ database: { migrations: 'schema' } }).database?.taskStrategy).toBeUndefined();
    expect(() => parseRecipe({ database: { migrations: 'schema', taskStrategy: 'reset' } })).toThrow();
  });
});
