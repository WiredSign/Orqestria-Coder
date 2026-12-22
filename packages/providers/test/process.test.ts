import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { groupAlive, processStartTime, runProcess } from '../src/process.ts';
import { RunClock } from '../src/runClock.ts';
import { writeFakeCli } from './fakeCli.ts';

/**
 * A parent that starts a long-lived grandchild and then idles, like an agent CLI with helpers. On
 * Windows the grandchild is detached: libuv puts a child that is not into a job object that dies
 * with its parent, which would stop it even if a cancel ended the parent alone. Detached, it keeps
 * only its parent link, which is what `taskkill /T` follows.
 */
const TREE = `
const { spawn } = require('node:child_process');
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
console.log('grandchild ' + grandchild.pid);
setInterval(() => {}, 1000);
`;

/**
 * A CLI that starts a long-lived helper sharing its stdout and stderr and then exits at once, like a
 * shell that backgrounded a dev server. On Windows libuv puts a helper that is not detached into a
 * job object that dies with its parent, so there the helper is detached to outlive the CLI.
 */
const ORPHAN = `
const { spawn } = require('node:child_process');
// The helper's working folder is not the test's, which could not be removed while it runs.
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: process.platform === 'win32', cwd: require('node:os').tmpdir() });
grandchild.unref();
console.log('grandchild ' + grandchild.pid);
`;

/**
 * Helpers that outlive the run under test (meant to, or because a stop failed), so they are stopped
 * here, by pid, on every platform. A pid goes in only while its process is known to be alive: a process
 * seen gone is never signalled, because Windows reuses pids quickly and it could be another program's.
 */
const survivors: number[] = [];
const grandchildPid = (line: string) => Number(/^grandchild (\d+)$/.exec(line.trim())?.[1] ?? 0);

/** As ORPHAN, but the helper leaves the CLI's process group on every platform (a daemon), so no group stop reaches it. */
const DETACHED_ORPHAN = ORPHAN.replace("detached: process.platform === 'win32'", 'detached: true');

const ORPHAN_TIMEOUT_MS = 3000;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Polls until the process is gone, so a slow machine does not turn a late exit into a failure. */
async function gone(pid: number, withinMs = 5000): Promise<boolean> {
  for (const end = Date.now() + withinMs; Date.now() < end && alive(pid);) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
}

/**
 * `gone(pid)` for a process that should be gone after a run. One that is still there is left for
 * afterEach to stop; one that is gone is never touched again.
 */
async function goneOrKept(pid: number, withinMs = 5000): Promise<boolean> {
  if (!pid) return false;
  const exited = await gone(pid, withinMs);
  if (!exited && !survivors.includes(pid)) survivors.push(pid);
  return exited;
}

let tmp: string;
let tree: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'orq-process-'));
  // The tree is started the way an installed CLI is: through the launcher this platform would have.
  tree = join(writeFakeCli(tmp, 'orq-tree', TREE), 'orq-tree');
});
afterEach(async () => {
  const stopped = survivors.splice(0);
  for (const pid of stopped) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
  // On Windows a process is still there for a moment after it is killed, and a folder that is a live
  // process's working directory cannot be removed.
  for (const pid of stopped) await gone(pid);
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('runProcess', () => {
  it('passes arguments verbatim without a shell', async () => {
    const payload = '`touch /tmp/x` $(id) ; echo pwned "quoted" \\';
    const result = await runProcess(process.execPath, ['-e', 'console.log(process.argv[1])', payload], { cwd: process.cwd(), timeoutMs: 10_000 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(payload);
  });

  it('passes input on stdin', async () => {
    const result = await runProcess(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
      cwd: process.cwd(),
      timeoutMs: 10_000,
      input: 'abc',
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('abc');
  });

  it('writes the input once and closes stdin, also when it is empty or has non-ASCII text', async () => {
    const script = 'let n = 0; process.stdin.on("data", (c) => { n += 1; process.stdout.write(c); }); process.stdin.on("end", () => process.stdout.write("|end:" + n))';
    const text = await runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 10_000, input: 'héllo\nwörld' });
    expect(text.stdout).toBe('héllo\nwörld|end:1');
    const empty = await runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 10_000, input: '' });
    expect(empty.exitCode).toBe(0);
    expect(empty.stdout).toBe('|end:0');
  });

  it('does not fail when the child exits without reading its input', async () => {
    const result = await runProcess(process.execPath, ['-e', 'process.exit(3)'], { cwd: process.cwd(), timeoutMs: 10_000, input: 'x'.repeat(1_000_000) });
    expect(result.exitCode).toBe(3);
  });

  it('gives a child no input by default: stdin is closed', async () => {
    const result = await runProcess(process.execPath, ['-e', 'process.stdin.on("data", (c) => process.stdout.write(c)); process.stdin.on("end", () => process.stdout.write("eof"))'], {
      cwd: process.cwd(),
      timeoutMs: 10_000,
    });
    expect(result.stdout).toBe('eof');
  });

  it('streams stderr lines to onStderrLine', async () => {
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const script = 'console.log("out1");console.error("err1");console.error("err2");process.stderr.write("partial")';
    const result = await runProcess(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      timeoutMs: 10_000,
      onStdoutLine: (line) => stdoutLines.push(line),
      onStderrLine: (line) => stderrLines.push(line),
    });
    expect(result.exitCode).toBe(0);
    // Same splitting as onStdoutLine: whole lines as they arrive, a trailing partial line flushed at close.
    expect(stdoutLines).toEqual(['out1']);
    expect(stderrLines).toEqual(['err1', 'err2', 'partial']);
    expect(result.stderr).toBe('err1\nerr2\npartial');
  });

  it('cancels the whole process tree', async () => {
    const controller = new AbortController();
    let grandchild = 0;
    const run = runProcess(tree, [], {
      cwd: tmp,
      timeoutMs: 20_000,
      killGraceMs: 500,
      signal: controller.signal,
      onStdoutLine: (line) => {
        grandchild = grandchildPid(line) || grandchild;
        if (grandchild) controller.abort();
      },
    });
    const result = await run;
    const treeGone = await goneOrKept(grandchild);
    expect(result.cancelled).toBe(true);
    expect(grandchild).toBeGreaterThan(0);
    expect(treeGone).toBe(true);
    expect(survivors).not.toContain(grandchild);
    expect(groupAlive(result.pgid!)).toBe(false);
  }, 20_000);

  it('times out and kills the tree', async () => {
    let grandchild = 0;
    const result = await runProcess(tree, [], {
      cwd: tmp,
      // Long enough for the fake to start its grandchild and print its pid, even on a slow runner.
      timeoutMs: 3000,
      killGraceMs: 200,
      onStdoutLine: (line) => {
        grandchild = grandchildPid(line) || grandchild;
      },
    });
    const treeGone = await goneOrKept(grandchild);
    expect(result.timedOut).toBe(true);
    expect(grandchild).toBeGreaterThan(0);
    expect(treeGone).toBe(true);
    expect(survivors).not.toContain(grandchild);
    expect(groupAlive(result.pgid!)).toBe(false);
  }, 20_000);

  it('ends a timed-out run whose helper outlives the CLI and keeps its pipes open', async () => {
    // On Windows no stop can reach a helper whose parent has exited, and `close` waits for its pipes.
    const orphan = join(writeFakeCli(tmp, 'orq-orphan', ORPHAN), 'orq-orphan');
    let grandchild = 0;
    const result = await runProcess(orphan, [], {
      cwd: tmp,
      // Long enough for the fake (a shim and two node starts) to print its helper's pid and exit,
      // even on a slow runner. `timedOut` then proves the helper still held the pipes at that point.
      timeoutMs: ORPHAN_TIMEOUT_MS,
      killGraceMs: 200,
      onStdoutLine: (line) => {
        grandchild = grandchildPid(line) || grandchild;
      },
    });
    // The helper never exits by itself. On Windows nothing reaches it, so it is still there and afterEach stops it;
    // on POSIX the kill of the CLI's group ends it, and a pid that is gone is not signalled again.
    await goneOrKept(grandchild, 500);
    expect(grandchild).toBeGreaterThan(0);
    expect(result.timedOut).toBe(true);
    // Ended by the timeout and the pipe cut, not by waiting for the helper (which never ends).
    expect(result.durationMs).toBeLessThan(ORPHAN_TIMEOUT_MS + 2000);
  }, 20_000);

  it('ends a timed-out run whose helper left the process group and keeps the pipes open', async () => {
    const daemon = join(writeFakeCli(tmp, 'orq-daemon', DETACHED_ORPHAN), 'orq-daemon');
    let grandchild = 0;
    const result = await runProcess(daemon, [], {
      cwd: tmp, timeoutMs: ORPHAN_TIMEOUT_MS, killGraceMs: 200,
      onStdoutLine: (line) => { grandchild = grandchildPid(line) || grandchild; },
    });
    await goneOrKept(grandchild, 100);
    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(ORPHAN_TIMEOUT_MS + 2000);
  }, 20_000);

  it('passes every line on past the output bound, each once', async () => {
    const script = 'for (let i = 0; i < 6000; i++) process.stdout.write(`line ${i}\\n`); setTimeout(() => {}, 300);';
    const lines: string[] = [];
    const result = await runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 10_000, maxBytes: 1000, keepEnd: true, onStdoutLine: (line) => lines.push(line) });
    expect(result.truncated).toBe(true);
    expect(lines).toEqual(Array.from({ length: 6000 }, (_, i) => `line ${i}`));
  });

  it('keeps multi-byte characters split across output chunks intact', async () => {
    const text = 'árvíztűrő tükörfúrógép ✓ 😀 Straße';
    // The script is plain ASCII (the bytes as numbers), so it reaches node the same on every platform.
    const bytes = Buffer.from(`${text}\n`, 'utf8');
    // The first write ends after the first byte of "á", the middle of a character; the rest follows later.
    const cut = 1;
    expect(bytes[cut - 1]! & 0xc0).toBe(0xc0);
    const script = `
const bytes = Buffer.from([${[...bytes].join(',')}]);
process.stdout.write(bytes.subarray(0, ${cut}));
process.stderr.write(bytes.subarray(0, ${cut}));
setTimeout(() => {
  process.stdout.write(bytes.subarray(${cut}));
  process.stderr.write(bytes.subarray(${cut}));
}, 50);
`;
    const lines: string[] = [];
    const result = await runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 10_000, onStdoutLine: (line) => lines.push(line) });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${text}\n`);
    expect(result.stderr).toBe(`${text}\n`);
    expect(lines).toEqual([text]);
    expect(result.stdout).not.toContain('\uFFFD');
    expect(result.stderr).not.toContain('\uFFFD');
  });

  it('reports an incomplete character at the very end of the output once', async () => {
    // 0xC3 starts a two-byte character that never arrives.
    const script = `
process.stdout.write(Buffer.from([0x61, 0xc3]));
process.stderr.write(Buffer.from([0x62, 0xc3]));
`;
    const lines: string[] = [];
    const result = await runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 10_000, onStdoutLine: (line) => lines.push(line) });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('a\uFFFD');
    expect(result.stderr).toBe('b\uFFFD');
    expect(lines).toEqual(['a\uFFFD']);
  });

  // Spine Part D, the silence watch: a CLI that says nothing for silenceMs has hung; it ends long before its frame.
  it('ends a run that says nothing for silenceMs as stalled, and kills its group', async () => {
    const result = await runProcess(process.execPath, ['-e', TREE], { cwd: process.cwd(), timeoutMs: 30_000, silenceMs: 600, killGraceMs: 200 });
    expect(result).toMatchObject({ stalled: true, timedOut: true });
    expect(result.durationMs).toBeLessThan(5_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(groupAlive(result.pgid!)).toBe(false);
  });

  it('keeps a run going while it keeps writing, and does not count a held clock as silence', async () => {
    const talking = await runProcess(process.execPath, ['-e', 'let n = 0; const t = setInterval(() => { console.log(n); if (++n === 8) { clearInterval(t); } }, 150)'], { cwd: process.cwd(), timeoutMs: 30_000, silenceMs: 500 });
    expect(talking).toMatchObject({ exitCode: 0, timedOut: false });
    expect(talking.stalled).toBeFalsy();
    const clock = new RunClock();
    const release = clock.hold();
    setTimeout(release, 900);
    const held = await runProcess(process.execPath, ['-e', 'setTimeout(() => console.log("done"), 1100)'], { cwd: process.cwd(), timeoutMs: 30_000, silenceMs: 600, clock });
    expect(held).toMatchObject({ exitCode: 0, timedOut: false });
  });

  // Not on Windows: there a finished CLI's id may already belong to another program, so nothing is stopped after it exits.
  it.skipIf(process.platform === 'win32')('stops background helpers before returning a successful CLI run when requested', async () => {
    const result = await runProcess(process.execPath, ['-e', `
      const {spawn}=require('node:child_process');
      const helper=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      console.log(helper.pid);helper.unref();
    `], { cwd: process.cwd(), timeoutMs: 10_000, killGraceMs: 200, cleanupGroupOnExit: true });
    expect(result.exitCode).toBe(0);
    expect(alive(Number(result.stdout.trim()))).toBe(false);
    expect(groupAlive(result.pgid!)).toBe(false);
  });

  it('bounds captured output', async () => {
    const result = await runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(100000))'], { cwd: process.cwd(), timeoutMs: 10_000, maxBytes: 1000 });
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(65536 + 1000);
  });

  it('keeps the end of the output past the bound when asked: an agent CLI writes its result last', async () => {
    // A run that reads pictures or PDFs writes megabytes of base64 into its stream. Everything after the bound was
    // dropped, the final result event with it, and the run "succeeded" with whatever its first message said.
    const script = 'process.stdout.write("x".repeat(50000) + "\\n"); process.stdout.write("y".repeat(50000) + "\\n"); process.stdout.write(JSON.stringify({ type: "result", result: "the answer" }) + "\\n");';
    const result = await runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 10_000, maxBytes: 1000, keepEnd: true });
    expect(result.truncated).toBe(true);
    expect(result.stdout.split('\n').filter(Boolean).at(-1)).toBe('{"type":"result","result":"the answer"}');
    // One pipe chunk may pass the bound; then only the stream's end is kept, on a line of its own.
    expect(result.stdout.length).toBeLessThanOrEqual(65536 + 1 + 2 * 1000);
    // Without it the kept output stays the beginning only: Git's bounded pages read it as a whole prefix.
    const head = await runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 10_000, maxBytes: 1000 });
    expect(head.truncated).toBe(true);
    expect(head.stdout).not.toContain('the answer');
  });

  it('a held clock stops the timeout', async () => {
    const clock = new RunClock();
    const release = clock.hold();
    const started = Date.now();
    setTimeout(release, 1500);
    const result = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: process.cwd(), timeoutMs: 500, killGraceMs: 200, clock });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });

  it('a process that ends while the clock is held has not timed out', async () => {
    const clock = new RunClock();
    clock.hold();
    const result = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { cwd: process.cwd(), timeoutMs: 300, clock });
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
  });

  it('time before a hold still counts', async () => {
    const clock = new RunClock();
    const started = Date.now();
    setTimeout(() => clock.hold()(), 300);
    const result = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: process.cwd(), timeoutMs: 600, killGraceMs: 200, clock });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('processStartTime', () => {
  // Crash recovery's tests replace this lookup (on Windows it starts PowerShell, whose cold start on a
  // loaded runner can outlast its 10 s limit), so this is where the real one is covered. A call that
  // timed out is repeated here, when PowerShell is warm; the product does not retry, because recovery
  // blocks the server's start.
  it('reads when a running process started from the OS', () => {
    const expected = Date.now() - process.uptime() * 1000;
    let started: Date | null = null;
    for (let attempt = 0; attempt < 3 && !started; attempt++) started = processStartTime(process.pid);
    expect(started).not.toBeNull();
    expect(Math.abs(started!.getTime() - expected)).toBeLessThan(15_000);
  }, 45_000);
});
