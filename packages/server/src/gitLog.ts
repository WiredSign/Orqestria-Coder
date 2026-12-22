/**
 * Reading the commit graph, the branch tips, the status and a commit's files from git, for the
 * Git page. Read-only: nothing here changes a repository, and every call goes through `git()`
 * (argv, no shell, no prompts, bounded runtime).
 */
import { dirname, join } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import { git, gitText, type GitConfig } from './git.ts';

export interface LogCommit {
  sha: string;
  parents: string[];
  /** Local branches whose tip is this commit. */
  refs: string[];
  /** The author's name as the repository's mailmap shows it. */
  author: string;
  /** The author's e-mail address as the commit records it, not as the mailmap shows it: it tells Orqestria's own commits. */
  authorEmail: string;
  /** ISO 8601, the author date. */
  date: string;
  subject: string;
  workItemId: string | null;
  actor: string | null;
  /** Names from `Co-Authored-By` trailers (the e-mail address is left out). */
  coAuthors: string[];
}

export interface FileChange {
  /** Two letters from `git status --porcelain=v1`, or one of A M D R C T U for a commit. */
  status: string;
  path: string;
  /** The old path of a rename or copy. */
  from?: string;
}

const SHA = /^[0-9a-f]{7,40}$/;
const WORK_ITEM = /(?:Orqestria|CodersAI)-Work-Item: (.+)/;
const ACTOR = /(?:Orqestria|CodersAI)-Actor: (.+)/;
const CO_AUTHOR = /^co-authored-by:[ \t]*(.+?)[ \t]*(?:<[^>]*>)?[ \t\r]*$/gim;

/**
 * Record separator (0x1e) starts a commit, unit separator (0x1f) splits its fields. Of the body
 * only the trailers that are read are printed, as `Key: value` lines: a long body would push a page
 * past the output bound, and a mention in the text is no trailer.
 */
const TRAILERS = ['Orqestria-Work-Item', 'CodersAI-Work-Item', 'Orqestria-Actor', 'CodersAI-Actor', 'Co-Authored-By'];
const LOG_FORMAT = `--format=%x1e%H%x1f%P%x1f%aN%x1f%ae%x1f%aI%x1f%s%x1f%(trailers:${TRAILERS.map((key) => `key=${key}`).join(',')})`;

/** Parses the output of `git log` in the format above (a body, or its trailers). `refs` is left empty; `readLog` fills it. */
export function parseLog(text: string): LogCommit[] {
  const commits: LogCommit[] = [];
  for (const record of text.split('\x1e')) {
    if (!record.trim()) continue;
    const [sha = '', parents = '', author = '', authorEmail = '', date = '', subject = '', ...rest] = record.split('\x1f');
    const body = rest.join('\x1f');
    commits.push({
      sha: sha.trim(),
      parents: parents.split(' ').filter(Boolean),
      refs: [],
      author,
      authorEmail,
      date,
      subject,
      workItemId: body.match(WORK_ITEM)?.[1]?.trim() || null,
      actor: body.match(ACTOR)?.[1]?.trim() || null,
      coAuthors: [...body.matchAll(CO_AUTHOR)].map((m) => (m[1] ?? '').trim()).filter(Boolean),
    });
  }
  return commits;
}

/** Local branch name by commit sha. */
export async function readRefs(repoPath: string): Promise<Map<string, string[]>> {
  // lstrip=2 drops "refs/heads/"; refname:short would print "heads/main" when a tag is also called "main".
  return (await readRefSnapshot(repoPath)).refs;
}

export async function readRefSnapshot(repoPath: string) {
  const { stdout, truncated } = await git(repoPath, ['for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/heads']);
  const refs = new Map<string, string[]>();
  const lines = stdout.split('\n');
  if (truncated) lines.pop();
  for (const line of lines) {
    const space = line.indexOf(' ');
    if (space < 1) continue;
    const sha = line.slice(0, space);
    refs.set(sha, [...(refs.get(sha) ?? []), line.slice(space + 1)]);
  }
  return { refs, truncated };
}

/**
 * Where the graph starts: every local branch tip, then `extraHeads` (for example the HEAD of a
 * worktree that no branch points to), each once.
 */
export async function readTips(repoPath: string, extraHeads: string[]): Promise<string[]> {
  const text = await gitText(repoPath, ['for-each-ref', '--format=%(objectname)', 'refs/heads']);
  return [...new Set([...text.split('\n').filter(Boolean), ...extraHeads])];
}

/**
 * The fewest of `tips` that reach the same history (`git merge-base --independent`): a tip that
 * another tip reaches, such as an integrated task branch's, adds nothing to the graph. Task
 * branches are kept forever, so this keeps the tip list small.
 */
export async function independentTips(repoPath: string, tips: string[]): Promise<string[]> {
  if (tips.length === 0) return [];
  for (const tip of tips) assertCommitId(tip);
  const { stdout } = await git(repoPath, ['merge-base', '--independent', ...tips]);
  return stdout.split('\n').filter(Boolean);
}

/**
 * The full shas of the ids that name a commit, in the given order; ids of nothing, or of an
 * object that is not a commit, are left out. One git call for any number of ids.
 */
export async function existingCommits(repoPath: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  for (const id of ids) assertCommitId(id);
  const { stdout } = await git(repoPath, ['rev-list', '--no-walk=unsorted', '--ignore-missing', ...ids, '--']);
  return stdout.split('\n').filter(Boolean);
}

/**
 * One page of the history reachable from `tips`, children before parents. A page whose output
 * went past the bound (`maxBytes`, for tests) ends before its last commit, which may be cut, and
 * says there is more: the next page starts there.
 */
export async function readLog(
  repoPath: string,
  tips: string[],
  options: { limit: number; skip: number; maxBytes?: number; refs?: Map<string, string[]> },
): Promise<{ commits: LogCommit[]; hasMore: boolean; sourceLimited?: boolean }> {
  if (tips.length === 0) return { commits: [], hasMore: false };
  // The tips go in front of "--"; anything but a commit id could be read as an option.
  if (!tips.every((tip) => SHA.test(tip))) throw new DomainError('validation_error', m.srv_core_not_a_commit_id());
  const { stdout, truncated } = await git(repoPath, [
    'log',
    '--topo-order',
    '--no-show-signature',
    '--decorate=no',
    `--max-count=${options.limit + 1}`, // one more than asked for tells whether there is a next page
    `--skip=${options.skip}`,
    LOG_FORMAT,
    ...tips,
    '--',
  ], options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes });
  const all = parseLog(stdout);
  if (truncated) all.pop();
  const commits = all.slice(0, options.limit);
  const refSnapshot = options.refs ? { refs: options.refs, truncated: false } : await readRefSnapshot(repoPath);
  for (const commit of commits) commit.refs = refSnapshot.refs.get(commit.sha) ?? [];
  return { commits, hasMore: truncated || all.length > options.limit,
    ...((truncated || refSnapshot.truncated) ? { sourceLimited: true } : {}) };
}

/**
 * The commits `to` reaches and `from` does not (`from..to`), newest first, at most `limit`, with
 * the same fields as a page of the graph; `refs` is left empty. Both ends must be commit ids.
 */
export async function readRange(repoPath: string, from: string, to: string, limit: number, skip = 0): Promise<{ commits: LogCommit[]; hasMore: boolean; sourceLimited?: boolean }> {
  assertCommitId(from);
  assertCommitId(to);
  const { stdout, truncated } = await git(repoPath, ['log', '--topo-order', '--no-show-signature', '--decorate=no', `--max-count=${limit + 1}`, `--skip=${skip}`, LOG_FORMAT, `${from}..${to}`, '--']);
  const all = parseLog(stdout);
  if (truncated) all.pop();
  return { commits: all.slice(0, limit), hasMore: truncated || all.length > limit, ...(truncated ? { sourceLimited: true } : {}) };
}

export interface FolderStatus {
  /** The commit HEAD is at; null before the first commit. */
  head: string | null;
  /** The branch HEAD is on; null when it is detached. */
  branch: string | null;
  files: FileChange[];
}

/** Fields before the path of a changed entry (`1`), a rename or copy (`2`) and an unmerged one (`u`). */
const FIELDS: Readonly<Record<string, number>> = { 1: 8, 2: 9, u: 10 };

/**
 * Parses `git status --porcelain=v2 --branch -z`: HEAD and its branch from the headers, then each
 * changed path with the two letters `--porcelain=v1` shows ("." is a space there, "??" a new
 * file), a rename or copy with its old path in `from`. Ignored files are left out.
 */
export function parseFolderStatus(text: string): FolderStatus {
  const status: FolderStatus = { head: null, branch: null, files: [] };
  const parts = text.split('\0');
  // What follows the last NUL: nothing, or a record cut short (output beyond the bound is dropped).
  parts.pop();
  for (let i = 0; i < parts.length; i++) {
    const record = parts[i]!;
    const kind = record.charAt(0);
    const fields = FIELDS[kind];
    if (record.startsWith('# branch.oid ')) {
      const oid = record.slice('# branch.oid '.length);
      status.head = oid === '(initial)' ? null : oid;
    } else if (record.startsWith('# branch.head ')) {
      const head = record.slice('# branch.head '.length);
      status.branch = head === '(detached)' ? null : head;
    } else if (kind === '?') {
      status.files.push({ status: '??', path: record.slice(2) });
    } else if (fields !== undefined) {
      const change: FileChange = { status: record.slice(2, 4).replaceAll('.', ' '), path: afterFields(record, fields) };
      if (kind === '2') {
        // A rename's or copy's old path follows as its own NUL-terminated item; without it, the record was cut.
        const from = parts[++i];
        if (from === undefined) break;
        change.from = from;
      }
      status.files.push(change);
    }
  }
  return status;
}

/** What follows the first `count` fields of a record: a path, which may hold spaces. */
function afterFields(record: string, count: number): string {
  let at = 0;
  for (let n = 0; n < count; n++) at = record.indexOf(' ', at) + 1;
  return record.slice(at);
}

function assertCommitId(sha: string): void {
  if (!SHA.test(sha)) throw new DomainError('validation_error', m.srv_core_not_a_commit_id());
}

/** The files a commit changes; for a merge, against its first parent. */
export async function commitFiles(repoPath: string, sha: string): Promise<FileChange[]> {
  return (await readCommitFiles(repoPath, sha)).files;
}

export async function readCommitFiles(repoPath: string, sha: string): Promise<{ files: FileChange[]; truncated: boolean }> {
  assertCommitId(sha);
  const { stdout, truncated } = await git(repoPath, ['show', '--no-show-signature', '--format=', '--name-status', '-z', '--diff-merges=first-parent', sha]);
  const parts = stdout.split('\0');
  parts.pop();
  const out: FileChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const status = (parts[i] ?? '').charAt(0); // "R100" is a rename with a similarity score
    if (status === 'R' || status === 'C') {
      if (i + 2 >= parts.length) break;
      out.push({ status, path: parts[i + 2]!, from: parts[i + 1]! });
      i += 2;
    } else {
      if (i + 1 >= parts.length) break;
      out.push({ status, path: parts[++i]! });
    }
  }
  return { files: out, truncated };
}

export interface FileStat {
  path: string;
  /** The old path of a rename. */
  from?: string;
  /** Lines added and deleted; null for a binary file. */
  added: number | null;
  deleted: number | null;
}

/**
 * The lines each file gained and lost on `to` since its merge base with `from` (`from...to`: what
 * a branch changed since it left the other), renames found, as `git diff --numstat` counts them.
 */
export async function diffStat(repoPath: string, from: string, to: string): Promise<{ files: FileStat[]; truncated: boolean }> {
  assertCommitId(from);
  assertCommitId(to);
  const { stdout, truncated } = await git(repoPath, ['diff', '--numstat', '-z', '-M', '--no-color', '--no-ext-diff', '--no-textconv', `${from}...${to}`, '--']);
  const parts = stdout.split('\0');
  // What follows the last NUL: nothing, or a record cut short.
  parts.pop();
  const files: FileStat[] = [];
  for (let i = 0; i < parts.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i]!);
    if (!match) continue;
    const count = (value: string) => (value === '-' ? null : Number(value));
    const stat: FileStat = { path: match[3]!, added: count(match[1]!), deleted: count(match[2]!) };
    if (stat.path === '') {
      // A rename: its old and new path follow as items of their own.
      const [from, path] = [parts[i + 1], parts[i + 2]];
      if (from === undefined || path === undefined) break;
      Object.assign(stat, { from, path });
      i += 2;
    }
    files.push(stat);
  }
  return { files, truncated };
}

const MAX_PATCH_BYTES = 512 * 1024;

/**
 * Diff options for showing a file to a person: paths are never globs (`[id].tsx` must not also
 * match `d.tsx`), and no diff driver or textconv filter from the repository's config runs.
 */
const LITERAL = '--literal-pathspecs';
const PLAIN_DIFF = ['--no-color', '--no-ext-diff', '--no-textconv'];

/** Cuts a patch to `maxBytes`, never in the middle of a multi-byte character. */
function bounded(patch: string, maxBytes: number): { patch: string; truncated: boolean } {
  const bytes = Buffer.from(patch);
  if (bytes.length <= maxBytes) return { patch, truncated: false };
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { patch: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

/**
 * The patch of one file in a commit (against the first parent), cut to `maxBytes`. With `from`,
 * the old path of a rename, both paths are diffed so git shows the rename and not a new file.
 */
export async function commitFilePatch(
  repoPath: string,
  sha: string,
  path: string,
  maxBytes = MAX_PATCH_BYTES,
  from?: string,
): Promise<{ patch: string; truncated: boolean }> {
  assertCommitId(sha);
  const paths = from ? [from, path] : [path];
  const { stdout, truncated } = await git(repoPath, [LITERAL, 'show', '--no-show-signature', '--format=', ...PLAIN_DIFF, '--diff-merges=first-parent', sha, '--', ...paths]);
  const patch = bounded(stdout, maxBytes);
  return { patch: patch.patch, truncated: truncated || patch.truncated };
}

export interface WorkingPatchOptions {
  /**
   * A folder in no repository, for an untracked file's diff: git reads no repository's config or
   * attributes there, so no filter driver of the folder's repository runs.
   */
  noRepoDir: string;
  /** Config for a tracked file's diff, such as the folder's `filtersOff`. */
  config?: GitConfig;
  /** Immutable checkout commit for a scoped worktree read. */
  head?: string;
  maxBytes?: number;
}

/**
 * The patch of one uncommitted change in the checkout or worktree at `cwd` (its top folder), cut to
 * `maxBytes`: a tracked file against HEAD (staged and unstaged together; a rename with its old
 * path), an untracked file as wholly added. `git diff --no-index` reads any path on disk, so the
 * caller passes only a change from that folder's own status.
 */
export async function workingFilePatch(cwd: string, change: FileChange, options: WorkingPatchOptions): Promise<{ patch: string; truncated: boolean }> {
  const maxBytes = options.maxBytes ?? MAX_PATCH_BYTES;
  if (change.status === '??') {
    // From a folder in no repository, by its absolute path: run in `cwd`, git would read the
    // repository's config and attributes and run its filter on the file. The ceiling keeps git from
    // finding a repository above that folder; the prefixes are fixed for `asInFolder`.
    const result = await git(options.noRepoDir, ['diff', '--no-index', ...PLAIN_DIFF, '--src-prefix=a/', '--dst-prefix=b/', '--', '/dev/null', join(cwd, change.path)], {
      allowFailure: true,
      env: { GIT_CEILING_DIRECTORIES: dirname(options.noRepoDir), GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined },
    });
    // Exit code 1 means the two sides differ, which a new file always does.
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      // git's own words are passed on as they are (git.ts); only the frame is translated.
      const detail = result.stderr.trim().split('\n').slice(-1)[0] ?? m.srv_core_git_unknown_error();
      throw new DomainError('git_error', m.srv_core_git_failed({ command: 'diff', detail }), { exitCode: result.exitCode });
    }
    const patch = bounded(asInFolder(result.stdout, join(cwd, change.path), change.path), maxBytes);
    return { patch: patch.patch, truncated: result.truncated || patch.truncated };
  }
  const paths = change.from ? [change.from, change.path] : [change.path];
  if (options.head !== undefined) assertCommitId(options.head);
  // A submodule's diff is its commit, without the "-dirty" that would run git (and its filters) in it.
  const { stdout, truncated } = await git(cwd, [LITERAL, 'diff', ...PLAIN_DIFF, '--ignore-submodules=dirty', options.head ?? 'HEAD', '--', ...paths], options.config ? { config: options.config } : {});
  const patch = bounded(stdout, maxBytes);
  return { patch: patch.patch, truncated: truncated || patch.truncated };
}

/** The C escapes git writes in a quoted path (quote.c). */
const ESCAPES: Readonly<Record<string, string>> = { '\x07': 'a', '\b': 'b', '\t': 't', '\n': 'n', '\v': 'v', '\f': 'f', '\r': 'r', '"': '"', '\\': '\\' };

/**
 * `text` as git writes it inside a quoted path: C escapes, other control characters in octal, and
 * each byte of a non-ASCII character in octal too, unless `core.quotePath` is off (`octal` false).
 */
function cQuoted(text: string, octal: boolean): string {
  const octet = (byte: number) => `\\${byte.toString(8).padStart(3, '0')}`;
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const escape = ESCAPES[char];
    if (code >= 0x80) out += octal ? [...Buffer.from(char)].map(octet).join('') : char;
    else if (escape !== undefined) out += `\\${escape}`;
    else if (code < 0x20 || code === 0x7f) out += octet(code);
    else out += char;
  }
  return out;
}

/** A path as git writes it in a patch header (diff.c, quote.c): quoted, with escapes, when it has to be. */
function patchName(prefix: string, path: string, octal: boolean): string {
  const quoted = cQuoted(path, octal);
  return quoted === path ? `${prefix}${path}` : `"${prefix}${quoted}"`;
}

/**
 * `git diff --no-index` names a new file by the path it was given, an absolute one here (without
 * its leading slash). The header lines that name it are written again with `path`, the file's path
 * in its folder, so the patch reads as `git diff` prints it there; a header of another shape is
 * left as it is.
 */
function asInFolder(patch: string, absolute: string, path: string): string {
  const given = absolute.replace(/^\//, '');
  // git puts a tab after a name with a space in the ---/+++ lines.
  const tab = (name: string) => (name.includes(' ') ? '\t' : '');
  const lines = patch.split('\n');
  for (const octal of [true, false]) {
    const [a, b, newA, newB] = [patchName('a/', given, octal), patchName('b/', given, octal), patchName('a/', path, octal), patchName('b/', path, octal)];
    if (lines[0] !== `diff --git ${a} ${b}`) continue;
    lines[0] = `diff --git ${newA} ${newB}`;
    for (let i = 1; i < lines.length && !lines[i]!.startsWith('@@'); i++) {
      if (lines[i] === `+++ ${b}${tab(given)}`) lines[i] = `+++ ${newB}${tab(path)}`;
      else if (lines[i] === `Binary files /dev/null and ${b} differ`) lines[i] = `Binary files /dev/null and ${newB} differ`;
    }
    return lines.join('\n');
  }
  return patch;
}

/**
 * Config that switches off every filter driver the folder's config names, for reading its status
 * and diffs: a driver is a program from the repository's own config (an agent can write it, and a
 * .gitattributes in its worktree) that git runs on the files. Git skips an empty driver, and a
 * `required` one would fail instead. Best effort: a driver configured after this read still runs.
 */
export async function filtersOff(cwd: string): Promise<GitConfig> {
  const { stdout } = await git(cwd, ['config', '-z', '--get-regexp', '^filter\\.'], { allowFailure: true });
  const names = new Set<string>();
  for (const record of stdout.split('\0')) {
    // "filter.<name>.<variable>", then a newline and the value; a name may hold dots.
    const name = /^filter\.(.+)\.[^.\n]+(?:\n|$)/.exec(record)?.[1];
    if (name !== undefined) names.add(name);
  }
  return [...names].flatMap((name) => [
    [`filter.${name}.clean`, ''],
    [`filter.${name}.smudge`, ''],
    [`filter.${name}.process`, ''],
    [`filter.${name}.required`, 'false'],
  ] as const);
}

/** True when `sha` (full or abbreviated) names a commit in the repository. */
export async function isCommit(repoPath: string, sha: string): Promise<boolean> {
  if (!SHA.test(sha)) return false;
  return (await git(repoPath, ['cat-file', '-e', `${sha}^{commit}`], { allowFailure: true })).exitCode === 0;
}
