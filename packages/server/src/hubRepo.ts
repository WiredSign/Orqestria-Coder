/**
 * What the Agent Hub's background service needs to know about a project's repository: its head
 * commit, whether it still counts as empty (nothing but a README, licence texts, docs and dot-files),
 * its last commit subjects, how many commits landed since a given one, and a glance at it for the
 * ideas that cannot wait for the project overview.
 */
import { posix } from 'node:path';
import { git } from './git.ts';

export interface RepoFacts {
  /** null: the repository has no commit yet. */
  headSha: string | null;
  /** No file yet that is more than a README, a licence text, Markdown or a dot-file (CI config, .gitignore…). */
  empty: boolean;
  /** Newest first; `date` is the author date in ISO 8601. */
  recentCommits: Array<{ date: string; subject: string }>;
}

const RECENT_COMMITS = 20;
const FIELD_SEPARATOR = '\x1f';
const COMMIT_ID = /^[0-9a-f]{7,64}$/;
const MARKDOWN = /\.(md|markdown)$/;
const LICENCE = /^(licen[sc]e|copying)/;

/** What a glance carries at most: the README's head, lines of grouped paths, a line's length, manifest paths, and all of it. */
const GLANCE_README_CHARS = 4000;
const GLANCE_PATH_LINES = 120;
const GLANCE_LINE_CHARS = 200;
const GLANCE_MANIFESTS = 40;
const GLANCE_CHARS = 8000;
/** Enough of the README's blob for its first GLANCE_README_CHARS characters (UTF-8 takes up to 4 bytes for one). */
const README_BYTES = 4 * GLANCE_README_CHARS;
/** The folder levels the tracked paths are grouped to. */
const GROUP_LEVELS = 2;
/** A README at the root, by its lowercase name: README.md, readme.txt, README… */
const README = /^readme(\.|$)/;
/** Package manifests by their lowercase name; build.gradle and build.gradle.kts go by their start. */
const MANIFESTS = new Set(['package.json', 'composer.json', 'pyproject.toml', 'go.mod', 'cargo.toml', 'pom.xml', 'gemfile', 'requirements.txt']);
const GRADLE = 'build.gradle';
/** Index modes of a regular file; a link or a submodule is not read. */
const REGULAR_FILE = new Set(['100644', '100755']);

/** True for a file that does not make a project more than a fresh one. */
function isBoilerplate(path: string): boolean {
  if (path.split('/').some((segment) => segment.startsWith('.'))) return true;
  const name = posix.basename(path).toLowerCase();
  return MARKDOWN.test(name) || LICENCE.test(name);
}

/** Throws a git error when `repoPath` is not a repository. */
export async function repoFacts(repoPath: string): Promise<RepoFacts> {
  await git(repoPath, ['rev-parse', '--is-inside-work-tree']);
  const head = await git(repoPath, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFailure: true });
  if (head.exitCode !== 0) return { headSha: null, empty: true, recentCommits: [] };
  const [files, log] = await Promise.all([
    git(repoPath, ['ls-files', '-z']),
    git(repoPath, ['log', '-n', String(RECENT_COMMITS), '--format=%aI%x1f%s']),
  ]);
  const recentCommits = log.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf(FIELD_SEPARATOR);
      return { date: line.slice(0, at), subject: line.slice(at + 1) };
    });
  // A list cut at the output bound is too long for an empty repository.
  const empty = !files.truncated && files.stdout.split('\0').filter(Boolean).every(isBoilerplate);
  return { headSha: head.stdout.trim(), empty, recentCommits };
}

/** Commits on HEAD that `sha` does not have; Infinity without a sha, for one the repository does not know, or without a head. */
export async function commitsSince(repoPath: string, sha: string | null): Promise<number> {
  if (sha === null || !COMMIT_ID.test(sha)) return Infinity;
  const count = await git(repoPath, ['rev-list', '--count', `${sha}..HEAD`], { allowFailure: true });
  return count.exitCode === 0 ? Number(count.stdout.trim()) : Infinity;
}

/** A tracked file: its path, index mode and blob. */
interface Tracked { path: string; mode: string; object: string }

/**
 * The tracked files of the index, each once (a file in a merge conflict has a record per stage); a
 * list cut at the output bound loses its last, perhaps partial, record.
 */
async function trackedFiles(repoPath: string): Promise<Tracked[]> {
  const listed = await git(repoPath, ['ls-files', '-s', '-z']);
  const records = listed.stdout.split('\0').filter(Boolean);
  if (listed.truncated) records.pop();
  const files = new Map<string, Tracked>();
  for (const record of records) {
    // "<mode> <object> <stage>\t<path>"
    const tab = record.indexOf('\t');
    const [mode, object] = record.slice(0, Math.max(tab, 0)).split(' ');
    const path = record.slice(tab + 1);
    if (tab > 0 && mode && object && !files.has(path)) files.set(path, { path, mode, object });
  }
  return [...files.values()];
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The text cut to `max` characters (whole characters), and whether it was cut. */
function cutChars(text: string, max: number): { text: string; cut: boolean } {
  const chars = Array.from(text);
  return chars.length <= max ? { text, cut: false } : { text: chars.slice(0, max).join(''), cut: true };
}

/** The root README's head, as git keeps it: a link is not followed, a submodule not read. Null without one. */
async function readmeHead(repoPath: string, files: Tracked[]): Promise<string | null> {
  const rank = (path: string) => (path.toLowerCase() === 'readme.md' ? 0 : 1);
  const readme = files
    .filter((file) => !file.path.includes('/') && README.test(file.path.toLowerCase()) && REGULAR_FILE.has(file.mode))
    .sort((a, b) => rank(a.path) - rank(b.path) || byCodePoint(a.path, b.path))[0];
  if (!readme) return null;
  const blob = await git(repoPath, ['cat-file', 'blob', readme.object], { allowFailure: true, maxBytes: README_BYTES });
  const text = blob.exitCode === 0 || blob.truncated ? blob.stdout.trim() : '';
  if (!text) return null;
  const head = cutChars(text, GLANCE_README_CHARS);
  return `${readme.path}${head.cut ? ` (cut at ${GLANCE_README_CHARS} characters)` : ''}:\n${head.text.trimEnd()}`; // i18n-ignore: model input
}

/**
 * The tracked paths, one line per folder cut to two levels with its count of files, a file at the
 * root on a line of its own, each line at most GLANCE_LINE_CHARS. Over GLANCE_PATH_LINES, the
 * folders with the most files stay and one line counts the rest.
 */
function pathLines(files: Tracked[]): string[] {
  const groups = new Map<string, number>();
  for (const { path } of files) {
    const folders = path.split('/').slice(0, -1);
    const key = folders.length ? `${folders.slice(0, GROUP_LEVELS).join('/')}/` : path;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  let kept = [...groups];
  const over = kept.length > GLANCE_PATH_LINES;
  if (over) kept = kept.sort(([a, n], [b, m]) => m - n || byCodePoint(a, b)).slice(0, GLANCE_PATH_LINES - 1);
  const lines = kept
    .sort(([a], [b]) => byCodePoint(a, b))
    .map(([key, count]) => (key.endsWith('/') ? `${key} (${count} ${count === 1 ? 'file' : 'files'})` : key)) // i18n-ignore: model input
    .map((line) => cutChars(line, GLANCE_LINE_CHARS).text);
  if (over) lines.push(`… and ${groups.size - kept.length} more folders or files`); // i18n-ignore: model input
  return lines;
}

/** The tracked package manifests (package.json, go.mod, build.gradle…), the shallowest first. */
function manifestPaths(files: Tracked[]): string[] {
  const depth = (path: string) => path.split('/').length;
  return files
    .map(({ path }) => path)
    .filter((path) => {
      const name = posix.basename(path).toLowerCase();
      return MANIFESTS.has(name) || name.startsWith(GRADLE);
    })
    .sort((a, b) => depth(a) - depth(b) || byCodePoint(a, b))
    .slice(0, GLANCE_MANIFESTS);
}

/**
 * The repository at a glance, for ideas made before the project overview exists: the root README's
 * first 4 000 characters, the tracked paths grouped to two folder levels (at most 120 lines of 200
 * characters) and the package manifests found, 8 000 characters in all. It is the repository's own
 * text, untrusted. Throws a git error when `repoPath` cannot be read.
 */
export async function repoGlance(repoPath: string): Promise<string> {
  const files = await trackedFiles(repoPath);
  const parts: string[] = [];
  const readme = await readmeHead(repoPath, files);
  if (readme) parts.push(readme);
  const paths = pathLines(files);
  if (paths.length) parts.push(['Tracked files, grouped to two folder levels:', ...paths].join('\n')); // i18n-ignore: model input
  const manifests = manifestPaths(files);
  if (manifests.length) parts.push(['Package manifests:', ...manifests].join('\n')); // i18n-ignore: model input
  const glance = parts.join('\n\n');
  if (glance.length <= GLANCE_CHARS) return glance;
  // Cut at the last line break within the bound, or within a line when there is none.
  const head = cutChars(glance, GLANCE_CHARS).text;
  const at = head.lastIndexOf('\n');
  return (at > 0 ? head.slice(0, at) : head).trimEnd();
}
