/**
 * The project's packages in a worktree, before anyone runs its tests there (design
 * 2026-10-21-test-command-detection, "Placing the packages"): a worktree has no `node_modules` or
 * `vendor`, so `npm run test` or `php artisan test` would fail for want of them.
 *
 * - The main checkout's `node_modules` and `vendor`, and the `node_modules` of each npm workspace
 *   package, are cloned in the way Open project does it (launch/workspace.ts `cloneDependency`:
 *   copy-on-write, only a folder that is missing and that git ignores there). A link the Preview
 *   phase left behind (preview.ts links the main checkout's `node_modules` while it runs, and a
 *   restart can leave the link) is taken away first and the folder cloned instead.
 * - The install runs in the worktree, with Open project's commands, when its lock file differs
 *   from the main checkout's (the task added a package) or the folder is still missing. Only from a
 *   lock file, only into a folder git ignores and never through a link: `npm ci` empties the
 *   folder it installs into, and through a link that would be the main checkout's. A tracked file
 *   the install changed is put back, so nothing of it is committed with the task.
 * - Automatic installs disable lifecycle scripts and Composer plugins. Project setup hooks can
 *   perform database operations and cannot inherit permission merely from a test request.
 *
 * - The package store (`usePackageStore`, `<home>/package-store`): a successful install is kept per project and per
 *   lock file and install command, and a later copy whose main checkout cannot give it those packages clones them from
 *   there instead of installing again. Any language's install goes through it: it keys on the lock file the install
 *   reads and keeps the folders the install fills. The newest few per project stay.
 *
 * Nothing is written into the main checkout, and nothing here throws: what could not be done
 * becomes a line of the test report (English, it is stored), and the tests run anyway.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import { cp, lstat, open, readFile, readdir, readlink, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runProcess } from '@orqestria/providers';
import { packageManagerOf } from './launch/detect.ts';
import { git } from './git.ts';
import { cloneDependency, cloneTree, containsDatabase, dependencyState, enforceClean, fileHash, holdsPackages, isIgnored, removeTree, snapshot } from './launch/workspace.ts';

export type Runner = (binary: string, args: string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal }) => Promise<{ exitCode: number | null; timedOut: boolean; stderr: string }>;

const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** Installs kept per project: the lock files of the newest few tasks. */
const STORE_KEEP = 3;

let storeRoot: string | null = null;

/** Where kept installs live (the runtime's `<home>/package-store`), or null to keep none. */
export function usePackageStore(root: string | null): void {
  storeRoot = root;
}

/** The store entry of an install: per project (its real path), lock file contents and install command. */
function storeEntry(repoPath: string, cwd: string, lock: string, argv: string[]): string | null {
  // A data folder that is gone (a runtime that was stopped and removed) gets no store made again.
  if (!storeRoot || !existsSync(dirname(storeRoot))) return null;
  try {
    const project = createHash('sha256').update(realpathSync(repoPath)).digest('hex').slice(0, 16);
    const key = createHash('sha256').update(`${lock}\0${argv.join('\0')}\0`).update(readFileSync(join(cwd, lock))).digest('hex').slice(0, 32);
    return join(storeRoot, project, key);
  } catch {
    return null;
  }
}

/** Clones a kept install's folders into `cwd` in place of what is there; whether every folder it holds came. */
async function fromStore(entry: string, cwd: string, folders: string[]): Promise<boolean> {
  const kept = folders.filter((folder) => holdsPackages(join(entry, folder)));
  if (!kept.length) return false;
  for (const folder of folders) {
    // What is there now is an install of another lock file (cloned from the main checkout, or older): the install it
    // stands for would empty it too. Never through a link.
    if (await dependencyState(cwd, folder) === 'present') removeTree(join(cwd, folder));
  }
  for (const folder of kept) {
    if (await cloneDependency(entry, cwd, folder) === 'absent') return false;
  }
  return true;
}

/** Keeps what an install filled in `cwd`, then drops the oldest entries of the project past STORE_KEEP. */
async function keep(entry: string, cwd: string, folders: string[]): Promise<void> {
  if (existsSync(entry)) return;
  const filled = folders.filter((folder) => holdsPackages(join(cwd, folder)));
  if (!filled.length) return;
  const temporary = `${entry}.part-${randomUUID().slice(0, 8)}`;
  try {
    for (const folder of filled) if (!(await cloneTree(join(cwd, folder), join(temporary, folder)))) return;
    renameSync(temporary, entry);
  } catch { /* another copy kept the same install first */ } finally {
    if (existsSync(temporary)) removeTree(temporary);
  }
  const project = dirname(entry);
  const entries = readdirSync(project).filter((name) => !name.includes('.part-'))
    .map((name) => ({ path: join(project, name), at: statSync(join(project, name)).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const old of entries.slice(STORE_KEEP)) removeTree(old.path);
}
const COMPOSER_INSTALL = ['composer', 'install', '--no-interaction', '--no-scripts', '--no-plugins'];

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The workspace package folders of the root package.json: plain paths, and `dir/*` one level deep. */
function workspaceFolders(cwd: string): string[] {
  let workspaces: unknown;
  try {
    workspaces = (JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { workspaces?: unknown }).workspaces;
  } catch {
    return [];
  }
  const patterns = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | undefined)?.packages;
  if (!Array.isArray(patterns)) return [];
  const folders: string[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.includes('..')) continue;
    const parent = pattern.endsWith('/*') ? pattern.slice(0, -2) : null;
    if (parent === null) {
      if (!/[*?[{]/.test(pattern)) folders.push(pattern.replace(/\/+$/, ''));
      continue;
    }
    if (/[*?[{]/.test(parent)) continue;
    try {
      for (const entry of readdirSync(join(cwd, parent), { withFileTypes: true })) {
        if (entry.isDirectory()) folders.push(`${parent}/${entry.name}`);
      }
    } catch {
      // no such folder
    }
  }
  return folders.filter((folder) => isFile(join(cwd, folder, 'package.json')));
}

/** Whether `<cwd>/<folder>` is a link to the main checkout's own folder (the Preview phase's). */
async function linksToMain(repoPath: string, cwd: string, folder: string): Promise<boolean> {
  try {
    const target = resolve(cwd, await readlink(join(cwd, folder)));
    return target === join(repoPath, folder) || target === (await realpath(join(repoPath, folder)).catch(() => null));
  } catch {
    return false;
  }
}

async function place(repoPath: string, cwd: string, folder: string, lines: string[]): Promise<void> {
  try {
    let state = await dependencyState(cwd, folder);
    if (state === 'symlink' && (await linksToMain(repoPath, cwd, folder))) {
      // Only the link goes, never what it leads to.
      await unlink(join(cwd, folder));
      state = 'missing';
    }
    if (state === 'symlink') {
      lines.push(`Packages: ${folder} is a link, so it was left as it is and nothing was installed into it.`);
      return;
    }
    if (state !== 'missing') return;
    const how = await cloneDependency(repoPath, cwd, folder);
    if (how !== 'absent') lines.push(`Packages: ${folder} ${how === 'cloned' ? 'cloned' : 'copied'} from the main checkout.`);
  } catch (error) {
    lines.push(`Packages: ${folder} could not be placed: ${(error as Error).message}`);
  }
}

/** Runs the install when the lock file changed or the folder is still missing; see the header for when it does not. */
async function install(repoPath: string, cwd: string, input: { folder: string; folders: string[]; lock: string | null; argv: string[] }, run: Runner, signal: AbortSignal | undefined, lines: string[]): Promise<void> {
  const { folder, folders, lock, argv } = input;
  const command = argv.join(' ');
  try {
    const state = await dependencyState(cwd, folder);
    const changed = lock !== null && fileHash(join(cwd, lock)) !== fileHash(join(repoPath, lock));
    if (state !== 'missing' && !changed) return;
    if (lock === null) {
      lines.push(`Packages: The main checkout has no ${folder}, and there is no lock file to install it from.`);
      return;
    }
    if (state === 'symlink') return; // said by place()
    if (!(await isIgnored(cwd, `${folder}/`))) {
      lines.push(`Packages: ${command} did not run, because git does not ignore ${folder} here.`);
      return;
    }
    const entry = storeEntry(repoPath, cwd, lock, argv);
    if (entry && existsSync(entry) && await fromStore(entry, cwd, folders)) {
      lines.push(`Packages: ${folder} cloned from the package store, where ${command} for this ${lock} was kept.`);
      return;
    }
    lines.push(changed ? `Packages: ${lock} differs from the main checkout's, so ${command} ran.` : `Packages: The main checkout has no ${folder}, so ${command} ran.`);
    const before = await snapshot(cwd);
    const result = await run(argv[0]!, argv.slice(1), { cwd, timeoutMs: INSTALL_TIMEOUT_MS, ...(signal ? { signal } : {}) })
      .catch((error: unknown) => ({ exitCode: null, timedOut: false, stderr: (error as Error).message }));
    const { restored } = await enforceClean(cwd, before);
    if (restored.length) lines.push(`Packages: put back what ${command} changed: ${restored.join(', ')}.`);
    if (result.exitCode !== 0 || result.timedOut) {
      const why = result.timedOut ? 'it timed out' : result.stderr.trim().split('\n').slice(-1)[0] || `exit ${result.exitCode}`;
      lines.push(`Packages: ${command} failed: ${why}`);
    } else if (entry) await keep(entry, cwd, folders).catch(() => undefined);
  } catch (error) {
    lines.push(`Packages: ${command} could not run: ${(error as Error).message}`);
  }
}

/** Rebase only filesystem links and executable interpreter headers in our new copy.
 * Ordinary contents and external tools retain their exact bytes/targets. Never follow a link. */
async function relocateCopiedTools(path: string, sourceRoot: string, targetRoot: string): Promise<void> {
  const relocated = (target: string): string | null => {
    const tail = relative(sourceRoot, resolve(target));
    return tail === '..' || tail.startsWith(`..${sep}`) || isAbsolute(tail) ? null : join(targetRoot, tail);
  };
  const info = await lstat(path);
  if (info.isSymbolicLink()) {
    const target = relocated(resolve(dirname(path), await readlink(path)));
    if (target) { await unlink(path); await symlink(target, path); }
    return;
  }
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await relocateCopiedTools(join(path, name), sourceRoot, targetRoot);
    return;
  }
  if (!info.isFile() || !(info.mode & 0o111)) return;
  const file = await open(path, 'r');
  const header = Buffer.alloc(Math.min(info.size, 4096));
  try { await file.read(header, 0, header.length, 0); } finally { await file.close(); }
  const line = header.toString('utf8').split('\n', 1)[0]!;
  const match = /^(#![ \t]*)(\S+)(.*)$/.exec(line); // keyword-ok: executable shebang, a machine path rather than prose.
  if (!match || !isAbsolute(match[2]!)) return;
  const interpreter = relocated(match[2]!);
  if (!interpreter) return;
  const contents = await readFile(path);
  await writeFile(path, Buffer.concat([Buffer.from(match[1]! + interpreter + match[3]!), contents.subarray(Buffer.byteLength(line))]));
}

/**
 * Places in `cwd` what Git ignores in the worktree whose tests passed: build outputs and caches
 * the checks need (a Vite manifest, compiled views, generated routes). Not packages (placed from
 * the main checkout), not a database (Orqestria never moves data on its own), not a `.env` file
 * (testEnv's rule: a copied one would hand the tests the real database). What `cwd` already has
 * stays. The report lines.
 */
export async function placeProvenOutputs(worktreePath: string, cwd: string): Promise<string[]> {
  const listed = await git(worktreePath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  const placed: string[] = [];
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const rel = entry.replace(/\/$/, '');
    const parts = rel.split('/');
    if (parts.includes('node_modules') || parts.includes('vendor') || parts[0] === '.git' || /^\.env(?:\..+)?$/.test(parts.at(-1)!)) continue;
    const source = join(worktreePath, rel);
    if (await containsDatabase(source)) continue;
    if (existsSync(join(cwd, rel))) continue;
    await cp(source, join(cwd, rel), { recursive: true });
    await relocateCopiedTools(join(cwd, rel), resolve(worktreePath), resolve(cwd));
    placed.push(rel);
  }
  if (placed.length) placed.splice(0, placed.length, `Outputs: ${placed.length} ignored ${placed.length === 1 ? 'path' : 'paths'} the worktree's tests ran with were placed (${placed.slice(0, 5).join(', ')}${placed.length > 5 ? ', …' : ''}).`);
  return placed;
}

/** Places the packages of the main checkout in `cwd` and installs what changed; the report lines. */
export async function placePackages(repoPath: string, cwd: string, options: { run?: Runner; signal?: AbortSignal } = {}): Promise<string[]> {
  const { signal } = options;
  const run = options.run ?? ((binary, args, opts) => runProcess(binary, args, opts));
  const lines: string[] = [];
  const nodeFolders = ['node_modules', ...workspaceFolders(cwd).map((dir) => `${dir}/node_modules`)];
  for (const folder of [...nodeFolders, 'vendor']) {
    if (signal?.aborted) return lines;
    await place(repoPath, cwd, folder, lines);
  }
  if (isFile(join(cwd, 'package.json')) && !signal?.aborted) {
    const manager = packageManagerOf(cwd);
    await install(repoPath, cwd, { folder: 'node_modules', folders: nodeFolders, lock: manager.lock, argv: [...manager.install, '--ignore-scripts'] }, run, signal, lines);
  }
  if (isFile(join(cwd, 'composer.json')) && !signal?.aborted) {
    await install(repoPath, cwd, { folder: 'vendor', folders: ['vendor'], lock: isFile(join(cwd, 'composer.lock')) ? 'composer.lock' : null, argv: COMPOSER_INSTALL }, run, signal, lines);
  }
  return lines;
}
