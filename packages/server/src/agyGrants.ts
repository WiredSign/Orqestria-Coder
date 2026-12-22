/**
 * The Antigravity grants Orqestria owns. A headless `agy` run stops at an MCP tool call that has no
 * grant, so for a server Orqestria installs into Antigravity it adds `mcp(<server>/*)` to
 * `permissions.allow` of `~/.gemini/antigravity-cli/settings.json`, and takes exactly that rule back
 * when the server is removed. Every other rule and key in the file is the person's and stays as it is.
 *
 * The file is read as plain JSON. One that is not valid JSON, or whose `permissions` is not an object
 * or `allow` not a list of strings, is refused (a DomainError) and nothing is written: guessing at a
 * file the person edits by hand could lose their rules. A change is written to a temporary file in
 * the same folder and renamed over the original (a symlink is followed, so a dotfiles-managed
 * settings.json stays linked), with two-space indentation and a trailing newline, and the original's
 * mode (a new file gets 0o600). Before the first change the original is copied once to
 * `settings.json.orqestria-backup`; a backup that exists is never overwritten.
 *
 * The file's contents are never logged or put into an error.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import type { AgyGrants } from './mcpInstall.ts';

const BACKUP_SUFFIX = '.orqestria-backup';
const NEW_FILE_MODE = 0o600;

type JsonObject = Record<string, unknown>;

/** The file as it is now: its text, its mode, and the parsed settings with the `allow` list that will change. */
interface Loaded {
  /** The bytes read; null when there is no file. */
  original: Buffer | null;
  mode: number;
  settings: JsonObject;
  allow: string[];
}

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

const malformed = () => new DomainError('conflict', m.srv_mcp_grants_malformed(), { problem: 'malformed' });
const unusable = (problem: 'unreadable' | 'unwritable') => new DomainError('conflict', m.srv_mcp_grants_io(), { problem });

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

export class AgyGrantWriter implements AgyGrants {
  private readonly path: string;

  constructor(home: string) {
    this.path = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  }

  /** Adds the rules to `permissions.allow` (creating the file when it is missing); returns the rules it actually added. A rule that is already there is the person's, so it is not returned. */
  add(rules: string[]): string[] {
    if (rules.length === 0) return [];
    const loaded = this.load();
    const added: string[] = [];
    for (const rule of rules) if (!loaded.allow.includes(rule) && !added.includes(rule)) added.push(rule);
    if (added.length === 0) return [];
    this.save(loaded, [...loaded.allow, ...added]);
    return added;
  }

  /** Removes exactly these rules (every occurrence of each); every other rule and key stays as it was. */
  remove(rules: string[]): void {
    if (rules.length === 0) return;
    const loaded = this.load();
    if (loaded.original === null) return;
    const kept = loaded.allow.filter((rule) => !rules.includes(rule));
    if (kept.length === loaded.allow.length) return;
    this.save(loaded, kept);
  }

  private load(): Loaded {
    let original: Buffer;
    let mode: number;
    try {
      original = readFileSync(this.path);
      mode = statSync(this.path).mode & 0o777;
    } catch (error) {
      if (isMissing(error)) return { original: null, mode: NEW_FILE_MODE, settings: {}, allow: [] };
      throw unusable('unreadable');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(original.toString('utf8'));
    } catch {
      throw malformed();
    }
    if (!isObject(parsed)) throw malformed();
    const permissions = Object.hasOwn(parsed, 'permissions') ? parsed.permissions : undefined;
    if (permissions !== undefined && !isObject(permissions)) throw malformed();
    const allow = isObject(permissions) && Object.hasOwn(permissions, 'allow') ? permissions.allow : undefined;
    if (allow !== undefined && !(Array.isArray(allow) && allow.every((rule) => typeof rule === 'string'))) throw malformed();
    return { original, mode, settings: parsed, allow: (allow as string[] | undefined) ?? [] };
  }

  /** Writes the settings with this `allow` list: backup first (once), then a temporary file renamed over the original. */
  private save(loaded: Loaded, allow: string[]): void {
    const permissions = isObject(loaded.settings.permissions) ? loaded.settings.permissions : {};
    const settings: JsonObject = { ...loaded.settings, permissions: { ...permissions, allow } };
    const text = `${JSON.stringify(settings, null, 2)}\n`;

    try {
      mkdirSync(dirname(this.path), { recursive: true });
      if (loaded.original !== null) this.backUp(loaded.original, loaded.mode);
      this.replace(text, loaded.mode);
    } catch {
      throw unusable('unwritable');
    }
  }

  /** The original, byte for byte, next to it; only when there is no backup yet. */
  private backUp(original: Buffer, mode: number): void {
    const backup = `${this.path}${BACKUP_SUFFIX}`;
    try {
      writeFileSync(backup, original, { flag: 'wx', mode });
      chmodSync(backup, mode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  /** Writes `text` to a temporary file beside the real file, then renames it into place. */
  private replace(text: string, mode: number): void {
    let target = this.path;
    try {
      target = realpathSync(this.path);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const temporary = join(dirname(target), `.settings.json.${process.pid}.${randomUUID()}.tmp`);
    const handle = openSync(temporary, 'wx', mode);
    try {
      try {
        writeSync(handle, text);
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      chmodSync(temporary, mode);
      renameSync(temporary, target);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // Nothing left to clean up.
      }
      throw error;
    }
  }
}
