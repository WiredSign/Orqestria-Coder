import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { groupAlive, processStartTime, runProcess, signalGroup, stopGroup, taskkillArgs, windowsPowerShellEnv } from '../src/process.ts';

// The Windows branches of the stop functions, run on any machine: the child-process call is
// replaced, so nothing is started and the commands Orqestria would run can be read back. The real
// thing runs on the Windows CI job (the process tree tests in process.test.ts).
const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:child_process')>()), execFileSync: exec }));

const gone = () => Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });

/** Helpers the fakes below start; taskkill is replaced here, so nothing else stops them. */
const helpers: number[] = [];

beforeEach(() => {
  exec.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const pid of helpers.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
});

describe('stopping a process tree on Windows', () => {
  it('runs taskkill /T /F for a polite and a hard stop alike', () => {
    const kill = vi.spyOn(process, 'kill');
    signalGroup(4242, 'SIGTERM', 'win32');
    signalGroup(4242, 'SIGKILL', 'win32');
    expect(exec).toHaveBeenCalledTimes(2);
    for (const [file, args, options] of exec.mock.calls) {
      // The system's own taskkill, never one found through the working folder.
      expect(file).toMatch(/^[A-Za-z]:\\.*\\System32\\taskkill\.exe$/);
      expect(args).toStrictEqual(['/PID', '4242', '/T', '/F']);
      expect(options).toMatchObject({ windowsHide: true, stdio: 'ignore' });
      expect(options.timeout).toBeGreaterThan(0);
    }
    // No negative pid: Windows has no process groups.
    expect(kill).not.toHaveBeenCalled();
  });

  it('does not mind a process that is already gone', () => {
    exec.mockImplementation(() => {
      throw new Error('ERROR: The process "4242" not found.');
    });
    expect(() => signalGroup(4242, 'SIGTERM', 'win32')).not.toThrow();
  });

  it('asks about the root process, where POSIX asks about the group', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    expect(groupAlive(4242, 'win32')).toBe(true);
    expect(kill).toHaveBeenLastCalledWith(4242, 0);
    expect(groupAlive(4242, 'darwin')).toBe(true);
    expect(kill).toHaveBeenLastCalledWith(-4242, 0);
    kill.mockImplementation(() => {
      throw gone();
    });
    expect(groupAlive(4242, 'win32')).toBe(false);
  });

  it('stops in one step when the first stop already forces', async () => {
    let running = true;
    vi.spyOn(process, 'kill').mockImplementation(() => {
      if (!running) throw gone();
      return true;
    });
    exec.mockImplementation(() => {
      running = false;
    });
    expect(await stopGroup(4242, 1000, 'win32')).toBe(true);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('runs nothing for a process that is not there', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw gone();
    });
    expect(await stopGroup(4242, 1000, 'win32')).toBe(true);
    expect(exec).not.toHaveBeenCalled();
  });

  it('stops again after the grace period and reports a process that survives', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    expect(await stopGroup(4242, 150, 'win32')).toBe(false);
    expect(exec).toHaveBeenCalledTimes(2);
  });
});

describe('reading a start time on Windows', () => {
  it('asks PowerShell without a profile or a window', () => {
    exec.mockReturnValue('2026-10-19T08:30:15.1234567Z\r\n');
    expect(processStartTime(4242, 'win32')).toStrictEqual(new Date('2026-10-19T08:30:15.123Z'));
    const [file, args, options] = exec.mock.calls[0]!;
    expect(file).toMatch(/^[A-Za-z]:\\.*\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    expect(args).toStrictEqual(['-NoProfile', '-NonInteractive', '-Command', "(Get-Process -Id 4242).StartTime.ToUniversalTime().ToString('o')"]);
    expect(options).toMatchObject({ windowsHide: true, encoding: 'utf8' });
    expect(options.timeout).toBeGreaterThan(0);
  });

  it('gives null when PowerShell fails or prints something else', () => {
    exec.mockImplementation(() => {
      throw new Error('Cannot find a process with the process identifier 4242.');
    });
    expect(processStartTime(4242, 'win32')).toBeNull();
    exec.mockReset();
    exec.mockReturnValue('not a date');
    expect(processStartTime(4242, 'win32')).toBeNull();
  });

  it('starts Windows PowerShell without PowerShell 7\'s module path, and with the rest of the environment', () => {
    vi.stubEnv('PSModulePath', 'C:\\Program Files\\PowerShell\\7\\Modules');
    vi.stubEnv('ORQ_TEST_KEPT', 'kept');
    exec.mockReturnValue('2026-10-19T08:30:15Z\r\n');
    expect(processStartTime(4242, 'win32')).toStrictEqual(new Date('2026-10-19T08:30:15Z'));
    const env = exec.mock.calls[0]![2].env as NodeJS.ProcessEnv;
    expect(Object.keys(env).filter((key) => key.toUpperCase() === 'PSMODULEPATH')).toEqual([]);
    expect(env.ORQ_TEST_KEPT).toBe('kept');
    // The server's own environment keeps it.
    expect(process.env.PSModulePath).toBe('C:\\Program Files\\PowerShell\\7\\Modules');
  });

  it('puts only a whole positive number into the command', () => {
    for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(processStartTime(pid, 'win32')).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('running a program on Windows', () => {
  // Real node processes, started the Windows way (own process, no group) with only taskkill replaced.
  // The helper runs in the fake's own node, where `process.platform` is the real one: on Windows
  // libuv puts a helper that is not detached into a job object that dies with its parent, so it is
  // detached there to outlive the CLI, as a helper started by other means would.
  const START_HELPER = (stdio: string) => `
    const { spawn } = require('node:child_process');
    const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: '${stdio}', detached: process.platform === 'win32' });
    helper.unref();
    console.log('helper ' + helper.pid);
  `;
  const run = (script: string, options: { grace: number; stopWhenSeen: boolean; onHelper?: () => void }) => {
    const controller = new AbortController();
    return runProcess(process.execPath, ['-e', script], {
      cwd: tmpdir(),
      timeoutMs: 30_000,
      killGraceMs: options.grace,
      platform: 'win32',
      signal: controller.signal,
      onStdoutLine: (line) => {
        const pid = Number(/^helper (\d+)$/.exec(line.trim())?.[1] ?? 0);
        if (!pid) return;
        helpers.push(pid);
        if (options.stopWhenSeen) controller.abort();
        else setTimeout(() => controller.abort(), 500);
      },
    });
  };

  it('runs no taskkill once the CLI has exited, and still ends the run', async () => {
    // The CLI exits at once; its helper keeps stdout open, so `close` would never come. taskkill has
    // no root left to start from, and the root's id may belong to another program by now.
    const result = await run(START_HELPER('inherit'), { grace: 200, stopWhenSeen: false });
    expect(result.cancelled).toBe(true);
    expect(result.durationMs).toBeLessThan(5000);
    expect(exec).not.toHaveBeenCalled();
  }, 15_000);

  it('stops the live CLI once, and runs no taskkill after it has exited', async () => {
    // The CLI outlives the cancel by 300 ms and then exits; taskkill (replaced here) does not stop
    // it. Neither the kill timer nor the end of the run may run taskkill on the finished process.
    const script = `${START_HELPER('inherit')} setTimeout(() => {}, 300);`;
    const result = await run(script, { grace: 1000, stopWhenSeen: true });
    expect(result.cancelled).toBe(true);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]![1]).toStrictEqual(taskkillArgs(result.pgid!));
  }, 15_000);

  it('runs taskkill once for a CLI that taskkill stops', async () => {
    exec.mockImplementation((_file: string, args: string[]) => {
      process.kill(Number(args[1]), 'SIGKILL');
    });
    const script = `${START_HELPER('ignore')} setInterval(() => {}, 1000);`;
    const result = await run(script, { grace: 1000, stopWhenSeen: true });
    expect(result.cancelled).toBe(true);
    expect(exec).toHaveBeenCalledTimes(1);
  }, 15_000);
});

describe('the environment of Windows PowerShell', () => {
  it('is a copy without PSModulePath in any casing, the rest kept', () => {
    const env: NodeJS.ProcessEnv = { PSModulePath: 'C:\\pwsh\\7', PSMODULEPATH: 'C:\\a', psmodulepath: 'C:\\b', Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' };
    expect(windowsPowerShellEnv(env)).toStrictEqual({ Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' });
    // The environment it was made from is not changed.
    expect(Object.keys(env)).toEqual(['PSModulePath', 'PSMODULEPATH', 'psmodulepath', 'Path', 'SystemRoot']);
  });

  it('is an equal copy when there is no PSModulePath', () => {
    const env: NodeJS.ProcessEnv = { Path: 'C:\\Windows' };
    const copy = windowsPowerShellEnv(env);
    expect(copy).toStrictEqual(env);
    expect(copy).not.toBe(env);
  });
});
