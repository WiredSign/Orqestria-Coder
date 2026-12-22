/**
 * The image engine: makes pictures through the person's ChatGPT plan, no API key. Each job is one
 * isolated `codex exec` in a folder of its own that asks Codex's built-in image tool for every image.
 * The tool saves each one in Codex's own folder for the job's thread ($CODEX_HOME/generated_images/
 * <thread id>); the engine takes them from there into the job folder, counts what really arrived (by
 * the file's first bytes, never its name) and removes Codex's copy. Codex runs read-only with every
 * tool but the image tool off: no shell, no file viewer, no connectors, so a brief cannot make it
 * read anything, and what comes back of a failed job is only why it failed and Codex's last words.
 * The caller stores the images, then calls `dispose()`. Nothing here is macOS-only: Windows reaches
 * it through WSL.
 *
 * The prompt is model input, so it stays English like every prompt in Orqestria.
 */
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { m } from '@orqestria/i18n';
import { classifyText, parseJsonLines, runProcess } from '@orqestria/providers';
import { SHAPE_SIZES, type ImageShape } from './tools.ts';

// The shapes are the tools' too (tools.ts), which the Antigravity bridge loads without this module.
export { SHAPE_SIZES, type ImageShape };

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface ImageJob {
  prompt: string;
  shape: ImageShape;
  /** A genuinely transparent background (alpha channel kept). */
  transparent: boolean;
  count: number;
  /** Local image files Codex looks at first, to keep the same people, products and style. */
  references: string[];
  signal?: AbortSignal;
}

/** Why images are missing: ChatGPT refused the brief, Codex's limit is reached, the job ran out of time, or anything else. */
export type ImageFailure = 'refused' | 'limit' | 'timeout' | 'failed';

export interface ImageJobResult {
  /** The images Codex really made, in the order it made them, with the type read from their bytes. */
  images: { path: string; mime: ImageMime }[];
  /** Images asked for that did not arrive. */
  missing: number;
  /** Why images are missing; null when none is. */
  failure: ImageFailure | null;
  /**
   * Codex's last message in the job, cut short; null when it wrote none. Never what a command printed.
   * Model output in its own words, not a translated text.
   */
  message: string | null;
  /** Removes the job folder, the images included. Call it once the images are stored. */
  dispose(): Promise<void>;
}

export interface ImageEngine {
  generate(job: ImageJob): Promise<ImageJobResult>;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXTENSION: Record<ImageMime, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

/** The image type from the first bytes; null for anything else (Codex may still be writing base64 text). */
export function imageMime(bytes: Buffer): ImageMime | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * The argv of the job. `--ignore-user-config` keeps the person's MCP servers and plugins out (auth
 * still comes from CODEX_HOME). The sandbox is read-only and every tool but the image tool is off:
 * the shell, the file viewer (the references come along with `-i`), the person's ChatGPT connectors,
 * memories, browser and screen, and web search. `--` sits right before the prompt because `-i` takes
 * several files and would otherwise read the prompt as one more.
 */
export function codexJobArgs(jobDir: string, references: string[], prompt: string): string[] {
  return [
    'exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
    '-C', jobDir, '-s', 'read-only',
    '-c', 'approval_policy="never"', '-c', 'check_for_update_on_startup=false', '-c', 'web_search="disabled"',
    '--enable', 'image_generation',
    ...['shell_tool', 'unified_exec', 'view_image', 'apps', 'memories', 'browser_use', 'computer_use'].flatMap((feature) => ['--disable', feature]),
    ...references.flatMap((reference) => ['-i', reference]),
    '--', prompt,
  ];
}

/** What Codex is told: only to make the images, one image tool call each. Codex keeps them itself. */
export function jobPrompt(job: ImageJob, references: number): string {
  const n = job.count;
  const transparent = job.transparent ? ', genuinely transparent background (keep the alpha channel)' : ''; // i18n-ignore: model input
  const lines = [
    `Use the built-in image generation tool (image_gen) to create ${n === 1 ? '1 image' : `${n} separate images`}. Call it once per image: one tool call per image, never several images in one call. Do nothing else: use no other tool and write no code. When the images are made, say so in one short sentence.`, // i18n-ignore: model input
  ];
  if (references) {
    lines.push(`${references === 1 ? '1 reference image is attached' : `${references} reference images are attached`}: keep the same people, products and style unless the brief says otherwise.`); // i18n-ignore: model input
  }
  lines.push(`Brief${n > 1 ? ' for every image, each one its own take on it' : ''}:\n${job.prompt}`); // i18n-ignore: model input
  lines.push(`Size of ${n > 1 ? 'each image' : 'the image'}: ${job.shape} ${SHAPE_SIZES[job.shape]}${transparent}`); // i18n-ignore: model input
  return lines.join('\n\n');
}

/** How much of Codex's last message a failed job passes on. */
const MESSAGE_CHARS = 500;
/** A thread id names a folder of Codex's: only a plain name is one (a UUID). */
const THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** What Codex says when ChatGPT will not make an image. */
const REFUSED = /safety system|content polic|moderation|refus|rejected|not allowed|can(?:no|')t (?:create|generate|make|help)/i;

type Ran = Awaited<ReturnType<typeof runProcess>>;

/** What the job's events say: its thread, Codex's last message, and the errors it reported (never a command's output). */
function readEvents(stdout: string): { thread: string | null; message: string | null; errors: string } {
  let thread: string | null = null;
  let message: string | null = null;
  const errors: string[] = [];
  for (const { raw } of parseJsonLines(stdout)) {
    if (typeof raw !== 'object' || raw === null) continue;
    const event = raw as { type?: unknown; thread_id?: unknown; message?: unknown; error?: { message?: unknown }; item?: { type?: unknown; text?: unknown; message?: unknown } };
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') thread ??= event.thread_id;
    else if (event.type === 'error' && typeof event.message === 'string') errors.push(event.message);
    else if (event.type === 'turn.failed' && typeof event.error?.message === 'string') errors.push(event.error.message);
    else if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') message = event.item.text.trim() || message;
    else if (event.type === 'item.completed' && event.item?.type === 'error' && typeof event.item.message === 'string') errors.push(event.item.message);
  }
  if (message && message.length > MESSAGE_CHARS) message = `${message.slice(0, MESSAGE_CHARS)}…`;
  return { thread: thread && THREAD_ID.test(thread) ? thread : null, message, errors: errors.join('\n') };
}

/** Why a job brought back fewer images than asked for, from what Codex reported and said. */
function failureOf(ran: Ran, said: { message: string | null; errors: string }): ImageFailure {
  if (ran.timedOut) return 'timeout';
  const reported = `${said.errors}\n${ran.stderr}`;
  const limit = classifyText(reported);
  if (limit === 'quota_exhausted' || limit === 'rate_limited') return 'limit';
  return REFUSED.test(`${reported}\n${said.message ?? ''}`) ? 'refused' : 'failed';
}

/** The type of an image Codex saved; null when the file is missing, is not a plain file (a link) or is not an image. */
async function savedImage(path: string): Promise<ImageMime | null> {
  try {
    if (!(await lstat(path)).isFile()) return null;
    const file = await open(path, 'r');
    try {
      const head = Buffer.alloc(12);
      const { bytesRead } = await file.read(head, 0, head.length, 0);
      return imageMime(head.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** At most `limit` holders at once; the rest wait in order, and a waiter whose signal aborts leaves the line. */
class Gate {
  private readonly limit: number;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(limit: number) {
    this.limit = limit;
  }

  /** True once a place is held (give it back with `leave`); false when the signal aborted first. */
  async enter(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.active < this.limit) {
      this.active += 1;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const turn = () => {
        signal?.removeEventListener('abort', abort);
        resolve(true); // the leaving job hands its place over
      };
      const abort = () => {
        this.waiting.splice(this.waiting.indexOf(turn), 1);
        resolve(false);
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.waiting.push(turn);
    });
  }

  leave(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }
}

export class CodexImageEngine implements ImageEngine {
  private readonly jobsDir: string;
  /** Codex's own home, as the `codex` it starts finds it: its image tool saves under generated_images there. */
  private readonly codexHome: string;
  private readonly run: typeof runProcess;
  private readonly timeoutMs: number;
  private readonly gate: Gate;
  /** Job folders of this process that have not been disposed: a sweep leaves them alone. */
  private readonly live = new Set<string>();

  constructor(options: { jobsDir: string; codexHome?: string; run?: typeof runProcess; timeoutMs?: number; concurrency?: number }) {
    this.jobsDir = options.jobsDir;
    this.codexHome = options.codexHome ?? (process.env.CODEX_HOME || join(homedir(), '.codex'));
    // The runtime supplies its authenticated outer sandbox. A standalone engine must never
    // silently turn a missing security context into an unconfined model process.
    this.run = options.run ?? (async () => ({ exitCode: 1, signal: null, timedOut: false, cancelled: false,
      durationMs: 0, stdout: '', stderr: m.srv_ssh_isolation_required(), truncated: false }));
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.gate = new Gate(options.concurrency ?? 2);
  }

  async generate(job: ImageJob): Promise<ImageJobResult> {
    if (!(await this.gate.enter(job.signal))) {
      return { images: [], missing: job.count, failure: 'failed', message: null, dispose: async () => {} };
    }
    const jobDir = join(this.jobsDir, randomUUID());
    this.live.add(jobDir);
    let thread: string | null = null;
    try {
      await mkdir(job.references.length ? join(jobDir, 'refs') : jobDir, { recursive: true, mode: 0o700 });
      const copies: string[] = [];
      for (const [i, source] of job.references.entries()) {
        const copy = join(jobDir, 'refs', `${i + 1}-${basename(source).replace(/[^\w.-]/g, '_')}`);
        await copyFile(source, copy);
        copies.push(copy);
      }
      const ran = await this.run('codex', codexJobArgs(jobDir, copies, jobPrompt(job, copies.length)), { cwd: jobDir, timeoutMs: this.timeoutMs, signal: job.signal });
      const said = readEvents(ran.stdout);
      thread = said.thread;
      const images = thread ? await this.take(thread, job.count, jobDir) : [];
      const failure = images.length < job.count ? failureOf(ran, said) : null;
      return { images, missing: job.count - images.length, failure, message: said.message, dispose: () => this.remove(jobDir) };
    } catch (error) {
      await this.remove(jobDir);
      throw error;
    } finally {
      // Codex's copy of the person's pictures goes, whatever came of the job.
      if (thread) await this.forget(thread).catch(() => undefined);
      this.gate.leave();
    }
  }

  /**
   * Removes the job folders no job of this process still owns: the ones an earlier process left
   * behind, which hold a person's references and pictures. With `olderThanMs`, only folders that
   * old.
   */
  async sweep(olderThanMs = 0): Promise<void> {
    const entries = await readdir(this.jobsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(this.jobsDir, entry.name);
      if (!entry.isDirectory() || this.live.has(path)) continue;
      if (olderThanMs > 0) {
        const info = await stat(path).catch(() => null);
        if (!info || Date.now() - info.mtimeMs < olderThanMs) continue;
      }
      await rm(path, { recursive: true, force: true });
    }
  }

  /** Codex's folder for the thread's images, when it is a real folder there (never one a link leads to). */
  private async threadFolder(thread: string): Promise<string | null> {
    const folder = join(this.codexHome, 'generated_images', thread);
    const info = await lstat(folder).catch(() => null);
    return info?.isDirectory() ? folder : null;
  }

  /** Copies the first `count` images Codex saved for the thread, in the order it saved them, into the job folder. */
  private async take(thread: string, count: number, jobDir: string): Promise<ImageJobResult['images']> {
    const folder = await this.threadFolder(thread);
    if (!folder) return [];
    const found: { path: string; mime: ImageMime; at: number; name: string }[] = [];
    for (const name of await readdir(folder)) {
      const path = join(folder, name);
      const mime = await savedImage(path);
      if (mime) found.push({ path, mime, at: (await lstat(path)).mtimeMs, name });
    }
    found.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
    const images: ImageJobResult['images'] = [];
    for (const [i, image] of found.slice(0, count).entries()) {
      const path = join(jobDir, `image-${i + 1}.${EXTENSION[image.mime]}`);
      await copyFile(image.path, path);
      images.push({ path, mime: image.mime });
    }
    return images;
  }

  /** Removes Codex's folder for the thread: the job's images are taken, and Codex would keep them forever. */
  private async forget(thread: string): Promise<void> {
    const folder = await this.threadFolder(thread);
    if (folder) await rm(folder, { recursive: true, force: true });
  }

  private async remove(jobDir: string): Promise<void> {
    this.live.delete(jobDir);
    await rm(jobDir, { recursive: true, force: true });
  }
}
