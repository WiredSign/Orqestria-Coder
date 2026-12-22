import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { runProcess } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexImageEngine, codexJobArgs, imageMime, jobPrompt, SHAPE_SIZES, type ImageJob } from '../src/images/engine.ts';
import { cleanup, scratchDir } from './helpers.ts';

let dir: string;
let jobsDir: string;
/** A CODEX_HOME of the test's own: Codex's image tool saves under its generated_images. */
let codexHome: string;

beforeEach(() => {
  dir = scratchDir();
  jobsDir = join(dir, 'jobs');
  codexHome = join(dir, 'codex-home');
});

afterEach(() => cleanup(dir));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg body')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 body')]);

type RunOptions = Parameters<typeof runProcess>[2];
type RunResult = Awaited<ReturnType<typeof runProcess>>;
type Call = { binary: string; args: string[]; options: RunOptions };

const result = (over: Partial<RunResult> = {}): RunResult => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  cancelled: false,
  durationMs: 1,
  stdout: '',
  stderr: '',
  truncated: false,
  ...over,
});

/** A fake `codex`: records each call and lets `act` answer it (and save images where Codex's image tool does). */
function fakeRun(act: (call: Call) => RunResult | Promise<RunResult> = () => result()) {
  const calls: Call[] = [];
  const run = (async (binary, args, options) => {
    const call = { binary, args, options };
    calls.push(call);
    return act(call);
  }) as typeof runProcess;
  return { run, calls };
}

const job = (over: Partial<ImageJob> = {}): ImageJob => ({ prompt: 'A red kettle on a table', shape: 'landscape', transparent: false, count: 1, references: [], ...over });

const THREAD = '01a15f21-df80-7df2-9444-0e06dae91ca8';
/** The first line of `codex exec --json`: the thread, whose id names Codex's folder for its images. */
const started = (thread = THREAD) => `${JSON.stringify({ type: 'thread.started', thread_id: thread })}\n`;
const line = (event: object) => `${JSON.stringify(event)}\n`;
const said = (text: string) => line({ type: 'item.completed', item: { id: 'item_9', type: 'agent_message', text } });
/** Codex's own folder for one thread's images. */
const threadDir = (thread = THREAD) => join(codexHome, 'generated_images', thread);
/** Codex's image tool saves these files one after another (a second apart), in its own folder for the thread. */
const codexSaves = (files: Record<string, Buffer | string>, thread = THREAD) => {
  mkdirSync(threadDir(thread), { recursive: true });
  let at = Date.now() / 1000 - 60;
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(threadDir(thread), name), bytes);
    utimesSync(join(threadDir(thread), name), at, at);
    at += 1;
  }
};
/** A Codex run that saves `files` and prints `stdout` after the thread's first line. */
const makes = (files: Record<string, Buffer | string>, over: Partial<RunResult> = {}) => () => {
  codexSaves(files);
  return result({ ...over, stdout: started() + (over.stdout ?? '') });
};
const engineWith = (run: typeof runProcess, over: Partial<ConstructorParameters<typeof CodexImageEngine>[0]> = {}) => new CodexImageEngine({ jobsDir, codexHome, run, ...over });
const deferred = () => {
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  return { done, release };
};
const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i++) await pause(5);
  expect(condition()).toBe(true);
};
/**
 * A job that must get its turn. Use it on an engine with one place: if an earlier job kept its place,
 * this one would wait forever, so it fails after a second instead.
 */
const getsItsTurn = async (engine: CodexImageEngine) => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('a later job never got its turn: an earlier job kept its place')), 1000);
  });
  try {
    return await Promise.race([engine.generate(job()), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

describe('image engine helpers', () => {
  it('reads the image type from the first bytes', () => {
    expect(imageMime(PNG)).toBe('image/png');
    expect(imageMime(JPEG)).toBe('image/jpeg');
    expect(imageMime(WEBP)).toBe('image/webp');
    expect(imageMime(Buffer.from('iVBORw0KGgoAAAANSUhEUg'))).toBeNull(); // base64 text, not yet an image
    expect(imageMime(Buffer.alloc(0))).toBeNull();
  });

  it('has the three shapes', () => {
    expect(SHAPE_SIZES).toEqual({ landscape: '1536x1024', portrait: '1024x1536', square: '1024x1024' });
  });

  it('builds an isolated, read-only codex exec with every tool but the image tool off, the prompt after "--"', () => {
    const args = codexJobArgs('/jobs/j1', ['/jobs/j1/refs/1-a.png', '/jobs/j1/refs/2-b.png'], '-i not a flag');
    expect(args).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
      '-C', '/jobs/j1', '-s', 'read-only',
      '-c', 'approval_policy="never"', '-c', 'check_for_update_on_startup=false', '-c', 'web_search="disabled"',
      '--enable', 'image_generation',
      '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'view_image', '--disable', 'apps',
      '--disable', 'memories', '--disable', 'browser_use', '--disable', 'computer_use',
      '-i', '/jobs/j1/refs/1-a.png', '-i', '/jobs/j1/refs/2-b.png',
      '--', '-i not a flag',
    ]);
  });

  it('asks for one built-in image call per image and nothing else', () => {
    const prompt = jobPrompt(job({ count: 2, shape: 'square', transparent: true }), 0);
    expect(prompt).toMatch(/built-in image/i);
    expect(prompt).toMatch(/one tool call per image/i);
    expect(prompt).toMatch(/\b2 separate images\b/);
    expect(prompt).toContain('square 1024x1024');
    expect(prompt).toMatch(/transparent/i);
    expect(prompt).toContain('A red kettle on a table');
    // Codex keeps the images itself: nothing to copy, no path, no file of its own.
    expect(prompt).not.toMatch(/copy|\.png|folder/i);
    expect(prompt).not.toMatch(/reference/i);
    expect(jobPrompt(job(), 0)).not.toMatch(/transparent/i);
    expect(jobPrompt(job(), 0)).toMatch(/\b1 image\b/);
  });

  it('tells Codex the attached images are references', () => {
    const prompt = jobPrompt(job(), 2);
    expect(prompt).toMatch(/2 reference images are attached/i);
    expect(prompt).not.toMatch(/refs\/|\.png/);
  });
});

describe('CodexImageEngine', () => {
  it("takes the images from Codex's own folder for the job's thread, in the order they were made, and removes that folder", async () => {
    const first = Buffer.concat([PNG, Buffer.from('first')]);
    const second = Buffer.concat([PNG, Buffer.from('second')]);
    // Codex names its files at random: the time they were saved decides the order.
    const { run, calls } = fakeRun(makes({ 'exec-ffff.png': first, 'exec-0000.png': second }));
    const other = join(codexHome, 'generated_images', 'another-thread');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'exec-1.png'), PNG);
    const out = await engineWith(run).generate(job({ count: 2, shape: 'portrait' }));

    expect(out.images.map((i) => i.mime)).toEqual(['image/png', 'image/png']);
    expect(out.images.map((i) => readFileSync(i.path))).toEqual([first, second]);
    expect(out.images.every((i) => i.path.startsWith(`${calls[0]!.options.cwd}/`))).toBe(true);
    expect([out.missing, out.failure]).toEqual([0, null]);
    // Codex's copy goes; another thread's folder stays.
    expect(existsSync(threadDir())).toBe(false);
    expect(readdirSync(join(codexHome, 'generated_images'))).toEqual(['another-thread']);

    expect(calls).toHaveLength(1);
    const { binary, args, options } = calls[0]!;
    expect(binary).toBe('codex');
    expect(args).toEqual(expect.arrayContaining(['exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '-s', 'read-only', '--enable', 'image_generation', '--disable', 'shell_tool']));
    expect(args[args.indexOf('-C') + 1]).toBe(options.cwd);
    expect(options.cwd.startsWith(`${jobsDir}/`)).toBe(true);
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toContain('1024x1536');
  });

  it('takes no more images than asked for, and only real image files', async () => {
    const secret = join(dir, 'secret.png');
    writeFileSync(secret, PNG);
    const { run } = fakeRun(() => {
      codexSaves({ 'a.png': 'iVBORw0KGgo base64 text, not an image', 'b.jpg': JPEG, 'c.webp': WEBP, 'd.png': PNG });
      symlinkSync(secret, join(threadDir(), 'e.png'));
      mkdirSync(join(threadDir(), 'f.png'));
      return result({ stdout: started() });
    });
    const out = await engineWith(run).generate(job({ count: 2 }));
    expect(out.images.map((i) => i.mime)).toEqual(['image/jpeg', 'image/webp']);
    expect(out.missing).toBe(0);
    expect(existsSync(threadDir())).toBe(false);
    expect(existsSync(secret)).toBe(true);
  });

  it('counts what Codex did not make as missing, and says why', async () => {
    const { run } = fakeRun(makes({ 'exec-1.png': PNG }, { stdout: said('Made one; the second was refused by the safety system.') }));
    const out = await engineWith(run).generate(job({ count: 2 }));
    expect(out.images).toHaveLength(1);
    expect([out.missing, out.failure, out.message]).toEqual([1, 'refused', 'Made one; the second was refused by the safety system.']);
  });

  it("does not follow a link in place of Codex's folder, nor a thread id that is not a plain name", async () => {
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'exec-1.png'), PNG);
    mkdirSync(join(codexHome, 'generated_images'), { recursive: true });
    symlinkSync(elsewhere, threadDir());
    const linked = await engineWith(fakeRun(() => result({ stdout: started() })).run).generate(job());
    expect([linked.images, linked.missing]).toEqual([[], 1]);
    expect(existsSync(join(elsewhere, 'exec-1.png'))).toBe(true);

    for (const thread of ['../elsewhere', '..', 'a/b', '']) {
      const out = await engineWith(fakeRun(() => result({ stdout: started(thread) })).run).generate(job());
      expect(out.images, thread).toEqual([]);
    }
    expect(readdirSync(elsewhere)).toEqual(['exec-1.png']);
  });

  it("removes Codex's folder also when the job runs out of time or fails", async () => {
    for (const over of [{ exitCode: null, signal: 'SIGTERM' as const, timedOut: true }, { exitCode: 1 }]) {
      const { run } = fakeRun(makes({ 'exec-1.png': 'half an image' }, over));
      const out = await engineWith(run).generate(job());
      expect(out.images).toEqual([]);
      expect(existsSync(threadDir())).toBe(false);
    }
  });

  it("says why no image came, with at most Codex's last message and never what a command printed", async () => {
    const command = line({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'cat ~/.ssh/id_rsa', aggregated_output: 'SECRET-OUTPUT', exit_code: 0, status: 'completed' } });
    const cases: Array<[Partial<RunResult>, string, string | null]> = [
      [{ exitCode: null, signal: 'SIGTERM', timedOut: true, stdout: command }, 'timeout', null],
      [{ exitCode: 1, stdout: command + line({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } }) }, 'limit', null],
      [{ exitCode: 1, stdout: line({ type: 'error', message: 'stream error: 429 Too Many Requests' }) }, 'limit', null],
      [{ stdout: command + said('I can\'t create that image: the request was rejected by the safety system.') }, 'refused', 'I can\'t create that image: the request was rejected by the safety system.'],
      [{ stdout: command + said('First thought.') + said('Done, SECRET-OUTPUT is all I found.') }, 'failed', 'Done, SECRET-OUTPUT is all I found.'],
      [{ exitCode: 2, stderr: 'SECRET-STDERR error' }, 'failed', null],
    ];
    for (const [over, failure, message] of cases) {
      const { run } = fakeRun(() => result({ ...over, stdout: started() + (over.stdout ?? '') }));
      const out = await engineWith(run).generate(job({ count: 2 }));
      expect([out.missing, out.failure, out.message], failure).toEqual([2, failure, message]);
      // Only the last message comes back: no command, and nothing it printed.
      const { dispose: _, ...rest } = out;
      expect(JSON.stringify(rest)).not.toMatch(/id_rsa|SECRET-STDERR/);
      if (failure !== 'failed') expect(JSON.stringify(rest)).not.toContain('SECRET-OUTPUT');
    }
    // A long message is cut short.
    const { run } = fakeRun(() => result({ stdout: started() + said('x'.repeat(5000)) }));
    const out = await engineWith(run).generate(job());
    expect(out.message!.length).toBeLessThanOrEqual(501);
    expect(out.message!.endsWith('…')).toBe(true);
  });

  it("finds Codex's folder under CODEX_HOME, and under ~/.codex without it", async () => {
    const saved = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = codexHome;
      const { run } = fakeRun(makes({ 'exec-1.png': PNG }));
      expect((await new CodexImageEngine({ jobsDir, run }).generate(job())).images).toHaveLength(1);
      delete process.env.CODEX_HOME;
      const home = new CodexImageEngine({ jobsDir, run: fakeRun().run });
      expect((home as unknown as { codexHome: string }).codexHome).toBe(join(homedir(), '.codex'));
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
    }
  });

  it('copies references into the job folder and attaches them', async () => {
    const a = join(dir, 'logo.png');
    const b = join(dir, 'photo.jpg');
    writeFileSync(a, PNG);
    writeFileSync(b, JPEG);
    const { run, calls } = fakeRun();
    await engineWith(run).generate(job({ references: [a, b] }));

    const { args, options } = calls[0]!;
    const attached = args.flatMap((arg, i) => (args[i - 1] === '-i' ? [arg] : []));
    expect(attached).toHaveLength(2);
    for (const copy of attached) {
      expect(copy.startsWith(`${options.cwd}/refs/`)).toBe(true);
      expect(args.indexOf(copy)).toBeLessThan(args.indexOf('--'));
    }
    expect(attached[0]!.endsWith('logo.png')).toBe(true);
    expect(attached[1]!.endsWith('photo.jpg')).toBe(true);
    expect(args.at(-1)).toMatch(/2 reference images are attached/i);
  });

  it('keeps a prompt with quotes, newlines and accents as one argument', async () => {
    const text = 'Árvíztűrő "tükör"\nfúrógép';
    const { run, calls } = fakeRun();
    await engineWith(run).generate(job({ prompt: text }));
    const last = calls[0]!.args.at(-1)!;
    expect(last).toContain(text);
    expect(calls[0]!.args.filter((arg) => arg.includes('fúrógép'))).toEqual([last]);
  });

  it('runs at most two jobs at once', async () => {
    const gates = [deferred(), deferred(), deferred()];
    let started = 0;
    let inFlight = 0;
    let peak = 0;
    const { run } = fakeRun(async () => {
      const gate = gates[started++]!;
      peak = Math.max(peak, ++inFlight);
      await gate.done;
      inFlight--;
      return result();
    });
    const engine = engineWith(run);
    const jobs = [engine.generate(job()), engine.generate(job()), engine.generate(job())];

    await until(() => started === 2);
    await pause(); // time for a third to start, were it let in
    expect(started).toBe(2);
    gates[0]!.release();
    await until(() => started === 3);
    gates[1]!.release();
    gates[2]!.release();
    await Promise.all(jobs);
    expect(peak).toBe(2);
  });

  it('stops a job past its time limit', async () => {
    const { run, calls } = fakeRun(() => result({ exitCode: null, signal: 'SIGTERM', timedOut: true }));
    const out = await engineWith(run, { timeoutMs: 50 }).generate(job({ count: 3 }));
    expect(calls[0]!.options.timeoutMs).toBe(50);
    expect(out.images).toEqual([]);
    expect([out.missing, out.failure]).toEqual([3, 'timeout']);
  });

  it('gives Codex five minutes by default and passes the caller\'s signal on', async () => {
    const { run, calls } = fakeRun();
    const controller = new AbortController();
    await engineWith(run).generate(job({ signal: controller.signal }));
    expect(calls[0]!.options.timeoutMs).toBe(300_000);
    expect(calls[0]!.options.signal).toBe(controller.signal);
  });

  it('does not start a job that was cancelled while it waited its turn', async () => {
    const hold = deferred();
    const { run, calls } = fakeRun(() => hold.done.then(() => result()));
    const engine = engineWith(run, { concurrency: 1 });
    const first = engine.generate(job());
    await until(() => calls.length === 1);
    const controller = new AbortController();
    const queued = engine.generate(job({ count: 2, signal: controller.signal }));
    controller.abort();
    const out = await queued;
    expect(out).toMatchObject({ images: [], missing: 2, failure: 'failed', message: null });
    await out.dispose();
    hold.release();
    await first;
    expect(calls).toHaveLength(1);
    // the cancelled waiter left the line: the place goes back to the pool, not to a dead waiter
    await getsItsTurn(engine);
    expect(calls).toHaveLength(2);
  });

  it('cleans its folder and sweeps old ones', async () => {
    const { run, calls } = fakeRun(makes({ 'exec-1.png': PNG }));
    const engine = engineWith(run);
    const out = await engine.generate(job());
    const jobDir = calls[0]!.options.cwd;
    expect(existsSync(jobDir)).toBe(true);
    await out.dispose();
    expect(existsSync(jobDir)).toBe(false);
    await out.dispose(); // twice is fine

    const stale = join(jobsDir, 'left-by-an-earlier-process');
    mkdirSync(join(stale, 'refs'), { recursive: true });
    writeFileSync(join(stale, 'image-1.png'), PNG);
    await engine.sweep(0);
    expect(existsSync(stale)).toBe(false);
    expect(readdirSync(jobsDir)).toEqual([]);
  });

  it('sweeps by age and leaves the folder of a job still in use', async () => {
    const { run } = fakeRun(makes({ 'exec-1.png': PNG }));
    const engine = engineWith(run);
    const out = await engine.generate(job());
    const fresh = join(jobsDir, 'fresh');
    mkdirSync(fresh, { recursive: true });

    await engine.sweep(60_000); // nothing is a minute old
    expect(readdirSync(jobsDir)).toHaveLength(2);
    await engine.sweep(0); // the earlier process's leftovers go; this process's finished job stays until disposed
    expect(readdirSync(jobsDir)).toEqual([out.images[0]!.path.split('/').at(-2)]);
    await out.dispose();
    expect(readdirSync(jobsDir)).toEqual([]);
  });

  it('sweeps without a jobs folder', async () => {
    await expect(new CodexImageEngine({ jobsDir: join(dir, 'never-made'), codexHome }).sweep()).resolves.toBeUndefined();
  });

  it('cleans up and throws when a reference cannot be copied', async () => {
    const { run, calls } = fakeRun();
    const engine = engineWith(run, { concurrency: 1 });
    await expect(engine.generate(job({ references: [join(dir, 'gone.png')] }))).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(readdirSync(jobsDir)).toEqual([]);
    await getsItsTurn(engine); // its place was given back
    expect(calls).toHaveLength(1);
  });

  it('cleans up, throws and gives its place back when the run itself fails', async () => {
    let failing = true;
    const { run, calls } = fakeRun(() => {
      if (failing) throw new Error('spawn failed');
      return result();
    });
    const engine = engineWith(run, { concurrency: 1 });
    await expect(engine.generate(job())).rejects.toThrow('spawn failed');
    expect(readdirSync(jobsDir)).toEqual([]);
    failing = false;
    await getsItsTurn(engine);
    expect(calls).toHaveLength(2);
  });

  it('gives its place back when a job runs out of time', async () => {
    let timedOut = true;
    const { run, calls } = fakeRun(() => (timedOut ? result({ exitCode: null, signal: 'SIGTERM', timedOut: true }) : result()));
    const engine = engineWith(run, { concurrency: 1, timeoutMs: 50 });
    const first = await engine.generate(job());
    expect(first.failure).toBe('timeout');
    timedOut = false;
    await getsItsTurn(engine);
    expect(calls).toHaveLength(2);
  });
});
