/**
 * Test command detection (testCommand.ts): the command a folder's tests run with when the project
 * sets none, whether it is safe to run, and the project's own command winning over it.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testDatabaseAccess } from '../src/launch/programs.ts';
import { approvedTestDatabase, commandLine, detectTestCommand, keysBesideTestDatabase, withoutTestDatabase, detectTypecheckCommand, destructiveDatabaseCommand, parseCommandLine, resolveTestCommand, selectPreReviewCommands, selectTestCommand, testEnv, withTestDatabase } from '../src/testCommand.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) cleanup(dir);
});

/** A folder with these files (a string is written as it is, anything else as JSON); a path ending in `/` is an empty folder. */
function folder(files: Record<string, unknown>): string {
  const dir = scratchDir();
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    if (path.endsWith('/')) {
      mkdirSync(join(dir, path), { recursive: true });
      continue;
    }
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

const script = (test: string) => ({ 'package.json': { scripts: { test } } });

const PHPUNIT = (env: string) => `<?xml version="1.0" encoding="UTF-8"?>
<phpunit bootstrap="vendor/autoload.php">
    <php>
        <env name="APP_ENV" value="testing"/>
        ${env}
    </php>
</phpunit>
`;
const COMMENTED_SQLITE = '<!-- <env name="DB_CONNECTION" value="sqlite"/> -->\n        <!-- <env name="DB_DATABASE" value=":memory:"/> -->';
const REGISTRATION = `<?php

namespace Tests\\Feature;

use Illuminate\\Foundation\\Testing\\RefreshDatabase;
use Tests\\TestCase;

class RegistrationTest extends TestCase
{
    use RefreshDatabase;
}
`;
const laravel = (phpunit: string, test = REGISTRATION) => ({
  artisan: '#!/usr/bin/env php\n',
  'composer.json': { require: { 'laravel/framework': '^11.9' } },
  'phpunit.xml': phpunit,
  'tests/Feature/RegistrationTest.php': test,
});

describe('detectTestCommand', () => {
  it('runs a package.json test script with the lock file’s package manager', () => {
    expect(detectTestCommand(folder(script('vitest run')))).toEqual({ kind: 'command', argv: ['npm', 'run', 'test'] });
    expect(detectTestCommand(folder({ ...script('vitest run'), 'pnpm-lock.yaml': '' }))).toEqual({ kind: 'command', argv: ['pnpm', 'run', 'test'] });
    expect(detectTestCommand(folder({ ...script('jest'), 'yarn.lock': '' }))).toEqual({ kind: 'command', argv: ['yarn', 'run', 'test'] });
    // `bun test` would run Bun's own runner instead of the script.
    expect(detectTestCommand(folder({ ...script('vitest'), 'bun.lock': '' }))).toEqual({ kind: 'command', argv: ['bun', 'run', 'test'] });
  });

  it('reads npm’s placeholder, an empty script and no package.json as no tests', () => {
    expect(detectTestCommand(folder(script('echo "Error: no test specified" && exit 1')))).toEqual({ kind: 'none' });
    expect(detectTestCommand(folder(script('  ')))).toEqual({ kind: 'none' });
    expect(detectTestCommand(folder({ 'package.json': { scripts: { dev: 'next dev', lint: 'eslint' } } }))).toEqual({ kind: 'none' });
    expect(detectTestCommand(folder({ 'README.md': '# app\n' }))).toEqual({ kind: 'none' });
  });

  it('runs a Laravel suite with artisan, and plain PHPUnit with its binary', () => {
    expect(detectTestCommand(folder(laravel(PHPUNIT(''), '<?php class ExampleTest {}\n')))).toEqual({ kind: 'command', argv: ['php', 'artisan', 'test'] });
    expect(detectTestCommand(folder({ 'phpunit.xml.dist': PHPUNIT(''), 'tests/FooTest.php': '<?php\n' }))).toEqual({ kind: 'command', argv: ['php', 'vendor/bin/phpunit'] });
    expect(detectTestCommand(folder({ 'phpunit.xml': PHPUNIT('') }))).toEqual({ kind: 'none' });
  });

  it('does not run a suite that resets a database without a test database of its own', () => {
    expect(detectTestCommand(folder(laravel(PHPUNIT(COMMENTED_SQLITE))))).toEqual({ kind: 'unsafe', argv: ['php', 'artisan', 'test'], reason: 'resets_database' });
    expect(detectTestCommand(folder(laravel(PHPUNIT(''), REGISTRATION.replace('use RefreshDatabase;', 'use DatabaseMigrations;')))).kind).toBe('unsafe');
  });

  it('runs database-reset tests only against an explicitly in-memory SQLite database', () => {
    expect(detectTestCommand(folder(laravel(PHPUNIT('<env name="DB_CONNECTION" value="sqlite"/>\n        <env name="DB_DATABASE" value=":memory:"/>'))))).toEqual({ kind: 'command', argv: ['php', 'artisan', 'test'] });
    expect(detectTestCommand(folder(laravel(PHPUNIT('<server name="DB_DATABASE" value="app_testing"/>'))))).toMatchObject({ kind: 'unsafe' });
    expect(detectTestCommand(folder(laravel(PHPUNIT('<env name="DB_CONNECTION" value="mysql"/><env name="DB_DATABASE" value=":memory:"/>'))))).toMatchObject({ kind: 'unsafe' });
  });

  it.each([
    '<env name="DB_URL" value="mysql://localhost/app"/>',
    '<server name="DATABASE_URL" value="postgres://localhost/app"/>',
    "<env value='mysql://localhost/app' name='DB_URL' force='true'/>",
  ])('refuses an XML URL override even when the configured database says memory: %s', override => {
    const config = PHPUNIT(`<env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value=":memory:"/>${override}`);
    expect(detectTestCommand(folder(laravel(config)))).toMatchObject({ kind: 'unsafe', reason: 'resets_database' });
  });

  it('does not run a suite too big to read through for database traits', () => {
    const files = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`tests/Unit/T${i}Test.php`, '<?php\n']));
    expect(detectTestCommand(folder({ ...laravel(PHPUNIT(''), '<?php\n'), ...files })).kind).toBe('unsafe');
  });

  it('ignores a database trait that is only in a comment', () => {
    const commented = '<?php\n// use RefreshDatabase;\n/*\n use DatabaseMigrations;\n*/\nclass ExampleTest {}\n';
    expect(detectTestCommand(folder(laravel(PHPUNIT(COMMENTED_SQLITE), commented)))).toEqual({ kind: 'command', argv: ['php', 'artisan', 'test'] });
  });

  it('prefers the Node script when a folder has both', () => {
    expect(detectTestCommand(folder({ ...laravel(PHPUNIT(COMMENTED_SQLITE)), ...script('vitest run') }))).toEqual({ kind: 'command', argv: ['npm', 'run', 'test'] });
  });
});

describe('resolveTestCommand', () => {
  it('does not let an explicitly configured PHP test command bypass database safety', () => {
    const dir = folder(laravel(PHPUNIT('<env name="DB_DATABASE" value="app_testing"/>')));
    expect(resolveTestCommand({ testCommand: ['php', 'artisan', 'test', '--filter=Registration'] }, dir)).toMatchObject({ kind: 'unsafe', source: 'setting' });
  });

  it.each([
    ['php', 'artisan', 'test', '--configuration', 'phpunit.scoped.xml'],
    ['php', 'vendor/bin/phpunit', '-c', 'phpunit.scoped.xml', 'tests/Unit'],
    ['vendor/bin/pest', '--configuration=phpunit.scoped.xml', '--filter=Security'],
  ])('validates the configuration selected by a scoped command: %j', (...argv) => {
    const memory = PHPUNIT('<env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value=":memory:"/>');
    const dir = folder({ ...laravel(PHPUNIT('')), 'phpunit.scoped.xml': memory });
    expect(selectTestCommand({ testCommandAffected: argv }, dir).resolution.kind).toBe('command');
    expect(resolveTestCommand({}, dir).kind).toBe('unsafe');
    writeFileSync(join(dir, 'phpunit.xml'), memory);
    writeFileSync(join(dir, 'phpunit.scoped.xml'), PHPUNIT(''));
    expect(resolveTestCommand({ testCommand: argv }, dir).kind).toBe('unsafe');
  });

  it('does not borrow the default memory configuration when the selected configuration is absent or disabled', () => {
    const memory = PHPUNIT('<env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value=":memory:"/>');
    const dir = folder(laravel(memory));
    for (const args of [['-c', 'missing.xml'], ['--no-configuration']]) {
      expect(resolveTestCommand({ testCommand: ['vendor/bin/phpunit', ...args] }, dir).kind).toBe('unsafe');
    }
  });

  it('validates each PHP invocation in a package script separately', () => {
    const memory = PHPUNIT('<env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value=":memory:"/>');
    const dir = folder({ ...laravel(PHPUNIT('')), 'phpunit.scoped.xml': memory,
      ...script('php artisan test -c phpunit.scoped.xml && php artisan test') });
    expect(resolveTestCommand({}, dir).kind).toBe('unsafe');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'php artisan test -c phpunit.scoped.xml' } }));
    expect(resolveTestCommand({}, dir).kind).toBe('command');
    expect(testEnv(dir, ['npm', 'run', 'test'])).toMatchObject({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:', DB_URL: '', DATABASE_URL: '' });
  });

  it('validates configuration overrides forwarded through a package script', () => {
    const memory = PHPUNIT('<env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value=":memory:"/>');
    const dir = folder({ ...laravel(memory), 'phpunit.external.xml': PHPUNIT(''), ...script('php artisan test') });
    expect(resolveTestCommand({ testCommand: ['npm', 'run', 'test', '--', '-c', 'phpunit.external.xml'] }, dir).kind).toBe('unsafe');
    writeFileSync(join(dir, 'phpunit.xml'), PHPUNIT(''));
    writeFileSync(join(dir, 'phpunit.external.xml'), memory);
    expect(resolveTestCommand({ testCommand: ['npm', 'run', 'test', '--', '-c', 'phpunit.external.xml'] }, dir).kind).toBe('command');
  });

  it('checks selected npm scripts, lifecycle hooks and referenced scripts for known destructive database commands', () => {
    for (const scripts of [
      { test: 'php artisan migrate:fresh && vitest run' },
      { test: 'vitest run', pretest: 'prisma migrate reset --force' },
      { test: 'vitest run', posttest: 'mysql -e "DROP DATABASE app_testing"' },
      { test: 'npm run reset && vitest run', reset: 'php artisan db:wipe' },
    ]) {
      const dir = folder({ 'package.json': { scripts } });
      expect(resolveTestCommand({}, dir)).toMatchObject({ kind: 'unsafe', reason: 'resets_database' });
    }
    const dir = folder({ ...laravel(PHPUNIT('')), 'package.json': { scripts: { test: 'php artisan test' } } });
    expect(resolveTestCommand({}, dir)).toMatchObject({ kind: 'unsafe' });
  });

  it.each([
    'npm --silent run reset', 'npm -s run reset', 'npm --quiet run-script reset',
    'npm run --silent reset', 'npm --silent --if-present run reset',
    'pnpm --silent run reset', 'pnpm run --silent reset', 'pnpm --silent reset',
    'yarn --silent run reset', 'yarn run --silent reset',
    'bun --silent run reset', 'bun run --silent reset',
    'sh -c "npm run reset"', 'sh -c "npm --silent run reset"',
  ])('checks the script behind package-manager flags: %s', (command) => {
    const dir = folder({ 'package.json': { scripts: { test: command, reset: 'php artisan db:wipe' } } });
    expect(resolveTestCommand({}, dir)).toMatchObject({ kind: 'unsafe', reason: 'resets_database' });
  });

  it.each([
    'npm --silent run check', 'npm -s run check', 'npm run --quiet check',
    'pnpm --silent run check', 'yarn --silent run check', 'bun run --silent check',
    'npm --prefix reset run check', 'npm run --prefix reset check',
    'npm --silent --prefix reset run check', 'pnpm --filter reset run check',
    'bun --cwd reset run check', 'npm --unknown reset',
    'npm run check -- --silent reset', 'npm --silent run check && npm --silent run verify',
  ])('keeps harmless scripts and option operands out of the destructive script check: %s', (command) => {
    const dir = folder({ 'package.json': { scripts: {
      test: command, check: 'vitest run', verify: 'tsc --noEmit', reset: 'php artisan db:wipe', run: 'php artisan db:wipe',
    } } });
    expect(resolveTestCommand({}, dir)).toMatchObject({ kind: 'command' });
  });

  it.each(['precheck', 'postcheck'])('checks %s for a directly configured flagged script', (lifecycle) => {
    const dir = folder({ 'package.json': { scripts: { check: 'vitest run', [lifecycle]: 'php artisan db:wipe' } } });
    expect(resolveTestCommand({ testCommand: ['npm', '--silent', 'run', 'check'] }, dir)).toMatchObject({ kind: 'unsafe' });
  });

  it.each(['npm run :reset', 'npm --silent run :reset'])('still checks script names beginning with a colon: %s', (command) => {
    const dir = folder({ 'package.json': { scripts: { test: command, ':reset': 'php artisan db:wipe' } } });
    expect(resolveTestCommand({}, dir)).toMatchObject({ kind: 'unsafe' });
  });

  it('bounds flagged script cycles and still inspects the remaining script references', () => {
    const dir = folder({ 'package.json': { scripts: { test: 'npm --silent run loop', loop: 'npm -s run test' } } });
    expect(resolveTestCommand({}, dir)).toMatchObject({ kind: 'command' });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: {
      test: 'npm --silent run loop', loop: 'npm -s run test && npm run --silent reset', reset: 'php artisan db:wipe',
    } }));
    expect(resolveTestCommand({}, dir)).toMatchObject({ kind: 'unsafe' });
  });

  it('takes the project’s own command over the folder', () => {
    const dir = folder(script('vitest run'));
    expect(resolveTestCommand({ testCommand: ['make', 'check'] }, dir)).toEqual({ kind: 'command', argv: ['make', 'check'], source: 'setting' });
  });

  it('runs nothing when the project switched its tests off', () => {
    expect(resolveTestCommand({ testCommand: false }, folder(script('vitest run')))).toEqual({ kind: 'off', source: 'setting' });
  });

  it('detects when the setting is missing or not a command', () => {
    const dir = folder(script('vitest run'));
    expect(resolveTestCommand({}, dir)).toEqual({ kind: 'command', argv: ['npm', 'run', 'test'], source: 'detected' });
    expect(resolveTestCommand({ testCommand: [] }, dir)).toMatchObject({ source: 'detected' });
    expect(resolveTestCommand({ testCommand: [''] }, dir)).toMatchObject({ source: 'detected' });
    expect(resolveTestCommand({}, folder({}))).toEqual({ kind: 'none', source: 'detected' });
  });
});

describe('selectTestCommand', () => {
  it('prefers the configured affected command and retains an explicit all-tests request', () => {
    const dir = folder(script('vitest run'));
    const settings = { testCommand: ['npm', 'test'], testCommandAffected: ['npm', 'run', 'test:changed'] };
    expect(selectTestCommand(settings, dir)).toMatchObject({ resolution: { kind: 'command', argv: settings.testCommandAffected }, scope: 'affected', fallback: false });
    expect(selectTestCommand(settings, dir, 'all')).toMatchObject({ resolution: { kind: 'command', argv: settings.testCommand }, scope: 'all', fallback: false });
    expect(selectTestCommand({}, dir)).toMatchObject({ resolution: { kind: 'command', argv: ['npm', 'run', 'test'] }, scope: 'all', fallback: true });
  });

  it('preserves explicit disabled tests and never bypasses the affected command safety check', () => {
    const dir = folder({ ...laravel(PHPUNIT('')), 'package.json': { scripts: { test: 'vitest run', 'test:affected': 'php artisan test' } } });
    expect(selectTestCommand({ testCommand: false, testCommandAffected: ['npm', 'test'] }, dir).resolution.kind).toBe('off');
    expect(selectTestCommand({ testCommandAffected: ['npm', 'run', 'test:affected'] }, dir).resolution.kind).toBe('unsafe');
    expect(selectTestCommand({}, dir).resolution.kind).toBe('command');
  });
});

describe('detectTypecheckCommand and selectPreReviewCommands', () => {
  it('detects a standalone package.json typecheck script when test does not already run it', () => {
    const dir = folder({ 'package.json': { scripts: { typecheck: 'tsc -b --pretty false', test: 'vitest run' } }, 'pnpm-lock.yaml': '' });
    expect(detectTypecheckCommand(dir)).toEqual({ kind: 'command', argv: ['pnpm', 'run', 'typecheck'] });
    expect(selectPreReviewCommands({}, dir)).toMatchObject({
      typecheck: { kind: 'command', argv: ['pnpm', 'run', 'typecheck'] },
      test: { resolution: { kind: 'command', argv: ['pnpm', 'run', 'test'] } },
    });
  });

  it('skips redundant typecheck when test script already runs tsc or typecheck, or when tests are switched off', () => {
    const combined = folder({ 'package.json': { scripts: { typecheck: 'tsc --noEmit', test: 'npm run typecheck && vitest run' } } });
    expect(detectTypecheckCommand(combined)).toEqual({ kind: 'none' });
    expect(selectPreReviewCommands({}, combined).typecheck).toBeNull();
    const standalone = folder({ 'package.json': { scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' } } });
    expect(selectPreReviewCommands({ testCommand: false }, standalone).typecheck).toBeNull();
  });

  it('applies the destructive database safety check to typecheck scripts and lifecycle hooks', () => {
    const unsafeDir = folder({ 'package.json': { scripts: { typecheck: 'tsc --noEmit', pretypecheck: 'prisma migrate reset --force' } } });
    expect(detectTypecheckCommand(unsafeDir)).toEqual({ kind: 'unsafe', argv: ['npm', 'run', 'typecheck'], reason: 'resets_database' });
  });
});

describe('destructiveDatabaseCommand', () => {
  it.each([
    'php artisan migrate:fresh --seed', 'php artisan migrate:refresh', 'php artisan migrate:reset',
    'php artisan db:wipe', 'npx prisma migrate reset --force', 'dropdb app_testing',
    'mysql -e "DROP DATABASE live"', 'psql -c "DROP SCHEMA public CASCADE"',
    'psql -c "TRUNCATE TABLE users"', 'php bin/console doctrine:database:drop --force',
    'php artisan mi:fr', 'php artisan migrate:rollback', 'bundle exec rails db:reset',
    'npx prisma migrate --schema schema.prisma reset', 'npx prisma db push --force-reset',
  ])('recognizes the known destructive command %s', (command) => {
    expect(destructiveDatabaseCommand(command)).toBe(true);
  });

  it('allows non-destructive checks and forward migrations', () => {
    expect(destructiveDatabaseCommand(['php', 'artisan', 'migrate', '--force'])).toBe(false);
    expect(destructiveDatabaseCommand('npm run test:affected')).toBe(false);
  });
});

describe('testEnv', () => {
  it('clears inherited URL overrides for a proven memory-only suite, including when a .env exists', () => {
    vi.stubEnv('DB_URL', 'mysql://localhost/inherited');
    vi.stubEnv('DATABASE_URL', 'postgres://localhost/inherited');
    const config = PHPUNIT('<env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value=":memory:"/>');
    const dir = folder({ ...laravel(config), '.env': 'DB_URL=mysql://localhost/file\n' });
    expect(testEnv(dir)).toMatchObject({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:', DB_URL: '', DATABASE_URL: '' });
    expect(process.env.DB_URL).toBe('mysql://localhost/inherited');
    expect(process.env.DATABASE_URL).toBe('postgres://localhost/inherited');
  });

  it('uses the executed command configuration when protecting the database environment', () => {
    vi.stubEnv('DB_CONNECTION', 'mysql');
    vi.stubEnv('DB_DATABASE', 'inherited');
    const memory = PHPUNIT('<env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value=":memory:"/>');
    const dir = folder({ ...laravel(PHPUNIT('')), 'phpunit.scoped.xml': memory });
    expect(testEnv(dir, ['php', 'artisan', 'test', '-c', 'phpunit.scoped.xml'])).toMatchObject({ DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:' });
    writeFileSync(join(dir, 'phpunit.xml'), memory);
    expect(testEnv(dir, ['php', 'artisan', 'test', '-c', 'missing.xml'])).toMatchObject({ DB_CONNECTION: 'mysql', DB_DATABASE: 'inherited' });
  });

  it('gives a Laravel worktree without a .env a throwaway APP_KEY', () => {
    expect(testEnv(folder({ artisan: '' })).APP_KEY).toMatch(/^base64:[A-Za-z0-9+/]{43}=$/);
    expect(testEnv(folder({ artisan: '', '.env': 'APP_KEY=base64:real\n' })).APP_KEY).toBe(process.env.APP_KEY);
    expect(testEnv(folder({ 'package.json': {} })).APP_KEY).toBe(process.env.APP_KEY);
  });
});

describe('commandLine and parseCommandLine', () => {
  it('shows an argv as one line and reads a typed one back', () => {
    expect(commandLine(['npm', 'run', 'test'])).toBe('npm run test');
    expect(commandLine(['a b', 'c'])).toBe('"a b" c');
    expect(parseCommandLine('  npm   test ')).toEqual(['npm', 'test']);
    expect(parseCommandLine('   ')).toBeNull();
    // What one shows, the other reads back, so saving the settings never changes a command.
    const own = ['sh', '-c', 'npm test && npm run lint'];
    expect(parseCommandLine(commandLine(own))).toEqual(own);
    expect(parseCommandLine('sh -c "npm test" --')).toEqual(['sh', '-c', 'npm test', '--']);
  });
});

describe('a database a person approved for the tests', () => {
  const PGSQL = PHPUNIT('<env name="DB_CONNECTION" value="pgsql"/><env name="DB_DATABASE" value="shop_test"/><env name="DB_URL" value=""/>');
  const approval = { testDatabase: { connection: 'pgsql', database: 'shop_test', approvedAt: '2026-11-19T00:00:00.000Z', approvedBy: 'person' } };

  it('names the one database a resetting suite selects, so a person can approve exactly that', () => {
    expect(detectTestCommand(folder(laravel(PGSQL)))).toEqual({
      kind: 'unsafe', argv: ['php', 'artisan', 'test'], reason: 'resets_database', database: { connection: 'pgsql', database: 'shop_test' },
    });
    // Another field: a plain PHPUnit library on MySQL, and a SQLite file.
    const library = { 'phpunit.xml': PHPUNIT('<server name="DB_CONNECTION" value="mysql"/><server name="DB_DATABASE" value="ledger_ci"/>'), 'tests/LedgerTest.php': REGISTRATION.replace('RefreshDatabase;\n}', 'DatabaseMigrations;\n}') };
    expect(detectTestCommand(folder(library))).toMatchObject({ kind: 'unsafe', argv: ['php', 'vendor/bin/phpunit'], database: { connection: 'mysql', database: 'ledger_ci' } });
    expect(detectTestCommand(folder(laravel(PHPUNIT('<env name="DB_CONNECTION" value="sqlite"/><env name="DB_DATABASE" value="database/testing.sqlite"/>'))))).toMatchObject({
      kind: 'unsafe', database: { connection: 'sqlite', database: 'database/testing.sqlite' },
    });
  });

  it('names nothing when the target is not one explicit database', () => {
    const unnamed = (env: string, extra: Record<string, unknown> = {}) => detectTestCommand(folder({ ...laravel(PHPUNIT(env)), ...extra }));
    expect(unnamed(COMMENTED_SQLITE)).toEqual({ kind: 'unsafe', argv: ['php', 'artisan', 'test'], reason: 'resets_database' });
    expect(unnamed('<env name="DB_DATABASE" value="shop_test"/>')).not.toHaveProperty('database');
    expect(unnamed('<env name="DB_CONNECTION" value="pgsql"/><env name="DB_DATABASE" value="shop_test"/><env name="DB_URL" value="pgsql://db.example/shop"/>')).not.toHaveProperty('database');
    expect(unnamed('<env name="DB_CONNECTION" value="pgsql"/><env name="DB_DATABASE" value="shop_test"/><env name="DB_DATABASE" value="shop"/>')).not.toHaveProperty('database');
    // A cached configuration makes Laravel ignore the environment the run pins.
    expect(detectTestCommand(folder({ ...laravel(PGSQL), 'bootstrap/cache/config.php': '<?php return [];' }))).not.toHaveProperty('database');
  });

  it('runs the suite on the approved database, and only on that one', () => {
    const dir = folder(laravel(PGSQL));
    expect(approvedTestDatabase(approval)).toEqual({ connection: 'pgsql', database: 'shop_test' });
    expect(resolveTestCommand(approval, dir)).toEqual({ kind: 'command', argv: ['php', 'artisan', 'test'], database: { connection: 'pgsql', database: 'shop_test' }, source: 'detected' });
    expect(selectTestCommand(approval, dir).resolution).toMatchObject({ kind: 'command', database: { connection: 'pgsql', database: 'shop_test' } });
    // Another name, another kind of connection or a malformed approval approves nothing.
    expect(resolveTestCommand({ testDatabase: { connection: 'pgsql', database: 'shop' } }, dir).kind).toBe('unsafe');
    expect(resolveTestCommand({ testDatabase: { connection: 'mysql', database: 'shop_test' } }, dir).kind).toBe('unsafe');
    expect(resolveTestCommand({ testDatabase: 'shop_test' }, dir).kind).toBe('unsafe');
    expect(approvedTestDatabase({ testDatabase: { connection: 'pgsql' } })).toBeNull();
    // Without an approval nothing changed.
    expect(resolveTestCommand({}, dir).kind).toBe('unsafe');
  });

  it('never approves a destructive command, another configuration or a cached configuration', () => {
    const fresh = folder({ ...laravel(PGSQL), 'package.json': { scripts: { test: 'php artisan migrate:fresh && php artisan test' } } });
    expect(resolveTestCommand(approval, fresh)).toEqual({ kind: 'unsafe', argv: ['npm', 'run', 'test'], reason: 'resets_database', source: 'detected' });
    const other = folder({ ...laravel(PGSQL), 'phpunit.live.xml': PHPUNIT('<env name="DB_CONNECTION" value="pgsql"/><env name="DB_DATABASE" value="shop"/>') });
    expect(resolveTestCommand({ ...approval, testCommand: ['php', 'artisan', 'test', '-c', 'phpunit.live.xml'] }, other)).toMatchObject({ kind: 'unsafe', database: { connection: 'pgsql', database: 'shop' } });
    expect(resolveTestCommand(approval, folder({ ...laravel(PGSQL), 'bootstrap/cache/config.php': '<?php return [];' })).kind).toBe('unsafe');
    // A project command that runs the suite through a package script is approved the same way.
    const scripted = folder({ ...laravel(PGSQL), 'package.json': { scripts: { test: 'php artisan test' } } });
    expect(resolveTestCommand(approval, scripted)).toMatchObject({ kind: 'command', argv: ['npm', 'run', 'test'], database: { connection: 'pgsql', database: 'shop_test' } });
  });

  it('gives the run exactly the approved database, on this machine only', () => {
    const target = { connection: 'pgsql', database: 'shop_test' };
    // The server is the one the application's own settings name: its port and login, never its database.
    const own = { connection: 'pgsql' as const, database: 'shop', host: 'localhost', port: '5433', username: 'shop', password: 'secret' };
    expect(testDatabaseAccess(target, own)).toEqual({
      applicationEnv: { DB_CONNECTION: 'pgsql', DB_DATABASE: 'shop_test', DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_USERNAME: 'shop', DB_PASSWORD: 'secret' },
      allowedLoopbackPorts: [5433],
    });
    // No settings of its own, or another kind of database there: the usual local port, no login.
    expect(testDatabaseAccess(target, null)).toEqual({ applicationEnv: { DB_CONNECTION: 'pgsql', DB_DATABASE: 'shop_test', DB_HOST: '127.0.0.1', DB_PORT: '5432' }, allowedLoopbackPorts: [5432] });
    expect(testDatabaseAccess({ connection: 'mariadb', database: 'ledger_ci' }, own)).toEqual({ applicationEnv: { DB_CONNECTION: 'mariadb', DB_DATABASE: 'ledger_ci', DB_HOST: '127.0.0.1', DB_PORT: '3306' }, allowedLoopbackPorts: [3306] });
    // A file in the folder the tests run in needs nothing opened.
    expect(testDatabaseAccess({ connection: 'sqlite', database: 'database/testing.sqlite' }, own)).toEqual({ applicationEnv: { DB_CONNECTION: 'sqlite', DB_DATABASE: 'database/testing.sqlite' }, allowedLoopbackPorts: [] });
    // A server elsewhere, a port that cannot be opened or a connection of the project's own: no access.
    expect(testDatabaseAccess(target, { ...own, host: 'db.internal' })).toBeNull();
    expect(testDatabaseAccess(target, { ...own, port: '80' })).toBeNull();
    expect(testDatabaseAccess({ connection: 'tenant', database: 'shop_test' }, own)).toBeNull();
  });

  it('names only a connection the run can be given, and keeps database keys out of the run', () => {
    expect(detectTestCommand(folder(laravel(PHPUNIT('<env name="DB_CONNECTION" value="tenant"/><env name="DB_DATABASE" value="shop_test"/>'))))).not.toHaveProperty('database');
    expect(keysBesideTestDatabase({ DB_URL: 'pgsql://db/shop', DATABASE_URL: 'x', DB_HOST: 'db', STRIPE_KEY: 'sk', MAIL_HOST: 'm' })).toEqual({ STRIPE_KEY: 'sk', MAIL_HOST: 'm' });
    // A run that cannot be given its approved database is not run, and there is nothing left to approve.
    const selected = selectTestCommand(approval, folder(laravel(PGSQL)));
    expect(withoutTestDatabase(selected).resolution).toEqual({ kind: 'unsafe', argv: ['php', 'artisan', 'test'], reason: 'resets_database', source: 'detected' });
    const plain = selectTestCommand({}, folder(script('vitest run')));
    expect(withoutTestDatabase(plain)).toBe(plain);
  });

  it('lets one run at a time use the same database', async () => {
    const order: string[] = [];
    const target = { connection: 'pgsql', database: 'shop_test' };
    let release!: () => void;
    const first = withTestDatabase(target, async () => { order.push('first in'); await new Promise<void>((resolve) => { release = resolve; }); order.push('first out'); return 1; });
    const second = withTestDatabase(target, async () => { order.push('second in'); return 2; });
    const elsewhere = withTestDatabase({ connection: 'pgsql', database: 'other_test' }, async () => { order.push('elsewhere'); return 3; });
    expect(await elsewhere).toBe(3);
    expect(order).toEqual(['first in', 'elsewhere']);
    release();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(order).toEqual(['first in', 'elsewhere', 'first out', 'second in']);
    // A run that throws does not hold the database for ever.
    await expect(withTestDatabase(target, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await withTestDatabase(target, async () => 4)).toBe(4);
    // No database: nothing to wait for.
    expect(await withTestDatabase(undefined, async () => 5)).toBe(5);
  });
});
