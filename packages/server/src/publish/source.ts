/**
 * What Publish sends to a host: a commit of the project's repository, never its working tree
 * (design §6.1). Git runs through `git()` (argv, no shell, no hooks); the export is a `git archive`
 * unpacked by `tar`, both by argv, so nothing that is not committed (an uncommitted `.env`, an
 * edit not saved yet) can reach a host.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { m } from '@orqestria/i18n';
import { runProcess } from '@orqestria/providers';
import { DomainError } from '../errors.ts';
import { git } from '../git.ts';
import type { SourceRevision } from './types.ts';

/** An abbreviated or full commit name (SHA-1 or SHA-256): hex only, so it can never read as an option. */
const COMMIT_NAME = /^[0-9a-f]{4,64}$/i;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EXPORT_TIMEOUT_MS = 5 * 60_000;

/**
 * The commit to publish: `sha` when it is given (it must name a commit of the repository), else
 * the tip of `branch`. Its subject, its committer date and its tree hash (the artifact hash of
 * every host but SFTP) come with it.
 */
export async function resolveRevision(repoPath: string, branch: string, sha?: string): Promise<SourceRevision> {
  let full: string;
  if (sha === undefined) {
    const tip = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { allowFailure: true });
    if (tip.exitCode !== 0) throw new DomainError('conflict', m.srv_publish_no_commit(), { reason: 'no_commit' });
    full = tip.stdout.trim();
  } else {
    const unknown = (): DomainError => new DomainError('conflict', m.srv_publish_unknown_commit({ sha }), { reason: 'unknown_commit' });
    if (!COMMIT_NAME.test(sha)) throw unknown();
    const named = await git(repoPath, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { allowFailure: true });
    if (named.exitCode !== 0) throw unknown();
    full = named.stdout.trim();
  }
  const shown = await git(repoPath, ['log', '-1', '--format=%H%x00%T%x00%cI%x00%s', full]);
  const [commit = '', treeHash = '', date = '', subject = ''] = shown.stdout.replace(/\n$/, '').split('\0');
  return { sha: commit, subject, date, treeHash };
}

/** Whether the working tree differs from its commit: a changed, staged or new (not ignored) file. */
export async function hasUncommittedChanges(repoPath: string): Promise<boolean> {
  const status = await git(repoPath, ['status', '--porcelain=v1', '--untracked-files=normal']);
  return status.stdout.trim() !== '';
}

/**
 * Writes the files of commit `sha` into `dir`, and nothing else: the folder is emptied first, so
 * an export again (a retried step) leaves nothing of an earlier one behind. The archive goes to a
 * file beside `dir` (runProcess captures output as text, so it cannot carry a tar between two
 * processes) and is removed after it was unpacked. A `dir` that is the repository, holds it or
 * lies inside it is refused, since emptying it would delete the person's work.
 *
 * A committed symbolic link that leads outside `dir` (or nowhere) is deleted from the export, as the
 * analysis export does (agent.ts, sanitise): a host's CLI may upload what a link points to, and a
 * commit that links to `~/.orqestria/token` must never send it (Ruling 99, M6). A link inside stays.
 */
export async function exportRevision(repoPath: string, sha: string, dir: string): Promise<void> {
  const repo = resolve(repoPath);
  const out = resolve(dir);
  // A caller's bug, never text a person reads.
  if (overlaps(repo, out)) throw new Error(`Refusing to export into ${out}: it overlaps the repository ${repo}`); // i18n-ignore
  if (!FULL_SHA.test(sha)) throw new Error(`Not a full commit sha: ${JSON.stringify(sha)}`); // i18n-ignore
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const archive = join(dirname(out), `.export-${randomUUID()}.tar`);
  try {
    await git(repo, ['archive', '--format=tar', `--output=${archive}`, sha], { timeoutMs: EXPORT_TIMEOUT_MS });
    const unpacked = await runProcess('tar', ['-x', '-f', archive, '-C', out], { cwd: out, timeoutMs: EXPORT_TIMEOUT_MS });
    if (unpacked.exitCode !== 0) {
      throw new Error(`tar could not unpack the export of ${sha}: ${unpacked.stderr.trim().split('\n').at(-1) ?? ''}`); // i18n-ignore
    }
  } finally {
    rmSync(archive, { force: true });
  }
  dropOutwardLinks(out);
}

/** Deletes each symbolic link under `root` that does not lead to something inside it; a link is never followed. */
function dropOutwardLinks(root: string): void {
  const base = realpathSync(root);
  const inside = (path: string): boolean => {
    try {
      const target = realpathSync(path);
      return target === base || target.startsWith(base + sep);
    } catch {
      return false; // Broken, or a loop: nothing it could send.
    }
  };
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (!inside(path)) unlinkSync(path); // The link itself, never what it points to.
      } else if (entry.isDirectory()) {
        walk(path);
      }
    }
  };
  walk(root);
}

/** True when one path is the other or lies inside it. */
function overlaps(a: string, b: string): boolean {
  const inside = (parent: string, child: string): boolean => {
    const path = relative(parent, child);
    return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  };
  return inside(a, b) || inside(b, a);
}
