/**
 * The app's log, for a tester to send (Mac app design, test builds): what the runtime printed and
 * what the shell did, each line with its time, in ~/Library/Logs/Orqestria/orqestria.log. The menu
 * bar icon's menu shows it in Finder. It keeps one older file, so it never grows without end, and a
 * log that cannot be written never stops the app.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024;

export class LogFile {
  readonly path: string;
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly now: () => Date;
  private size: number | null = null;

  constructor(o: { dir: string; maxBytes?: number; now?: () => Date }) {
    this.dir = o.dir;
    this.path = join(o.dir, 'orqestria.log');
    this.maxBytes = o.maxBytes ?? MAX_BYTES;
    this.now = o.now ?? (() => new Date());
  }

  write(line: string): void {
    const entry = `${this.now().toISOString()} ${line}\n`;
    try {
      if (this.size === null) {
        mkdirSync(this.dir, { recursive: true });
        this.size = statSize(this.path);
      }
      if (this.size + Buffer.byteLength(entry) > this.maxBytes) {
        renameSync(this.path, `${this.path}.1`);
        this.size = 0;
      }
      appendFileSync(this.path, entry);
      this.size += Buffer.byteLength(entry);
    } catch {
      // A log that cannot be written is not worth stopping for.
      this.size = null;
    }
  }
}

function statSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
