import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { groupAlive } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { LoginSessions, type LoginSession } from '../../src/publish/login.ts';
import { PublishTools } from '../../src/publish/tools.ts';
import { cleanup, scratchDir } from '../helpers.ts';
import { FAKE_CLI, FakeCliKit, type FakeResponse, type FakeRule, fixture, liveFakeLogins, until } from './fakeCli.ts';

const LINK = 'https://vercel.com/oauth/device?user_code=XXXX-XXXX';

let dir: string;
let kit: FakeCliKit;
/** Every LoginSessions a test opened: all are closed after it, and no sign-in of theirs is left running (Ruling 117). */
const opened: LoginSessions[] = [];

const VERSION_OK: FakeRule = { argv: ['--version'], stdout: fixture('version-ok.stdout.txt') };
const SIGNED_OUT: FakeRule = { argv: ['whoami'], stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 };
/** The recorded output of a login that waits for the person: link, code, spinner; the CLI keeps running. */
const LOGIN_WAITING: FakeRule = { argv: ['login'], stderr: fixture('login-device-flow-pending.stderr.txt'), hang: true };
/** A login that shows `code` and waits, as the device flow prints it. */
const pendingCode = (code: string): FakeResponse => ({ stderrText: `Vercel CLI 65.0.0\n\n  Visit https://vercel.com/oauth/device?user_code=${code}\n\nWaiting for authentication...\n`, hang: true });

beforeEach(() => {
  dir = scratchDir();
  kit = new FakeCliKit(dir);
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((sessions) => sessions.close()));
  expect(liveFakeLogins([dir])).toEqual([]);
  cleanup(dir);
});

function open(options: Partial<ConstructorParameters<typeof LoginSessions>[0]> = {}, toolsOptions: Partial<ConstructorParameters<typeof PublishTools>[0]> = {}): LoginSessions {
  const tools = new PublishTools({ toolsDir: join(dir, 'tools'), cliDir: join(dir, 'cli'), binaries: { vercel: FAKE_CLI }, env: kit.env(), ...toolsOptions });
  const sessions = new LoginSessions({ tools, pollMs: 40, exitGraceMs: 100, whoamiRetryMs: 20, ...options });
  opened.push(sessions);
  return sessions;
}

const current = (login: LoginSessions, id: string): LoginSession => login.get(id)!;
const stateIs = (login: LoginSessions, id: string, state: LoginSession['state']) => () => current(login, id).state === state;

describe('LoginSessions', () => {
  it('a login session shows the link and code from the CLI output', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open();
    const started = login.start('vercel');
    expect(started).toMatchObject({ tool: 'vercel', state: 'starting', link: null, code: null, account: null, error: null });

    await until(stateIs(login, started.id, 'waiting'), 'the link');
    const waiting = current(login, started.id);
    expect(waiting).toMatchObject({ state: 'waiting', link: LINK, code: 'XXXX-XXXX', account: null, error: null });
    expect(Date.parse(waiting.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('runs the login the way the CLI needs it: private folder, no OS browser, no telemetry, no agent mode', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open({}, { env: kit.env({ CLAUDECODE: '1', AI_AGENT: 'x' }) });
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'waiting'), 'the link');

    const [call] = kit.callsOf('login');
    expect(call!.argv).toEqual(['login', '--non-interactive', '-Q', join(dir, 'cli', 'vercel')]);
    expect(call!.env).toMatchObject({ CI: '1', VERCEL_TELEMETRY_DISABLED: '1', CLAUDECODE: null, AI_AGENT: null });
  });

  it('takes the link only from the Visit line of the device flow, never a docs link or another host', async () => {
    const output = [
      'Vercel CLI 65.0.0',
      'Telemetry is on. Learn more: https://vercel.com/docs/cli/about-telemetry',
      '  Visit https://vercel.com/docs/cli/login',
      '  Visit https://vercel.com.evil.example/oauth/device?user_code=AAAA-BBBB',
      '  Visit https://evil.example/oauth/device?user_code=CCCC-DDDD',
      '  Visit https://vercel.com/oauth/device?user_code=abcd-1234',
      '>',
      '  Visit https://vercel.com/oauth/device?user_code=ABCD-1234',
      '',
      'Waiting for authentication...',
      '',
    ].join('\n');
    kit.setRules([VERSION_OK, { argv: ['login'], stderrText: output, hang: true }, SIGNED_OUT]);
    const login = open();
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'waiting'), 'the link');
    expect(current(login, id)).toMatchObject({ link: 'https://vercel.com/oauth/device?user_code=ABCD-1234', code: 'ABCD-1234' });
  });

  it('does not read the link from stdout', async () => {
    kit.setRules([VERSION_OK, { argv: ['login'], stdoutText: `  Visit ${LINK}\n`, stderrText: 'Vercel CLI 65.0.0\n', hang: true }, SIGNED_OUT]);
    const login = open({ expiresAfterMs: 600 });
    const { id } = login.start('vercel');
    await until(() => current(login, id).state === 'expired', 'the session to expire');
    expect(current(login, id).link).toBeNull();
  });

  it('the session is done only after whoami succeeds', async () => {
    kit.setRules([
      VERSION_OK,
      LOGIN_WAITING,
      {
        argv: ['whoami'],
        // The check before the login, a poll that finds nobody yet, then the poll after the approval.
        responses: [{ stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 }, { stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 }, { stdout: fixture('whoami-json-ok.stdout.txt') }],
      },
    ]);
    const login = open();
    const { id } = login.start('vercel');
    const seen: LoginSession['state'][] = [];
    await until(() => {
      const state = current(login, id).state;
      if (seen.at(-1) !== state) seen.push(state);
      return state === 'done';
    }, 'the session to be done');

    expect(seen).toEqual(['starting', 'waiting', 'done']);
    const done = current(login, id);
    expect(done.account).toEqual({ id: 'team_exampleExampleExample00', name: 'example-team' });
    expect(done.error).toBeNull();
    expect(done.link).toBe(LINK);
    // A poll's "signed out" did not end the session: it asked again after the link.
    expect(kit.callsOf('whoami').length).toBeGreaterThanOrEqual(3);
    expect(kit.callsOf('whoami')[0]!.argv).toEqual(['whoami', '--json', '--non-interactive', '-Q', join(dir, 'cli', 'vercel')]);

    // The CLI that was still running is stopped once the sign-in is proven.
    const pid = kit.callsOf('login')[0]!.pid;
    await until(() => !groupAlive(pid), 'the login CLI to be stopped');
  });

  it('a login CLI that exits 0 is not enough: it is done only when whoami agrees', async () => {
    const approved: FakeRule = { argv: ['login'], stderr: fixture('login-device-flow-approved.stderr.txt'), exitCode: 0 };
    // Signed out after a "successful" exit: not done.
    kit.setRules([VERSION_OK, approved, SIGNED_OUT]);
    const first = open({ pollMs: 60_000 });
    const a = first.start('vercel');
    await until(stateIs(first, a.id, 'failed'), 'the session to fail');
    expect(current(first, a.id)).toMatchObject({ account: null, error: { reason: 'not_signed_in' } });
    await first.close();

    // Signed in, and the poll has not run yet: the check after the exit finds it.
    kit.setRules([
      VERSION_OK,
      approved,
      // Signed out before the login; signed in when the CLI has exited.
      { argv: ['whoami'], responses: [{ stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 }, { stdout: fixture('whoami-json-ok.stdout.txt') }] },
    ]);
    const second = open({ pollMs: 60_000 });
    const b = second.start('vercel');
    await until(stateIs(second, b.id, 'done'), 'the session to be done');
    expect(current(second, b.id).account).toMatchObject({ name: 'example-team' });
  });

  it('the session expires after its limit', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open({ expiresAfterMs: 1500 });
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'waiting'), 'the link');
    const pid = kit.callsOf('login')[0]!.pid;
    expect(groupAlive(pid)).toBe(true);

    await until(stateIs(login, id, 'expired'), 'the session to expire');
    expect(current(login, id)).toMatchObject({ state: 'expired', link: LINK, account: null });
    await until(() => !groupAlive(pid), 'the login CLI to be stopped');
  });

  it('an unapproved code that ends in a silent exit 1 is expired, not failed', async () => {
    kit.setRules([VERSION_OK, { argv: ['login'], stderr: fixture('login-device-flow-expired.stderr.txt'), exitCode: 1 }, SIGNED_OUT]);
    const login = open({ pollMs: 60_000 });
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'expired'), 'the session to expire');
    expect(current(login, id)).toMatchObject({ state: 'expired', link: LINK, error: null });
  });

  it('a CLI that fails before it shows a link is failed, with the reason in plain terms', async () => {
    kit.setRules([
      VERSION_OK,
      { argv: ['login'], stderrText: 'Vercel CLI 65.0.0\nError: getaddrinfo ENOTFOUND vercel.com\n', exitCode: 1 },
      SIGNED_OUT,
    ]);
    const login = open();
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'failed'), 'the session to fail');
    const failed = current(login, id);
    expect(failed.link).toBeNull();
    expect(failed.error?.reason).toBe('network');
    expect(failed.error?.logTail).toContain('ENOTFOUND');

    kit.setRules([VERSION_OK, { argv: ['login'], stderrText: 'Error: something odd\n', exitCode: 2 }, SIGNED_OUT]);
    const other = open();
    const second = other.start('vercel');
    await until(stateIs(other, second.id, 'failed'), 'the session to fail');
    expect(current(other, second.id).error).toMatchObject({ reason: 'unknown', logTail: expect.stringContaining('something odd') });
  });

  it('fails as tool_missing when the CLI is not installed', async () => {
    const login = open({}, { binaries: { vercel: join(dir, 'no-such-vercel') } });
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'failed'), 'the session to fail');
    expect(current(login, id).error).toMatchObject({ reason: 'tool_missing' });
  });

  it('keeps one sign-in per tool at a time, and starts a new one after the old one has ended', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open({ expiresAfterMs: 1500 });
    const first = login.start('vercel');
    const again = login.start('vercel');
    expect(again.id).toBe(first.id);
    await until(stateIs(login, first.id, 'waiting'), 'the link');
    expect(login.start('vercel').id).toBe(first.id);
    expect(kit.callsOf('login')).toHaveLength(1);

    await until(stateIs(login, first.id, 'expired'), 'the session to expire');
    const next = login.start('vercel');
    expect(next.id).not.toBe(first.id);
    expect(current(login, first.id).state).toBe('expired');
  });

  it('close stops a login that is still waiting', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open();
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'waiting'), 'the link');
    const pid = kit.callsOf('login')[0]!.pid;
    await login.close();
    expect(groupAlive(pid)).toBe(false);
  });

  it('an already signed-in folder is reported as connected without a new login', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, { argv: ['logout'], stderr: fixture('logout-ok.stderr.txt') }, { argv: ['whoami'], stdout: fixture('whoami-json-ok.stdout.txt') }]);
    const login = open();
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'done'), 'the session to be done');

    expect(current(login, id)).toMatchObject({ state: 'done', link: null, code: null, error: null, account: { id: 'team_exampleExampleExample00', name: 'example-team' } });
    expect(kit.callsOf('login')).toEqual([]);
    expect(kit.callsOf('logout')).toEqual([]);
    expect(kit.callsOf('whoami')).toHaveLength(1);
    // It has ended, so asking again starts a new session.
    expect(login.start('vercel').id).not.toBe(id);
  });

  it('a fresh login signs the folder out first', async () => {
    kit.setRules([
      VERSION_OK,
      { argv: ['logout'], stderr: fixture('logout-ok.stderr.txt') },
      LOGIN_WAITING,
      {
        argv: ['whoami'],
        // After the logout: nobody. Then a poll that finds nobody, then the poll after the approval.
        responses: [{ stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 }, { stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 }, { stdout: fixture('whoami-json-ok.stdout.txt') }],
      },
    ]);
    const login = open();
    const { id } = login.start('vercel', { fresh: true });
    await until(stateIs(login, id, 'done'), 'the session to be done');

    const order = kit.calls().map((call) => call.argv[0]).filter((name) => name !== '--version');
    expect(order.slice(0, 3)).toEqual(['logout', 'whoami', 'login']);
    expect(kit.callsOf('logout')[0]!.argv).toEqual(['logout', '-Q', join(dir, 'cli', 'vercel')]);
    expect(current(login, id)).toMatchObject({ state: 'done', link: LINK, account: { name: 'example-team' } });
  });

  it('a fresh login fails, and starts no login, when somebody is still signed in after the logout', async () => {
    kit.setRules([
      VERSION_OK,
      { argv: ['logout'], stderrText: 'Error: could not delete the credentials\n', exitCode: 1 },
      LOGIN_WAITING,
      { argv: ['whoami'], stdout: fixture('whoami-json-ok.stdout.txt') },
    ]);
    const login = open();
    const { id } = login.start('vercel', { fresh: true });
    await until(stateIs(login, id, 'failed'), 'the session to fail');
    expect(current(login, id)).toMatchObject({ account: null, error: { reason: 'unknown', logTail: expect.stringContaining('could not delete the credentials') } });
    expect(kit.callsOf('login')).toEqual([]);
  });

  it('a fake sign-in that waits ends by itself once the process that started it is gone (Ruling 117)', async () => {
    kit.setRules([LOGIN_WAITING]);
    // A test process that ends without its teardown (killed, interrupted) leaves a detached sign-in behind.
    const starter = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(${JSON.stringify(FAKE_CLI)}, ['login', '-Q', ${JSON.stringify(join(dir, 'orphan'))}], { detached: true, stdio: 'ignore' });`,
      'console.log(child.pid);',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const parent = spawn(process.execPath, ['-e', starter], { env: kit.env({ PATH: dirname(process.execPath) }), stdio: ['ignore', 'pipe', 'inherit'] });
    const pid = await new Promise<number>((resolve) => parent.stdout.once('data', (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
    await until(() => kit.callsOf('login').length === 1, 'the fake sign-in to start');
    expect(liveFakeLogins([dir])).toEqual([pid]);

    parent.kill('SIGKILL');

    await until(() => !groupAlive(pid), 'the fake sign-in to end without its parent', 5000);
    expect(liveFakeLogins([dir])).toEqual([]);
  });

  it('cancelling a login stops its process', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open();
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'waiting'), 'the link');
    const pid = kit.callsOf('login')[0]!.pid;
    expect(groupAlive(pid)).toBe(true);

    const cancelled = await login.cancel(id);
    expect(cancelled).toMatchObject({ state: 'expired', link: LINK, account: null });
    expect(current(login, id).state).toBe('expired');
    expect(groupAlive(pid)).toBe(false);

    // Cancelling again, or an unknown id, changes nothing.
    expect(await login.cancel(id)).toMatchObject({ state: 'expired' });
    expect(await login.cancel('nope')).toBeNull();
    // And the person can start again.
    expect(login.start('vercel').id).not.toBe(id);
  });

  it('cancelling before the login has started ends the session without a login process', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open();
    const { id } = login.start('vercel');
    expect(await login.cancel(id)).toMatchObject({ state: 'expired', link: null });
    expect(kit.callsOf('login')).toEqual([]);
  });

  it('Get a New Code stops the waiting sign-in and starts one that shows a new code (Ruling 110)', async () => {
    kit.setRules([VERSION_OK, { argv: ['login'], responses: [pendingCode('AAAA-1111'), pendingCode('BBBB-2222')] }, SIGNED_OUT]);
    const login = open();
    const first = login.start('vercel');
    await until(stateIs(login, first.id, 'waiting'), 'the first code');
    expect(current(login, first.id).code).toBe('AAAA-1111');
    const oldPid = kit.callsOf('login')[0]!.pid;

    const next = await login.restart(first.id);

    expect(next?.id).toEqual(expect.any(String));
    expect(next!.id).not.toBe(first.id);
    // The old code is gone with its CLI, before the new session is handed out.
    expect(current(login, first.id).state).toBe('expired');
    expect(groupAlive(oldPid)).toBe(false);
    await until(stateIs(login, next!.id, 'waiting'), 'the new code');
    expect(current(login, next!.id)).toMatchObject({ code: 'BBBB-2222', link: 'https://vercel.com/oauth/device?user_code=BBBB-2222' });
    expect(kit.callsOf('login')).toHaveLength(2);
    expect(await login.restart('nope')).toBeNull();
  });

  it('a new code for a sign-in with another account signs the folder out again first', async () => {
    kit.setRules([VERSION_OK, { argv: ['logout'], stderr: fixture('logout-ok.stderr.txt') }, { argv: ['login'], responses: [pendingCode('AAAA-1111'), pendingCode('BBBB-2222')] }, SIGNED_OUT]);
    const login = open();
    const first = login.start('vercel', { fresh: true });
    await until(stateIs(login, first.id, 'waiting'), 'the first code');

    const next = await login.restart(first.id);
    await until(stateIs(login, next!.id, 'waiting'), 'the new code');

    expect(kit.callsOf('logout')).toHaveLength(2);
  });

  it('cancel does not turn a finished sign-in into an expired one', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, { argv: ['whoami'], stdout: fixture('whoami-json-ok.stdout.txt') }]);
    const login = open();
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'done'), 'the session to be done');
    expect(await login.cancel(id)).toMatchObject({ state: 'done', account: { name: 'example-team' } });
  });

  it('a poll that throws ends the session failed instead of crashing', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open();
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'waiting'), 'the link');
    const pid = kit.callsOf('login')[0]!.pid;

    // The next whoami cannot even start: its config folder has become a file, so creating it throws
    // an error that is not a DomainError (the same shape as EACCES or ENOSPC).
    const config = join(dir, 'cli', 'vercel');
    rmSync(config, { recursive: true });
    writeFileSync(config, '');

    await until(stateIs(login, id, 'failed'), 'the session to fail');
    expect(current(login, id)).toMatchObject({ state: 'failed', account: null, error: { reason: 'unknown' } });
    // The login CLI is not left running.
    await until(() => !groupAlive(pid), 'the login CLI to be stopped');
  });

  it('asks whoami again a few times after a login CLI that exited 0, before it fails', async () => {
    const approved: FakeRule = { argv: ['login'], stderr: fixture('login-device-flow-approved.stderr.txt'), exitCode: 0 };
    const loggedOut = { stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 };
    // Signed out before the login and right after the exit; signed in at the second look.
    kit.setRules([VERSION_OK, approved, { argv: ['whoami'], responses: [loggedOut, loggedOut, { stdout: fixture('whoami-json-ok.stdout.txt') }] }]);
    const login = open({ pollMs: 60_000 });
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'done'), 'the session to be done');
    expect(current(login, id).account).toMatchObject({ name: 'example-team' });
    expect(kit.callsOf('whoami')).toHaveLength(3);
  });

  it('gives up after three more looks when whoami never agrees with a login CLI that exited 0', async () => {
    kit.setRules([VERSION_OK, { argv: ['login'], stderr: fixture('login-device-flow-approved.stderr.txt'), exitCode: 0 }, SIGNED_OUT]);
    const login = open({ pollMs: 60_000 });
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'failed'), 'the session to fail');
    expect(current(login, id).error).toMatchObject({ reason: 'not_signed_in' });
    // Before the login, right after the exit, and three more looks.
    expect(kit.callsOf('whoami')).toHaveLength(5);
  });

  it('does not look again after a login CLI that exited 1: an unapproved code is expired at once', async () => {
    kit.setRules([VERSION_OK, { argv: ['login'], stderr: fixture('login-device-flow-expired.stderr.txt'), exitCode: 1 }, SIGNED_OUT]);
    const login = open({ pollMs: 60_000 });
    const { id } = login.start('vercel');
    await until(stateIs(login, id, 'expired'), 'the session to expire');
    expect(kit.callsOf('whoami')).toHaveLength(2);
  });

  it('refuses a tool name it does not know', () => {
    kit.setRules([]);
    const login = open();
    const error = (() => {
      try {
        login.start('../x' as 'vercel');
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('validation_error');
    expect(kit.calls()).toEqual([]);
  });

  it('answers null for a session it does not know, and hands out copies', async () => {
    kit.setRules([VERSION_OK, LOGIN_WAITING, SIGNED_OUT]);
    const login = open();
    expect(login.get('nope')).toBeNull();
    const started = login.start('vercel');
    started.state = 'done';
    expect(current(login, started.id).state).not.toBe('done');
  });
});
