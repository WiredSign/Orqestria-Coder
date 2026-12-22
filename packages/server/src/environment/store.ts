/**
 * Environments as Orqestria's own folders (spec section 6.3): `<root>/<key>/bin/<program>` links to
 * the resolved programs, whichever source they came from; `<root>/owners/<owner>` links to the key
 * an owner (a project's main environment, a task) uses, so `binOf(owner)` is a stable PATH entry.
 * Equal needs share a key. An owner that moves to a new key keeps its previous one
 * (`<owner>.previous`), to go back to (spec 6.3). Collecting removes only key folders no owner
 * uses now or as its previous generation: links, never what they point at, nothing outside `<root>`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { Resolution } from './resolver.ts';

const OWNER = /^(project|task):([A-Za-z0-9_-]{1,128})$/;
const KEY = /^[0-9a-f]{1,64}$/;

/** What was made this recently is never collected: another Orqestria process may be about to link it. */
export const COLLECT_GRACE_MS = 60 * 60_000;

export class EnvironmentStore {
  private readonly root: string;
  private readonly graceMs: number;

  constructor(root: string, options: { graceMs?: number } = {}) {
    this.root = root;
    this.graceMs = options.graceMs ?? COLLECT_GRACE_MS;
  }

  private ownersDir(): string {
    return join(this.root, 'owners');
  }

  private ownerFile(owner: string): string {
    const match = OWNER.exec(owner);
    if (!match) throw new Error(`not an environment owner: ${owner}`); // i18n-ignore: an internal invariant
    return join(this.ownersDir(), `${match[1]}-${match[2]}`);
  }

  /** The stable bin folder of an owner, for PATH. */
  binOf(owner: string): string {
    return join(this.ownerFile(owner), 'bin');
  }

  /** The key folders there are now. */
  keys(): string[] {
    try {
      return readdirSync(this.root).filter((name) => name !== 'owners' && !name.startsWith('.')).sort();
    } catch {
      return [];
    }
  }

  /** The bin folder of the resolution's key, made once; a second caller gets the same folder. */
  async materialize(resolution: Resolution): Promise<string> {
    if (!KEY.test(resolution.key)) throw new Error(`not an environment key: ${resolution.key}`); // i18n-ignore: an internal invariant
    const final = join(this.root, resolution.key);
    if (existsSync(final)) return join(final, 'bin');
    const staging = join(this.root, `.staging-${randomUUID()}`);
    await mkdir(join(staging, 'bin'), { recursive: true });
    for (const match of resolution.matches) {
      for (const [program, target] of Object.entries(match.binaries)) {
        if (program !== basename(program)) continue;
        await symlink(target, join(staging, 'bin', program));
      }
    }
    try {
      await rename(staging, final);
    } catch (error) {
      // Another caller made the same key first: theirs stands, this copy goes.
      if (!existsSync(final)) throw error;
      await rm(staging, { recursive: true, force: true });
    }
    return join(final, 'bin');
  }

  /** Points an owner at a key in one step (a new link renamed over the old one); `cwd` is the folder it serves. */
  async link(owner: string, key: string, cwd?: string): Promise<string> {
    if (!KEY.test(key) || !existsSync(join(this.root, key))) throw new Error(`no environment ${key}`); // i18n-ignore: an internal invariant
    const file = this.ownerFile(owner);
    await mkdir(this.ownersDir(), { recursive: true });
    const current = linkedKey(file);
    if (current !== null && current !== key) {
      const previous = `${file}.previous.${randomUUID()}`;
      await symlink(join('..', current), previous);
      await rename(previous, `${file}.previous`);
    }
    const temporary = `${file}.${randomUUID()}`;
    await symlink(join('..', key), temporary);
    await rename(temporary, file);
    if (cwd) await writeFile(`${file}.json`, JSON.stringify({ cwd: resolve(cwd) }));
    return join(file, 'bin');
  }

  /** The stable bin folder of the owner whose folder is `cwd`, or null. */
  binForCwd(cwd: string): string | null {
    const want = canonical(cwd);
    let names: string[];
    try {
      names = readdirSync(this.ownersDir()).filter((name) => name.endsWith('.json'));
    } catch {
      return null;
    }
    for (const name of names) {
      try {
        const { cwd: served } = JSON.parse(readFileSync(join(this.ownersDir(), name), 'utf8')) as { cwd?: string };
        const owner = join(this.ownersDir(), name.slice(0, -'.json'.length));
        if (served && canonical(served) === want && existsSync(owner)) return join(owner, 'bin');
      } catch {
        // A broken record serves nothing.
      }
    }
    return null;
  }

  /** Lets an owner go (a task that is merged or removed): its links and record go, its environments are left to `collect`. */
  async release(owner: string): Promise<void> {
    const file = this.ownerFile(owner);
    for (const path of [file, `${file}.previous`, `${file}.json`]) await unlink(path).catch(() => undefined);
  }

  /** What the bin links of the kept environments point at: the programs still in use, by any source. */
  targets(): string[] {
    const targets: string[] = [];
    for (const key of this.keys()) {
      const bin = join(this.root, key, 'bin');
      let names: string[];
      try {
        names = readdirSync(bin);
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          targets.push(resolve(bin, readlinkSync(join(bin, name))));
        } catch {
          // Not a link: nothing it points at.
        }
      }
    }
    return targets;
  }

  /** Removes the key folders no owner links to, now or as its previous generation; returns their keys. */
  async collect(): Promise<string[]> {
    const used = new Set<string>();
    try {
      for (const name of readdirSync(this.ownersDir())) {
        if (name.endsWith('.json')) continue;
        const key = linkedKey(join(this.ownersDir(), name));
        if (key !== null) used.add(key);
      }
    } catch {
      // No owners yet.
    }
    const removed: string[] = [];
    const before = Date.now() - this.graceMs;
    for (const key of this.keys()) {
      if (used.has(key) || !KEY.test(key) || (this.graceMs > 0 && !madeBefore(join(this.root, key), before))) continue;
      // The folder holds only links: removing it never touches what they point at.
      await rm(join(this.root, key), { recursive: true, force: true });
      removed.push(key);
    }
    return removed;
  }
}

/** Whether the entry itself (not what a link points at) was made before `time`; unknown counts as recent. */
export function madeBefore(path: string, time: number): boolean {
  try {
    return lstatSync(path).mtimeMs < time;
  } catch {
    return false;
  }
}

/** The key an owner link (or its previous generation) points at, or null when it is no link. */
function linkedKey(file: string): string | null {
  try {
    return basename(readlinkSync(file));
  } catch {
    return null;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
