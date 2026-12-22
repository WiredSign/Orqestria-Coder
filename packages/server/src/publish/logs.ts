/**
 * The log of one publish run (design D21): a file on disk that "Logs" can still show after a
 * restart, and the live lines of the run view. A secret value must reach neither, so every line goes
 * through `mask` and then `redact` before it is appended and before it is published:
 *
 * - `mask` replaces the values that were registered for this run with `••••`. It runs first, on
 *   the raw text, so `redact` never sees a half of a secret it would rewrite and leave the rest of.
 * - `redact` removes the well-known shapes (bearer tokens, keys, e-mail addresses) that nobody
 *   registered. A `*.vercel.app` address stays readable: its long host label names a deployment,
 *   not a credential (Ruling 116).
 *
 * Registered values live in memory only and are never written out; a new `RunLogs` on the same
 * folder starts without them, so a secret must be registered before the first text that holds it.
 */
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redact } from '@orqestria/providers';
import type { EventStore } from '../events.ts';

const MASK = '••••'; // i18n-ignore
const LOG_MODE = 0o600;
const DIR_MODE = 0o700;
/** A run id is a file name: no separator, no dot, nothing that leaves the log folder. */
const RUN_ID = /^[A-Za-z0-9_-]+$/;
const LINE_BREAK = /\r\n|\r|\n/;
/** The shortest line of a multi-line secret that is masked on its own. */
const MIN_PART = 6;

export interface RunLogsOptions {
  /** The folder of the log files, `<dir>/<runId>.log`. Created when it does not exist. */
  dir: string;
  events: EventStore;
}

export class RunLogs {
  private readonly dir: string;
  private readonly events: EventStore;
  /** One `RunLog` per run, so two opens of a run share one line count and one set of secrets. */
  private readonly logs = new Map<string, RunLog>();

  constructor(options: RunLogsOptions) {
    this.dir = options.dir;
    this.events = options.events;
  }

  /** The log of a run: its file is created owner-only, and an existing file is read to continue its numbering. */
  open(runId: string, projectId: string): RunLog {
    // A broken invariant of the caller (run ids are generated), not a text a person reads.
    if (!RUN_ID.test(runId)) throw new Error(`Not a run id: ${JSON.stringify(runId)}`); // i18n-ignore
    let log = this.logs.get(runId);
    if (!log) {
      log = new RunLog(join(this.dir, `${runId}.log`), runId, projectId, this.events);
      this.logs.set(runId, log);
    }
    return log;
  }

  /**
   * Forgets the run's log and the secrets registered on it, once the run has settled. Its file
   * stays; a later `open` reads it again and starts with no secret registered.
   */
  close(runId: string): void {
    this.logs.delete(runId);
  }
}

export class RunLog {
  private readonly file: string;
  private readonly runId: string;
  private readonly projectId: string;
  private readonly events: EventStore;
  private readonly secrets = new Set<string>();
  private lines: number;

  constructor(file: string, runId: string, projectId: string, events: EventStore) {
    this.file = file;
    this.runId = runId;
    this.projectId = projectId;
    this.events = events;
    mkdirSync(dirname(file), { recursive: true, mode: DIR_MODE });
    appendFileSync(file, '', { mode: LOG_MODE }); // creates the file; an existing one is left as it is
    chmodSync(file, LOG_MODE);
    const text = readFileSync(file, 'utf8');
    // A write that was cut short leaves a partial last line. End it, so the next line starts on its own.
    if (text !== '' && !text.endsWith('\n')) appendFileSync(file, '\n');
    this.lines = splitLines(text).length;
  }

  /**
   * Stores and publishes a text as one line, or as several when it holds line breaks. The text is
   * masked and redacted as a whole first, so a secret or a key block that spans lines is still found.
   */
  line(text: string): void {
    const lines = splitText(redact(this.masked(text)));
    appendFileSync(this.file, lines.map((line) => `${line}\n`).join(''), { mode: LOG_MODE });
    for (const line of lines) {
      this.lines += 1;
      this.events.publishEphemeral({ projectId: this.projectId, type: 'publish.log', payload: { runId: this.runId, line, n: this.lines } });
    }
  }

  /**
   * Registers a secret value: from now on it is replaced with `••••` in every line, in the forms
   * it appears in a URL or a JSON string as well. Nothing is written to disk. An empty value is
   * ignored, since it would match between every two characters.
   */
  mask(value: string): void {
    const trimmed = value.trim();
    if (trimmed === '') return;
    const forms = [value, trimmed, encodeURIComponent(trimmed), JSON.stringify(trimmed).slice(1, -1)];
    // A tool may print a multi-line secret (a private key) one line at a time.
    if (LINE_BREAK.test(trimmed)) forms.push(...trimmed.split(LINE_BREAK).map((part) => part.trim()).filter((part) => part.length >= MIN_PART));
    for (const form of forms) if (form !== '') this.secrets.add(form);
  }

  /** The lines after the first `afterLine` ones, and the number to pass next time (the line count). */
  read(afterLine: number): { lines: string[]; next: number } {
    const all = this.stored();
    const from = Number.isNaN(afterLine) ? 0 : Math.max(0, Math.floor(afterLine));
    return { lines: all.slice(from), next: all.length };
  }

  /** The last `n` lines as one text, for an error report. */
  tail(n: number): string {
    const count = Math.floor(n);
    return count > 0 ? this.stored().slice(-count).join('\n') : '';
  }

  private stored(): string[] {
    try {
      return splitLines(readFileSync(this.file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  /**
   * Replaces every occurrence of every registered value, overlapping ones and one value inside
   * another included, with a single `••••` per covered stretch. Searches for the text itself, never
   * a pattern, so a value of regular-expression characters is taken literally.
   */
  private masked(text: string): string {
    const spans: Array<[number, number]> = [];
    for (const secret of this.secrets) {
      for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) spans.push([at, at + secret.length]);
    }
    if (spans.length === 0) return text;
    spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let out = '';
    let cursor = 0;
    let [start, end] = spans[0]!;
    for (const [from, to] of spans.slice(1)) {
      if (from < end) {
        end = Math.max(end, to);
        continue;
      }
      out += text.slice(cursor, start) + MASK;
      cursor = end;
      [start, end] = [from, to];
    }
    return out + text.slice(cursor, start) + MASK + text.slice(end);
  }
}

/** The lines of a file that holds one `\n`-ended line each. */
function splitLines(file: string): string[] {
  if (file === '') return [];
  const lines = file.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** The lines of a text given to `line`: a final line break ends the last line rather than starting a blank one. */
function splitText(text: string): string[] {
  const lines = text.split(LINE_BREAK);
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines;
}
