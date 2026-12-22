import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { groupAlive } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { PublishTools, TOOL_VERSIONS, scrubAgentEnv, stripControlSequences } from '../../src/publish/tools.ts';
import { cleanup, scratchDir } from '../helpers.ts';
import { FAKE_CLI, FAKE_NPM, FakeCliKit, type FakeRule, fixture, until } from './fakeCli.ts';

let dir: string;
let kit: FakeCliKit;

const VERSION_OK: FakeRule = { argv: ['--version'], stdout: fixture('version-ok.stdout.txt'), stderr: fixture('version-ok.stderr.txt') };
const WHOAMI_OK: FakeRule = { argv: ['whoami'], stdout: fixture('whoami-json-ok.stdout.txt') };

beforeEach(() => {
  dir = scratchDir();
  kit = new FakeCliKit(dir);
});

afterEach(() => {
  cleanup(dir);
});

/** Tools that run the fake CLI as `vercel`. */
function tools(extra: Partial<ConstructorParameters<typeof PublishTools>[0]> = {}, env = kit.env()): PublishTools {
  return new PublishTools({ toolsDir: join(dir, 'tools'), cliDir: join(dir, 'cli'), binaries: { vercel: FAKE_CLI }, env, ...extra });
}

describe('PublishTools.status', () => {
  it('status reports missing, then installed with a version', async () => {
    const missing = tools({ binaries: { vercel: join(dir, 'no-such-vercel') } });
    expect(await missing.status('vercel')).toEqual({ installed: false, version: null, path: null, meetsMinimum: false });

    kit.setRules([VERSION_OK]);
    const installed = await tools().status('vercel');
    expect(installed).toEqual({ installed: true, version: '65.0.0', path: FAKE_CLI, meetsMinimum: true });
    expect(kit.calls().map((call) => call.argv[0])).toEqual(['--version']);
  });

  it('compares versions as numbers: 65.0.0 is the minimum, 100.0.0 is newer, 64.12.0 is older', async () => {
    const versionOf = async (text: string) => {
      kit.setRules([{ argv: ['--version'], stdoutText: `${text}\n` }]);
      return tools().status('vercel');
    };
    expect(TOOL_VERSIONS.vercel).toEqual({ pinned: '65.0.0', minimum: '65.0.0' });
    expect(await versionOf('65.0.0')).toMatchObject({ version: '65.0.0', meetsMinimum: true });
    expect(await versionOf('100.0.0')).toMatchObject({ version: '100.0.0', meetsMinimum: true });
    expect(await versionOf('65.0.1')).toMatchObject({ meetsMinimum: true });
    expect(await versionOf('64.12.0')).toMatchObject({ installed: true, version: '64.12.0', meetsMinimum: false });
    expect(await versionOf('9.9.9')).toMatchObject({ meetsMinimum: false });
  });

  it('does not count a program that does not print a version as installed', async () => {
    kit.setRules([{ argv: ['--version'], stdoutText: 'hello\n' }]);
    expect(await tools().status('vercel')).toEqual({ installed: false, version: null, path: null, meetsMinimum: false });
    kit.setRules([{ argv: ['--version'], stdoutText: '65.0.0\n', exitCode: 1 }]);
    expect(await tools().status('vercel')).toMatchObject({ installed: false });
  });

  it('finds vercel on PATH, and prefers one that meets the minimum over the managed copy that does not', async () => {
    kit.setRules([{ argv: ['--version'], stdoutText: '65.0.0\n' }]);
    const bin = join(dir, 'path-bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(FAKE_CLI, join(bin, 'vercel'));
    const env = kit.env({ PATH: bin });
    const status = await tools({ binaries: {} }, env).status('vercel');
    expect(status).toMatchObject({ installed: true, version: '65.0.0', path: join(bin, 'vercel'), meetsMinimum: true });
  });

  it('skips a vercel on PATH that is too old and uses the managed install instead', async () => {
    const bin = join(dir, 'path-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'vercel'), '#!/bin/sh\necho 50.1.0\n');
    chmodSync(join(bin, 'vercel'), 0o755);
    const managedBin = join(dir, 'tools', 'vercel', 'node_modules', '.bin');
    mkdirSync(managedBin, { recursive: true });
    symlinkSync(FAKE_CLI, join(managedBin, 'vercel'));
    kit.setRules([VERSION_OK]);

    const status = await tools({ binaries: {} }, kit.env({ PATH: bin })).status('vercel');
    expect(status).toEqual({ installed: true, version: '65.0.0', path: join(managedBin, 'vercel'), meetsMinimum: true });

    // With nothing newer to fall back to, the old one is reported as installed but not good enough.
    rmSync(join(dir, 'tools'), { recursive: true });
    expect(await tools({ binaries: {} }, kit.env({ PATH: bin })).status('vercel')).toEqual({ installed: true, version: '50.1.0', path: join(bin, 'vercel'), meetsMinimum: false });
  });
});

describe('PublishTools folders and tool names', () => {
  it('makes relative folders absolute', () => {
    const t = new PublishTools({ toolsDir: relative(process.cwd(), join(dir, 'tools')), cliDir: relative(process.cwd(), join(dir, 'cli')), binaries: { vercel: FAKE_CLI }, env: kit.env() });
    expect(isAbsolute(t.configDir('vercel'))).toBe(true);
    expect(t.configDir('vercel')).toBe(join(dir, 'cli', 'vercel'));
  });

  it('tightens a config folder that already exists to owner-only', () => {
    const existing = join(dir, 'cli', 'vercel');
    mkdirSync(existing, { recursive: true });
    chmodSync(existing, 0o755);
    expect(statSync(existing).mode & 0o777).toBe(0o755);
    tools().configDir('vercel');
    expect(statSync(existing).mode & 0o777).toBe(0o700);
  });

  it('refuses a tool name that is not a known tool, before it touches the disk or starts anything', async () => {
    const t = tools();
    const refusal = async (action: () => unknown) => {
      const error = await Promise.resolve().then(action).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('validation_error');
    };
    for (const name of ['../x', 'constructor', '__proto__', '', 'vercel/..']) {
      const bad = name as 'vercel';
      await refusal(() => t.configDir(bad));
      await refusal(() => t.status(bad));
      await refusal(() => t.install(bad));
      await refusal(() => t.run(bad, ['whoami'], { cwd: dir }));
      await refusal(() => t.whoami(bad));
      await refusal(() => t.logout(bad));
    }
    expect(kit.calls()).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(['empty-bin', 'fake-cli-calls.jsonl', 'fake-cli-script.json']);
  });
});

describe('PublishTools.run', () => {
  it('every vercel call carries the private config folder', async () => {
    kit.setRules([VERSION_OK, WHOAMI_OK, { argv: ['project'], stdoutText: '{}' }]);
    const t = tools();
    await t.status('vercel');
    await t.run('vercel', ['whoami', '--json'], { cwd: dir });
    await t.run('vercel', ['project', 'list', '--json', '--filter', 'shop'], { cwd: dir });

    const calls = kit.calls();
    expect(calls).toHaveLength(3);
    const config = join(dir, 'cli', 'vercel');
    for (const call of calls) {
      const at = call.argv.indexOf('-Q');
      expect(at, call.argv.join(' ')).toBeGreaterThan(-1);
      expect(call.argv[at + 1]).toBe(config);
      expect(call.argv).not.toContain('--global-config');
    }
    // The probe is exactly the argv the version-ok fixture recorded (plus the config folder): no --non-interactive.
    expect(calls[0]!.argv).toEqual(['--version', '-Q', config]);
    expect(calls[1]!.argv).toEqual(['whoami', '--json', '--non-interactive', '-Q', config]);
    expect(calls[2]!.argv).toEqual(['project', 'list', '--json', '--filter', 'shop', '--non-interactive', '-Q', config]);
  });

  it('signs the private folder out with the argv S1 recorded for logout', async () => {
    kit.setRules([VERSION_OK, { argv: ['logout'], stderr: fixture('logout-ok.stderr.txt') }]);
    const result = await tools().logout('vercel');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Logged out');
    expect(kit.callsOf('logout')[0]!.argv).toEqual(['logout', '-Q', join(dir, 'cli', 'vercel')]);
  });

  it('creates the private config folder for the CLI, readable by the owner only', async () => {
    kit.setRules([VERSION_OK, WHOAMI_OK]);
    await tools().run('vercel', ['whoami', '--json'], { cwd: dir });
    expect(statSync(join(dir, 'cli', 'vercel')).mode & 0o777).toBe(0o700);
  });

  it('puts -Q before "--" and leaves "vercel curl" without --non-interactive', async () => {
    kit.setRules([VERSION_OK, { argv: ['curl'], stdoutText: '200' }]);
    await tools().run('vercel', ['curl', '/', '--deployment', 'dpl_1', '--', '-s', '-o', '/dev/null'], { cwd: dir });
    expect(kit.callsOf('curl')[0]!.argv).toEqual(['curl', '/', '--deployment', 'dpl_1', '-Q', join(dir, 'cli', 'vercel'), '--', '-s', '-o', '/dev/null']);
  });

  it('refuses arguments that would replace the private sign-in, and never lets a token reach argv', async () => {
    const t = tools();
    for (const bad of [['whoami', '-Q', '/elsewhere'], ['whoami', '--global-config', '/elsewhere'], ['whoami', '--global-config=/elsewhere'], ['whoami', '--token', 'abc'], ['whoami', '-t', 'abc'], ['whoami', '--token=abc']]) {
      await expect(t.run('vercel', bad, { cwd: dir }), bad.join(' ')).rejects.toThrow(/private/);
    }
    expect(kit.calls()).toEqual([]);
  });

  it('removes the agent variables and tokens from the child environment, and keeps the rest', async () => {
    kit.setRules([VERSION_OK, WHOAMI_OK]);
    const env = kit.env({
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_AGENT_SDK_VERSION: '1.0.0',
      AI_AGENT: 'orqestria',
      CURSOR_TRACE_ID: 'abc',
      CODEX_SANDBOX: 'seatbelt',
      GEMINI_CLI: '1',
      OPENCODE: '1',
      REPL_ID: 'r',
      COPILOT_MODEL: 'm',
      VERCEL_TOKEN: 'secret-token',
      VERCEL_ORG_ID: 'team_1',
      VERCEL_PROJECT_ID: 'prj_1',
      ORQESTRIA_TEST_PASSTHROUGH: 'kept',
    });
    await tools({}, env).run('vercel', ['whoami', '--json'], { cwd: dir });

    const seen = kit.callsOf('whoami')[0]!.env;
    expect(seen).toEqual({
      // Every call, not only the sign-in: a call without a sign-in fails instead of opening the browser.
      CI: '1',
      VERCEL_TELEMETRY_DISABLED: '1',
      VERCEL_TOKEN: null,
      VERCEL_ORG_ID: null,
      VERCEL_PROJECT_ID: null,
      AI_AGENT: null,
      CLAUDECODE: null,
      CLAUDE_CODE_ENTRYPOINT: null,
      CLAUDE_AGENT_SDK_VERSION: null,
      CURSOR_TRACE_ID: null,
      CODEX_SANDBOX: null,
      GEMINI_CLI: null,
      OPENCODE: null,
      REPL_ID: null,
      COPILOT_MODEL: null,
      ORQESTRIA_TEST_PASSTHROUGH: 'kept',
    });
  });

  it('scrubAgentEnv keeps ordinary variables and only drops the ones that switch the CLI into agent mode', () => {
    const scrubbed = scrubAgentEnv({
      PATH: '/usr/bin',
      HOME: '/home/x',
      CLAUDECODE: '1',
      CLAUDE_CODE_SSE_PORT: '1',
      CLAUDE_AGENT_SDK_CLIENT_APP: 'x',
      CURSOR_AGENT: '1',
      CODEX_THREAD_ID: 't',
      ANTIGRAVITY_AGENT: '1',
      AUGMENT_AGENT: '1',
      OPENCODE_CLIENT: 'c',
      COPILOT_GITHUB_TOKEN: 'g',
      CLAUDE_CONFIG_DIR: '/keep',
      CODER_URL: '/keep-too',
    });
    expect(scrubbed).toEqual({ PATH: '/usr/bin', HOME: '/home/x', CLAUDE_CONFIG_DIR: '/keep', CODER_URL: '/keep-too' });
  });

  it('gives the child the Node folder first on PATH, so the CLI shim finds its interpreter', async () => {
    kit.setRules([VERSION_OK, WHOAMI_OK]);
    await tools().run('vercel', ['whoami', '--json'], { cwd: dir });
    // The fake CLI is a `#!/usr/bin/env node` script and PATH held only an empty folder: it ran, so PATH had node.
    expect(kit.callsOf('whoami')).toHaveLength(1);
  });

  it('sends stdin to the child and never puts the value in argv', async () => {
    const saved = join(dir, 'stdin.txt');
    kit.setRules([VERSION_OK, { argv: ['env', 'add'], stdinTo: saved, stdoutText: '{}' }]);
    const result = await tools().run('vercel', ['env', 'add', 'API_KEY', '--environment', 'production'], { cwd: dir, stdin: 'value-123\n' });
    expect(result.exitCode).toBe(0);
    expect(readFileSync(saved, 'utf8')).toBe('value-123\n');
    expect(kit.callsOf('env')[0]!.argv.join(' ')).not.toContain('value-123');
  });

  it('returns the exit code and both streams, and hands the lines to onLine without terminal control codes', async () => {
    kit.setRules([VERSION_OK, { argv: ['deploy'], stdoutText: '{"status":"ok"}\n', stderrText: 'Vercel CLI 65.0.0\n\u001b[2K\u001b[1A\u001b[2K\u001b[G\nDeploying…\r\nDone\n', exitCode: 1 }]);
    const lines: Array<[string, string]> = [];
    const result = await tools().run('vercel', ['deploy'], { cwd: dir, onLine: (line, stream) => lines.push([stream, line]) });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('{"status":"ok"}\n');
    expect(result.stderr).toContain('Vercel CLI 65.0.0');
    expect(lines).toEqual([
      ['stdout', '{"status":"ok"}'],
      ['stderr', 'Vercel CLI 65.0.0'],
      ['stderr', 'Deploying…'],
      ['stderr', 'Done'],
    ]);
  });

  it('stops the whole process group when the signal is aborted', async () => {
    kit.setRules([VERSION_OK, { argv: ['deploy'], stdoutText: 'started\n', hang: true }]);
    const controller = new AbortController();
    const run = tools().run('vercel', ['deploy'], { cwd: dir, signal: controller.signal });
    await until(() => kit.callsOf('deploy').length === 1, 'the child to start');
    const pid = kit.callsOf('deploy')[0]!.pid;
    expect(groupAlive(pid)).toBe(true);
    controller.abort();
    const result = await run;
    expect(result.cancelled).toBe(true);
    await until(() => !groupAlive(pid), 'the child to be gone');
  });

  it('reports the pid of the group through onSpawn', async () => {
    kit.setRules([VERSION_OK, WHOAMI_OK]);
    let spawned = 0;
    await tools().run('vercel', ['whoami', '--json'], { cwd: dir, onSpawn: (pgid) => (spawned = pgid) });
    expect(spawned).toBe(kit.callsOf('whoami')[0]!.pid);
  });

  it('applies extra environment variables on top of the scrubbed one', async () => {
    kit.setRules([VERSION_OK, WHOAMI_OK]);
    await tools().run('vercel', ['whoami', '--json'], { cwd: dir, env: { CI: '1' } });
    expect(kit.callsOf('whoami')[0]!.env).toMatchObject({ CI: '1', VERCEL_TELEMETRY_DISABLED: '1' });
  });

  it('says so when the tool is not installed, and when it is older than the minimum', async () => {
    const missing = tools({ binaries: { vercel: join(dir, 'no-such-vercel') } });
    const first = await missing.run('vercel', ['whoami'], { cwd: dir }).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(DomainError);
    expect((first as DomainError).code).toBe('conflict');
    expect((first as DomainError).details).toMatchObject({ reason: 'tool_missing', tool: 'vercel' });

    kit.setRules([{ argv: ['--version'], stdoutText: '64.7.0\n' }]);
    const second = await tools().run('vercel', ['whoami'], { cwd: dir }).catch((e: unknown) => e);
    expect((second as DomainError).details).toMatchObject({ reason: 'version_mismatch', tool: 'vercel', version: '64.7.0' });
    expect(kit.callsOf('whoami')).toEqual([]);
  });

  it('probes the version once and reuses the answer for later runs', async () => {
    kit.setRules([VERSION_OK, WHOAMI_OK]);
    const t = tools();
    await t.run('vercel', ['whoami', '--json'], { cwd: dir });
    await t.run('vercel', ['whoami', '--json'], { cwd: dir });
    expect(kit.callsOf('--version')).toHaveLength(1);
    expect(kit.callsOf('whoami')).toHaveLength(2);
  });
});

describe('PublishTools.whoami', () => {
  it('reads the account from whoami --json', async () => {
    kit.setRules([VERSION_OK, WHOAMI_OK]);
    expect(await tools().whoami('vercel')).toEqual({ account: { id: 'team_exampleExampleExample00', name: 'example-team' }, plan: 'hobby' });
    expect(kit.callsOf('whoami')[0]!.argv).toEqual(['whoami', '--json', '--non-interactive', '-Q', join(dir, 'cli', 'vercel')]);
  });

  it('answers null when signed out, when the output is not JSON and when the call fails', async () => {
    kit.setRules([VERSION_OK, { argv: ['whoami'], stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 }]);
    expect(await tools().whoami('vercel')).toBeNull();
    kit.setRules([VERSION_OK, { argv: ['whoami'], stdoutText: 'example-team\n' }]);
    expect(await tools().whoami('vercel')).toBeNull();
    kit.setRules([VERSION_OK, { argv: ['whoami'], stdout: fixture('whoami-json-ok.stdout.txt'), exitCode: 1 }]);
    expect(await tools().whoami('vercel')).toBeNull();
    kit.setRules([VERSION_OK, { argv: ['whoami'], stdoutText: '{"loggedIn":true}\n' }]);
    expect(await tools().whoami('vercel')).toBeNull();
  });

  it('answers null, not an error, when the tool is not installed', async () => {
    expect(await tools({ binaries: { vercel: join(dir, 'no-such-vercel') } }).whoami('vercel')).toBeNull();
  });
});

describe('PublishTools.install', () => {
  const managed = () => join(dir, 'tools', 'vercel', 'node_modules', '.bin', 'vercel');

  it('installs the pinned version with npm into the tools folder, verifies it, and then uses it', async () => {
    kit.setRules([VERSION_OK]);
    const t = tools({ binaries: undefined, npmPath: FAKE_NPM });
    expect(await t.status('vercel')).toMatchObject({ installed: false });

    const job = t.install('vercel');
    expect(job.state).toBe('running');
    expect(job.id).toMatch(/\S/);
    await until(() => t.job(job.id)?.state !== 'running', 'the install to finish');

    const done = t.job(job.id)!;
    expect(done.state).toBe('done');
    expect(done.error).toBeNull();
    expect(done.log).toContain('added 291 packages in 13s');

    const npm = kit.calls().find((call) => call.tool === 'npm')!;
    const prefix = join(dir, 'tools', 'vercel');
    expect(npm.argv).toEqual(expect.arrayContaining(['install', '--prefix', prefix, '--include=optional']));
    expect(npm.argv.at(-1)).toBe(`vercel@${TOOL_VERSIONS.vercel.pinned}`);
    expect(npm.argv[npm.argv.indexOf('--prefix') + 1]).toBe(prefix);
    expect(realpathSync(npm.cwd!)).toBe(realpathSync(prefix));
    expect(kit.callsOf('--version')).not.toHaveLength(0);

    expect(await t.status('vercel')).toEqual({ installed: true, version: '65.0.0', path: managed(), meetsMinimum: true });
  });

  it('keeps one install per tool: asking again while it runs returns the same job', async () => {
    kit.setRules([VERSION_OK]);
    const t = tools({ binaries: undefined, npmPath: FAKE_NPM });
    const first = t.install('vercel');
    const second = t.install('vercel');
    expect(second.id).toBe(first.id);
    await until(() => t.job(first.id)?.state !== 'running', 'the install to finish');
    expect(kit.calls().filter((call) => call.tool === 'npm')).toHaveLength(1);

    // A finished install does not block the next one.
    const third = t.install('vercel');
    expect(third.id).not.toBe(first.id);
    await until(() => t.job(third.id)?.state !== 'running', 'the second install to finish');
  });

  it('fails with the end of npm\'s output when npm fails', async () => {
    const env = kit.env({ FAKE_NPM_FAIL: 'npm error code ENOTFOUND registry.npmjs.org' });
    const t = tools({ binaries: undefined, npmPath: FAKE_NPM }, env);
    const job = t.install('vercel');
    await until(() => t.job(job.id)?.state !== 'running', 'the install to fail');
    const failed = t.job(job.id)!;
    expect(failed.state).toBe('failed');
    expect(failed.log).toContain('npm error code ENOTFOUND registry.npmjs.org');
    expect(failed.error?.reason).toBe('network');
    expect(failed.error?.logTail).toContain('ENOTFOUND');
    expect(existsSync(managed())).toBe(false);

    const other = tools({ binaries: undefined, npmPath: FAKE_NPM }, kit.env({ FAKE_NPM_FAIL: 'npm error something else broke' }));
    const second = other.install('vercel');
    await until(() => other.job(second.id)?.state !== 'running', 'the install to fail');
    expect(other.job(second.id)).toMatchObject({ state: 'failed', error: { reason: 'unknown', logTail: expect.stringContaining('something else broke') } });
  });

  it('fails as tool_missing when npm finishes but the program is not there or does not run', async () => {
    kit.setRules([VERSION_OK]);
    const noBin = tools({ binaries: undefined, npmPath: FAKE_NPM }, kit.env({ FAKE_NPM_NO_BIN: '1' }));
    const job = noBin.install('vercel');
    await until(() => noBin.job(job.id)?.state !== 'running', 'the install to finish');
    expect(noBin.job(job.id)).toMatchObject({ state: 'failed', error: { reason: 'tool_missing' } });

    kit.setRules([{ argv: ['--version'], stdoutText: 'oops\n' }]);
    const broken = tools({ binaries: undefined, npmPath: FAKE_NPM });
    const second = broken.install('vercel');
    await until(() => broken.job(second.id)?.state !== 'running', 'the install to finish');
    expect(broken.job(second.id)).toMatchObject({ state: 'failed', error: { reason: 'tool_missing' } });
  });

  it('checks the managed program itself: a vercel on PATH does not make a broken install look good', async () => {
    kit.setRules([VERSION_OK]);
    const bin = join(dir, 'path-bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(FAKE_CLI, join(bin, 'vercel'));
    const env = kit.env({ PATH: bin, FAKE_NPM_NO_BIN: '1' });
    const t = tools({ binaries: undefined, npmPath: FAKE_NPM }, env);
    expect(await t.status('vercel')).toMatchObject({ installed: true, path: join(bin, 'vercel') });

    const job = t.install('vercel');
    await until(() => t.job(job.id)?.state !== 'running', 'the install to finish');
    expect(t.job(job.id)).toMatchObject({ state: 'failed', error: { reason: 'tool_missing' } });
    // The managed path is what was asked: its --version, not the PATH program's.
    expect(kit.callsOf('--version').map((call) => call.argv)).toHaveLength(1);
  });

  it('fails as version_mismatch when the managed program is older than the minimum', async () => {
    kit.setRules([{ argv: ['--version'], stdoutText: '64.0.0\n' }]);
    const t = tools({ binaries: undefined, npmPath: FAKE_NPM });
    const job = t.install('vercel');
    await until(() => t.job(job.id)?.state !== 'running', 'the install to finish');
    expect(t.job(job.id)).toMatchObject({ state: 'failed', error: { reason: 'version_mismatch', params: { version: '64.0.0' } } });
  });

  it('fails as tool_missing when npm itself cannot be found', async () => {
    const t = tools({ binaries: undefined, npmPath: join(dir, 'no-such-npm') });
    const job = t.install('vercel');
    await until(() => t.job(job.id)?.state !== 'running', 'the install to fail');
    expect(t.job(job.id)).toMatchObject({ state: 'failed', error: { reason: 'tool_missing' } });
  });

  it('answers null for a job it does not know', () => {
    expect(tools().job('nope')).toBeNull();
  });
});

describe('stripControlSequences', () => {
  it('removes erase, cursor and column sequences and leaves the text', () => {
    expect(stripControlSequences('\u001b[2K\u001b[1A\u001b[2K\u001b[G  Congratulations!')).toBe('  Congratulations!');
    expect(stripControlSequences('\u001b[?25lWhich?\u001b[?25h\u001b[15G')).toBe('Which?');
    expect(stripControlSequences('plain ✓ text…')).toBe('plain ✓ text…');
  });
});
