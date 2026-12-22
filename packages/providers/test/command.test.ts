import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isAbsoluteAny, samePath } from '../src/platform.ts';
import { cmdQuote, parseNpmShim, resolveCommand, runProcess, taskkillArgs, whichBinary } from '../src/process.ts';
import { writeFakeCli } from './fakeCli.ts';

/** The shim npm's cmd-shim 7 writes for `npm install -g @openai/codex`. */
const CODEX_SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  '',
].join('\r\n');

/** The same shim as older cmd-shim versions wrote it, with `%~dp0`. */
const OLD_CODEX_SHIM = [
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ') ELSE (',
  '  @SETLOCAL',
  '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
  '  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ')',
  '',
].join('\r\n');

/** Node's bundled npm.cmd (npm 11). */
const NPM_CMD = [
  ":: Created by npm, please don't edit manually.",
  '@ECHO OFF',
  '',
  'SETLOCAL',
  '',
  'SET "NODE_EXE=%~dp0\\node.exe"',
  'IF NOT EXIST "%NODE_EXE%" (',
  '  SET "NODE_EXE=node"',
  ')',
  '',
  'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
  'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
  'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
  '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
  ')',
  'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
  '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
  ')',
  '',
  '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
  '',
].join('\r\n');

const NPX_CMD = NPM_CMD.replace(/NPM_CLI_JS/g, 'NPX_CLI_JS').replace(/npm-cli\.js/g, 'npx-cli.js');

/** A fake CLI that prints its arguments as JSON. */
const PRINT_ARGV = 'process.stdout.write(JSON.stringify(process.argv.slice(2)));';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'orq-command-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('finding programs', () => {
  it('whichBinary finds claude.exe through PATHEXT', async () => {
    const empty = join(tmp, 'empty');
    const bin = join(tmp, 'bin');
    mkdirSync(empty);
    mkdirSync(bin);
    // npm also writes an extensionless sh script next to its shims; Windows cannot start it.
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\n');
    writeFileSync(join(bin, 'claude.EXE'), '');
    // Windows spells the variable `Path`, and PATH entries may be quoted.
    const env = { Path: `"${empty}";${bin}` };
    expect(await whichBinary('claude', { env, platform: 'win32' })).toBe(join(bin, 'claude.EXE'));
    expect(await whichBinary('claude.EXE', { env, platform: 'win32' })).toBe(join(bin, 'claude.EXE'));
    expect(await whichBinary('claude', { env: { ...env, PATHEXT: '.CMD' }, platform: 'win32' })).toBeNull();
    expect(await whichBinary('codex', { env, platform: 'win32' })).toBeNull();
    expect(await resolveCommand('claude', ['-p'], { env, platform: 'win32' })).toStrictEqual({ file: join(bin, 'claude.EXE'), args: ['-p'] });
  });

  it('whichBinary leaves POSIX lookups alone', async () => {
    const { delimiter } = await import('node:path');
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'codex.cmd'), CODEX_SHIM);
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
    const env = { PATH: `${join(tmp, 'missing')}${delimiter}${bin}` };
    expect(await whichBinary('claude', { env, platform: 'darwin' })).toBe(join(bin, 'claude'));
    expect(await whichBinary('codex', { env, platform: 'darwin' })).toBeNull();
  });

  it('does not look for a program in the working folder on Windows', async () => {
    // An agent can write into its worktree; a planted git.exe there must never run.
    writeFileSync(join(tmp, 'git.exe'), '');
    await expect(resolveCommand('git', ['status'], { env: { PATH: join(tmp, 'missing') }, platform: 'win32', cwd: tmp })).rejects.toThrow(
      'git not found on PATH',
    );
  });
});

describe('relative PATH entries', () => {
  let near: string;
  beforeEach(() => {
    // A folder reachable from this process's working folder by a relative path on the same drive.
    const scratch = join(process.cwd(), '..', '..', '.scratch');
    mkdirSync(scratch, { recursive: true });
    near = mkdtempSync(join(scratch, 'orq-relative-'));
  });
  afterEach(() => {
    rmSync(near, { recursive: true, force: true });
  });

  it('are skipped on Windows, like the working folder: a program there could have been planted', async () => {
    // `bin`, `.\tools` or `..\x` is looked up from whatever the working folder is.
    writeFileSync(join(near, 'orq-planted.EXE'), '');
    const entry = relative(process.cwd(), near);
    expect(win32.isAbsolute(entry)).toBe(false);
    expect(await whichBinary('orq-planted', { env: { PATH: entry }, platform: 'win32' })).toBeNull();
    // The same folder, named absolutely, is searched.
    expect(await whichBinary('orq-planted', { env: { PATH: `${entry};${near}` }, platform: 'win32' })).toBe(join(near, 'orq-planted.EXE'));
  });
});

describe('npm shims', () => {
  it('unwraps an npm shim', () => {
    const shim = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd';
    const script = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js';
    expect(parseNpmShim(CODEX_SHIM, shim)).toBe(script);
    expect(parseNpmShim(OLD_CODEX_SHIM, shim)).toBe(script);
    expect(parseNpmShim(NPM_CMD, 'C:\\Program Files\\nodejs\\npm.cmd')).toBe('C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js');
    expect(parseNpmShim(NPX_CMD, 'C:\\Program Files\\nodejs\\npx.cmd')).toBe('C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js');
    // A local install's shim points one folder up.
    expect(parseNpmShim(CODEX_SHIM.replace('node_modules\\@openai', '..\\@openai'), 'C:\\proj\\node_modules\\.bin\\codex.cmd')).toBe(
      'C:\\proj\\node_modules\\@openai\\codex\\bin\\codex.js',
    );
  });

  it('unwraps a shim in a folder with spaces and accents', () => {
    expect(parseNpmShim(CODEX_SHIM, 'C:\\Users\\Kovács Anna\\AppData\\Roaming\\npm\\codex.cmd')).toBe(
      'C:\\Users\\Kovács Anna\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js',
    );
    expect(parseNpmShim(OLD_CODEX_SHIM, 'D:\\100% tools (x86)\\npm\\codex.cmd')).toBe('D:\\100% tools (x86)\\npm\\node_modules\\@openai\\codex\\bin\\codex.js');
  });

  it('does not unwrap a batch file that is not a node shim', () => {
    expect(parseNpmShim('@echo off\r\njava -jar "%~dp0\\gradle.jar" %*\r\n', 'C:\\proj\\gradlew.bat')).toBeNull();
    // cmd-shim for a `#!/usr/bin/env bun` script: running it with node would be wrong.
    expect(parseNpmShim(CODEX_SHIM.replace(/"_prog=node"/, '"_prog=bun"'), 'C:\\npm\\x.cmd')).toBeNull();
  });

  it('starts a shim with the node.exe next to it, else with this node', async () => {
    const shim = join(tmp, 'codex.cmd');
    writeFileSync(shim, CODEX_SHIM);
    const script = parseNpmShim(CODEX_SHIM, shim);
    expect(await resolveCommand(shim, ['exec', '-'], { platform: 'win32' })).toStrictEqual({ file: process.execPath, args: [script, 'exec', '-'] });
    writeFileSync(join(tmp, 'node.exe'), '');
    expect(await resolveCommand(shim, ['exec', '-'], { platform: 'win32' })).toStrictEqual({ file: join(tmp, 'node.exe'), args: [script, 'exec', '-'] });
  });

  it('refuses a plain batch file for agent CLIs', async () => {
    const bat = join(tmp, 'build.bat');
    writeFileSync(bat, '@echo off\r\necho %1\r\n');
    await expect(resolveCommand(bat, ['x'], { platform: 'win32' })).rejects.toThrow(bat);
    const result = await runProcess(bat, ['x'], { cwd: tmp, timeoutMs: 5000, platform: 'win32' });
    expect(result).toMatchObject({ exitCode: null, signal: null, timedOut: false, cancelled: false, stdout: '' });
    expect(result.stderr).toContain(bat);
    expect(result.pgid).toBeUndefined();
  });

  it("runs a person's batch file through cmd.exe only when allowed", async () => {
    const bat = join(tmp, 'gradlew.bat');
    writeFileSync(bat, '@echo off\r\njava -jar gradle.jar %*\r\n');
    const env = { ComSpec: 'C:\\Windows\\system32\\cmd.exe' };
    expect(await resolveCommand(bat, ['test', 'a b', 'x&y'], { platform: 'win32', allowBatch: true, env })).toStrictEqual({
      file: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', `"${bat} ^"test^" ^"a^ b^" ^"x^&y^""`],
      windowsVerbatimArguments: true,
    });
  });
});

describe('cmd.exe quoting', () => {
  it('quotes arguments for cmd.exe', () => {
    // cmd.exe removes the carets; the program then receives the quoted argument.
    const afterCmd = (s: string) => s.replace(/\^(.)/g, '$1');
    expect(cmdQuote('a b')).toBe('^"a^ b^"');
    expect(afterCmd(cmdQuote('a b'))).toBe('"a b"');
    expect(cmdQuote('x"y')).toBe('^"x\\^"y^"');
    expect(afterCmd(cmdQuote('x"y'))).toBe('"x\\"y"');
    expect(cmdQuote('^&|<>%')).toBe('^"^^^&^|^<^>^%^"');
    expect(afterCmd(cmdQuote('^&|<>%'))).toBe('"^&|<>%"');
    expect(cmdQuote('C:\\dir\\')).toBe('^"C:\\dir\\\\^"');
    expect(cmdQuote('a\\"b')).toBe('^"a\\\\\\^"b^"');
  });

  it('keeps runs of backslashes before a quote or the end intact', () => {
    // What the program's argv is: cmd.exe removes the carets, then the C runtime splits the line.
    const received = (args: string[]) => msvcrtArgv(args.map(cmdQuote).join(' ').replace(/\^(.)/g, '$1'));
    const args = ['a\\\\"b', 'C:\\dir\\\\', 'x\\\\" y', 'a\\"b', 'C:\\dir\\', 'a b', 'x"y', '^&|<>%', 'C:\\x\\y z\\'];
    for (const arg of args) expect(received([arg])).toEqual([arg]);
    expect(received(args)).toEqual(args);
  });
});

/**
 * How the Microsoft C runtime (and so node.exe) splits a command line into argv: 2n backslashes
 * before a quote become n and the quote toggles quoting, 2n+1 become n and a literal quote, and
 * other backslashes are literal.
 */
function msvcrtArgv(line: string): string[] {
  const argv: string[] = [];
  let current = '';
  let started = false;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') {
      let n = 0;
      while (line[i] === '\\') {
        n++;
        i++;
      }
      if (line[i] === '"') {
        current += '\\'.repeat(Math.floor(n / 2));
        if (n % 2) current += '"';
        else quoted = !quoted;
      } else {
        current += '\\'.repeat(n);
        i--;
      }
      started = true;
    } else if (c === '"') {
      quoted = !quoted;
      started = true;
    } else if ((c === ' ' || c === '\t') && !quoted) {
      if (started) argv.push(current);
      current = '';
      started = false;
    } else {
      current += c;
      started = true;
    }
  }
  if (started) argv.push(current);
  return argv;
}

describe('starting programs', () => {
  it('resolveCommand returns the binary unchanged on darwin', async () => {
    writeFileSync(join(tmp, 'codex.cmd'), CODEX_SHIM);
    writeFileSync(join(tmp, 'build.bat'), '@echo off\r\n');
    const env = { PATH: tmp };
    for (const binary of ['codex', join(tmp, 'codex.cmd'), join(tmp, 'build.bat'), 'no-such-program']) {
      expect(await resolveCommand(binary, ['exec', 'a b'], { platform: 'darwin', env })).toStrictEqual({ file: binary, args: ['exec', 'a b'] });
    }
  });

  it('runProcess writes input to stdin', async () => {
    const source = "let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => process.stdout.write(JSON.stringify(s)));";
    const binary = join(writeFakeCli(tmp, 'orq-echo-stdin', source), 'orq-echo-stdin');
    // Longer than a Windows command line, with text a shell would interpret.
    const input = `Prompt with "quotes", ünicode, & | %PATH% $(id)\n${'x'.repeat(40_000)}\nend`;
    const piped = await runProcess(binary, [], { cwd: tmp, timeoutMs: 20_000, input });
    expect(piped.exitCode).toBe(0);
    expect(JSON.parse(piped.stdout)).toBe(input);
    // Without input, stdin stays closed: the CLI sees an empty stdin instead of waiting.
    const ignored = await runProcess(binary, [], { cwd: tmp, timeoutMs: 20_000 });
    expect(ignored.exitCode).toBe(0);
    expect(JSON.parse(ignored.stdout)).toBe('');
  });

  it.runIf(process.platform === 'win32')('runProcess starts an npm-shim fake without a shell', async () => {
    const dir = join(tmp, 'Kovács Anna 100%');
    mkdirSync(dir);
    writeFakeCli(dir, 'orq-fake-argv', PRINT_ARGV);
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const env = { ...process.env, [pathKey]: `${dir};${process.env[pathKey] ?? ''}` };
    const args = ['a b', '%PATH%', 'x&y|z', '"quoted"', '^caret', '(1)', '<in>'];
    const result = await runProcess('orq-fake-argv', args, { cwd: tmp, timeoutMs: 20_000, env });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it.runIf(process.platform === 'win32')("runs a person's batch file with every argument intact", async () => {
    const dir = join(tmp, 'my tools');
    mkdirSync(dir);
    writeFileSync(join(dir, 'argv.js'), PRINT_ARGV);
    const bat = join(dir, 'run.bat');
    writeFileSync(bat, '@"%ORQ_NODE%" "%~dp0argv.js" %*\r\n');
    const args = ['a b', '%PATH%', 'x&y|z', '(1)', '^', '<in>'];
    const result = await runProcess(bat, args, { cwd: tmp, timeoutMs: 20_000, allowBatch: true, env: { ...process.env, ORQ_NODE: process.execPath } });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });
});

describe('stopping programs', () => {
  it('builds the taskkill command', () => {
    // /T takes the whole tree and /F is needed for console CLIs, which ignore a polite close.
    expect(taskkillArgs(4242)).toStrictEqual(['/PID', '4242', '/T', '/F']);
  });
});

describe('paths on either platform', () => {
  it('compares Windows paths regardless of case, slashes and a trailing separator', () => {
    expect(samePath('C:\\Users\\Anna\\proj', 'c:/users/anna/proj/', 'win32')).toBe(true);
    expect(samePath('\\\\server\\share\\x', '//SERVER/share/x', 'win32')).toBe(true);
    expect(samePath('C:\\a', 'C:\\b', 'win32')).toBe(false);
    // POSIX keeps comparing exactly, as before.
    expect(samePath('/a/b', '/a/b', 'darwin')).toBe(true);
    expect(samePath('/Users/anna/proj', '/users/anna/proj', 'darwin')).toBe(false);
  });

  it('recognizes absolute paths of either platform', () => {
    for (const p of ['/x', 'C:\\x', 'C:/x', 'c:\\', '\\\\server\\share']) expect(isAbsoluteAny(p)).toBe(true);
    for (const p of ['x', 'x\\y', 'C:x', './x', '~/x', '']) expect(isAbsoluteAny(p)).toBe(false);
  });
});
