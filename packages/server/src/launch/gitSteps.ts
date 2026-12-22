/**
 * The git steps main mode offers before it starts the person's own checkout (spec "Main mode"):
 * commit or stash what they have changed, switch to the default branch, fast-forward from the
 * upstream, and count the migrations still pending.
 *
 * These run in `repoPath`, the person's own folder, so they differ from Orqestria's merges in
 * `integration.ts`: the person's own identity is retained. Hooks and signing programs are off:
 * a project must not execute host code while the trusted git process can write its metadata. Nothing
 * here merges or rebases, and nothing fetches except `pullFastForward`, which is what the person
 * agreed to.
 *
 * A step that cannot go on throws a `LaunchError` of fault `environment`: whatever stopped it (a
 * hook, a clash with local changes, diverged history) is about the person's checkout, not a task.
 */
import { m, verbatim, type LocalizedString } from '@orqestria/i18n';
import { runProcess } from '@orqestria/providers';
import type { ProgramOptions, ProviderProbeRunner } from '../execution/providerProbe.ts';
import { destructiveDatabaseCommand } from '../testCommand.ts';
import { git, parseStatus } from '../git.ts';
import type { GitResult } from '../git.ts';
import { LaunchError } from './workspace.ts';

export interface BranchState {
  /** The checked-out branch; null on a detached HEAD. */
  branch: string | null;
  /** Paths with changes, tracked or untracked. */
  dirty: string[];
  /** Commits the upstream has that this branch has not, as of the last fetch; 0 when there is no upstream. */
  behind: number;
  hasUpstream: boolean;
}

/** Hooks (a linter, a test run) and signing can take a while; staging a big tree too. */
const COMMIT_TIMEOUT_MS = 5 * 60_000;
const PULL_TIMEOUT_MS = 2 * 60_000;
const MIGRATION_CHECK_TIMEOUT_MS = 2 * 60_000;

const UPSTREAM = ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'];

function firstLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

/** What to tell the person when a git command failed: its first line of complaint (git's own words), or how it ended. */
function failure(result: GitResult): LocalizedString {
  const said = firstLine(result.stderr) ?? firstLine(result.stdout);
  if (said !== null) return verbatim(said);
  return result.exitCode === null ? m.srv_launch_git_not_finished() : m.srv_launch_git_exit_code({ code: result.exitCode });
}

/** Like `failure`, but for commands whose stderr opens with advice: the `fatal:` or `error:` line says what went wrong. */
function failureSkippingHints(result: GitResult): LocalizedString {
  const lines = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const named = lines.find((line) => /^(fatal|error):/.test(line)) ?? lines.find((line) => !line.startsWith('hint:'));
  return named === undefined ? failure(result) : verbatim(named.replace(/^(fatal|error):\s*/, ''));
}

/** Runs git and turns a failure into a LaunchError that says which step it was: `failed` words it around git's reason. */
async function step(repoPath: string, failed: (reason: LocalizedString) => LocalizedString, args: string[], timeoutMs?: number): Promise<GitResult> {
  const result = await git(repoPath, args, { allowFailure: true, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  if (result.exitCode !== 0) throw new LaunchError(failed(failure(result)), 'environment');
  return result;
}

async function currentBranch(repoPath: string): Promise<string | null> {
  const result = await step(repoPath, (reason) => m.srv_launch_git_branch_failed({ path: repoPath, reason }), ['branch', '--show-current']);
  return result.stdout.trim() || null;
}

/** The upstream's short name (`origin/main`), or null when the branch has none (or HEAD is detached). */
async function upstreamName(repoPath: string): Promise<string | null> {
  const result = await git(repoPath, UPSTREAM, { allowFailure: true });
  return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

/** Where the checkout stands. Reads only: it fetches nothing, so `behind` is as of the last fetch. */
export async function branchState(repoPath: string): Promise<BranchState> {
  const branch = await currentBranch(repoPath);
  const status = await step(repoPath, (reason) => m.srv_launch_git_status_failed({ path: repoPath, reason }), ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const dirty = parseStatus(status.stdout).map((entry) => entry.path);
  const hasUpstream = (await upstreamName(repoPath)) !== null;
  let behind = 0;
  if (hasUpstream) {
    const count = await step(repoPath, (reason) => m.srv_launch_git_behind_failed({ reason }), ['rev-list', '--count', 'HEAD..@{u}']);
    behind = Number.parseInt(count.stdout.trim(), 10) || 0;
  }
  return { branch, dirty, behind, hasUpstream };
}

/** Stages and commits with the person's identity, with no repository hooks or signing program. */
export async function commitAll(repoPath: string, message: string): Promise<void> {
  if (!message.trim()) throw new LaunchError(m.srv_launch_git_commit_no_message(), 'environment');
  await step(repoPath, (reason) => m.srv_launch_git_stage_failed({ reason }), ['add', '--all'], COMMIT_TIMEOUT_MS);
  const staged = await git(repoPath, ['diff', '--cached', '--quiet'], { allowFailure: true });
  if (staged.exitCode === 0) throw new LaunchError(m.srv_launch_git_nothing_to_commit(), 'environment');
  if (staged.exitCode !== 1) throw new LaunchError(m.srv_launch_git_staged_check_failed({ reason: failure(staged) }), 'environment');
  // `-m <message>` takes the next argument as the message even when it starts with a dash.
  await step(repoPath, (reason) => m.srv_launch_git_commit_failed({ reason }), ['-c', 'commit.gpgsign=false', 'commit', '-m', message], COMMIT_TIMEOUT_MS);
}

/**
 * Puts every change, untracked files included, into a stash named after the branch it was taken from.
 * The stash message is an argument to git and stays in the repository, so it is not translated.
 */
export async function stashAll(repoPath: string): Promise<void> {
  const branch = (await currentBranch(repoPath)) ?? 'detached HEAD';
  await step(repoPath, (reason) => m.srv_launch_git_stash_failed({ reason }), ['stash', 'push', '--include-untracked', '-m', `Orqestria: before opening ${branch}`], COMMIT_TIMEOUT_MS);
}

/** Switches to a branch. `switch`, not `checkout`: it takes a branch name only, never a file or a commit to detach onto. */
export async function checkout(repoPath: string, branch: string): Promise<void> {
  if (!branch || branch.startsWith('-')) throw new LaunchError(m.srv_launch_git_not_a_branch({ branch }), 'environment');
  const result = await git(repoPath, ['switch', branch], { allowFailure: true });
  if (result.exitCode !== 0) throw new LaunchError(m.srv_launch_git_switch_failed({ branch, reason: failure(result) }), 'environment');
}

/** `git pull --ff-only`. When it cannot fast-forward it stops and says so: no merge, no rebase. */
export async function pullFastForward(repoPath: string): Promise<void> {
  const upstream = await upstreamName(repoPath);
  if (!upstream) {
    const branch = await currentBranch(repoPath);
    throw new LaunchError(branch === null ? m.srv_launch_git_no_upstream_detached() : m.srv_launch_git_no_upstream({ branch }), 'environment');
  }
  // `--no-rebase` is explicit so that no git version lets a `pull.rebase` setting turn a diverged history into a rebase.
  const result = await git(repoPath, ['pull', '--ff-only', '--no-rebase'], { allowFailure: true, timeoutMs: PULL_TIMEOUT_MS });
  if (result.exitCode !== 0) {
    throw new LaunchError(m.srv_launch_git_pull_failed({ upstream, reason: failureSkippingHints(result) }), 'environment');
  }
}

/**
 * Runs the recipe's migration check (an argv list, no shell) in `cwd` and counts the stdout lines
 * that match its pattern. The command's own output stays out of the error: it may name a database.
 */
export async function pendingMigrations(cwd: string, check: { run: string[]; pattern: string }, programs?: Pick<ProviderProbeRunner, 'runProgram'>, access: Pick<ProgramOptions, 'allowedLoopbackPorts' | 'readPaths' | 'writePaths' | 'applicationEnv'> = {}): Promise<number> {
  if (destructiveDatabaseCommand(check.run)) throw new LaunchError(m.execution_policy_launch_unsafe(), 'environment');
  const [binary, ...args] = check.run;
  if (!binary) throw new LaunchError(m.srv_launch_check_no_command(), 'environment');
  let pattern: RegExp;
  try {
    pattern = new RegExp(check.pattern);
  } catch {
    throw new LaunchError(m.srv_launch_check_bad_pattern(), 'environment');
  }
  const result = await (programs ? programs.runProgram.bind(programs) : runProcess)(binary, args, { cwd, timeoutMs: MIGRATION_CHECK_TIMEOUT_MS, ...access });
  if (result.exitCode !== 0) {
    const message = result.timedOut
      ? m.srv_launch_check_timed_out({ command: binary, minutes: MIGRATION_CHECK_TIMEOUT_MS / 60_000 })
      : result.exitCode === null
        ? m.srv_launch_check_not_run({ command: binary })
        : m.srv_launch_check_exit_code({ command: binary, code: result.exitCode });
    throw new LaunchError(message, 'environment');
  }
  return result.stdout.split(/\r?\n/).filter((line) => pattern.test(line)).length;
}
