import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { adminAppleScript, appleScriptString, macAdminRunner, shellQuote, type AdminProcess } from '../src/environment/admin.ts';
import { EnvironmentDeclined, EnvironmentFailure } from '../src/environment/provider.ts';

const signal = new AbortController().signal;
const awkward = `/Users/a b/"x"/it's\\here`;

describe('quoting for the admin prompt', () => {
  it('keeps an awkward path one shell argument', () => {
    const printed = execFileSync('/bin/sh', ['-c', `printf '%s' ${shellQuote(awkward)}`], { encoding: 'utf8' });
    expect(printed).toBe(awkward);
  });

  it('keeps the script one AppleScript string', () => {
    const script = `${shellQuote(awkward)} --yes`;
    expect(appleScriptString(`a "b" c\\d`)).toBe(`"a \\"b\\" c\\\\d"`);
    expect(adminAppleScript(script, 'Say "hi"')).toBe(`do shell script ${appleScriptString(script)} with administrator privileges with prompt "Say \\"hi\\""`);
  });

  it('reads back the same text through osascript', () => {
    if (process.platform !== 'darwin') {
      expect(appleScriptString('a')).toBe('"a"');
      return;
    }
    const echoed = execFileSync('osascript', ['-e', `return ${appleScriptString(awkward)}`], { encoding: 'utf8' }).replace(/\n$/, '');
    expect(echoed).toBe(awkward);
  });
});

describe('macAdminRunner', () => {
  const runner = (answer: Awaited<ReturnType<AdminProcess>>, seen: string[][] = []) =>
    macAdminRunner(async (binary, args) => {
      seen.push([binary, ...args]);
      return answer;
    });

  it('asks osascript for the admin prompt', async () => {
    const seen: string[][] = [];
    const result = await runner({ exitCode: 0, stdout: 'ok\n', stderr: '', timedOut: false }, seen)('true', 'Why', 1000, signal);
    expect(result).toEqual({ exitCode: 0, output: 'ok\n' });
    expect(seen).toEqual([['osascript', '-e', adminAppleScript('true', 'Why')]]);
  });

  it('turns a cancelled prompt into EnvironmentDeclined', async () => {
    const cancelled = runner({ exitCode: 1, stdout: '', stderr: '0:120: execution error: User canceled. (-128)\n', timedOut: false });
    await expect(cancelled('true', 'Why', 1000, signal)).rejects.toBeInstanceOf(EnvironmentDeclined);
  });

  it('reports the script exit code from the execution error', async () => {
    const failed = runner({ exitCode: 1, stdout: '', stderr: '0:200: execution error: something broke (127)\n', timedOut: false });
    expect(await failed('false', 'Why', 1000, signal)).toEqual({ exitCode: 127, output: '0:200: execution error: something broke (127)\n' });
  });

  it('turns a timeout into the timeout failure', async () => {
    const slow = runner({ exitCode: null, stdout: '', stderr: '', timedOut: true });
    const error = await slow('sleep 9', 'Why', 10, signal).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EnvironmentFailure);
    expect((error as EnvironmentFailure).code).toBe('timeout');
  });
});
