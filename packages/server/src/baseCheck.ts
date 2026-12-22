import { randomUUID } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderProbeRunner } from './execution/providerProbe.ts';
import { git, noHooksConfig, pinWorktree } from './git.ts';
import { placePackages } from './testPackages.ts';
import { testEnv } from './testCommand.ts';
import { markedFailures } from './blockReasons.ts';

/**
 * A check that fails on the commit a task started from fails for a reason the task did not bring: a broken
 * default branch (a typecheck, a suite, a lint) is not the task's to fix, and its fix rounds cannot.
 * The same command runs once on that commit, in a folder of its own, and the two outputs are compared.
 */
/** Marks the task that repairs a check the default branch fails: its own failure is its to fix. Machine text, never shown translated. */
export const BASE_REPAIR_MARKER = 'orqestria:base-check-repair';

export type BaseCheckRun = { failed: boolean; output: string; dir: string };

type BaseCheckInput = { projectId: string; repoPath: string; baseSha: string; argv: string[]; taskDir: string; output: string;
  projectKeys?: Record<string, string>; signal?: AbortSignal };

type RunProgram = ProviderProbeRunner['runProgram'];

/**
 * Whether the task's failing output says nothing its base did not: every line of it is in the base's output,
 * once folders and numbers (timings, counts, line positions) are set aside. A failure with no output proves
 * nothing either way, so it stays the task's.
 */
export function sameFailure(task: string, base: string, folders: { task: string; base: string }): boolean {
  const own = failureLines(task, folders.task);
  if (!own.size) return false;
  const inherited = normal(base, folders.base);
  return [...own].every((line) => inherited.has(line));
}

/**
 * Whether a repair of the base's failure moved it on: the task fails only as the base does (sameFailure), and at
 * least one failure the base has is gone. What is left is the base's, for whatever cannot be fixed in the code.
 */
export function fewerFailures(task: string, base: string, folders: { task: string; base: string }): boolean {
  if (!sameFailure(task, base, folders)) return false;
  const own = failureLines(task, folders.task);
  return [...failureLines(base, folders.base)].some((line) => !own.has(line));
}

/**
 * For a check that stops at its first failing part (`npm test --workspaces`, a runner that bails): the task's failure
 * lines the base does not have, when every one of them that names a file names one the base's output never mentions,
 * and the task no longer fails where the base did. The base stopped before those parts, so they say nothing about the task: a repair
 * that got further merges with them recorded. Null when any line could be the task's.
 */
export function beyondBase(task: string, base: string, folders: { task: string; base: string }): string[] | null {
  const own = failureLines(task, folders.task);
  const before = failureLines(base, folders.base);
  const baseText = fold(base, folders.base);
  const fresh = [...own].filter((line) => !before.has(line));
  if (!fresh.length || ![...before].some((line) => !own.has(line))) return null;
  // keyword-ok: machine text, file names in a check's failing lines
  const files = (line: string) => line.match(/[\w.-]*[/\\][\w./\\-]*\w|\b[\w-]+\.[A-Za-z]{1,5}\b/g) ?? [];
  // A line without a file (the error under a failing test) goes with the lines that name one; those must all be unreached.
  const named = fresh.filter((line) => files(line).length > 0);
  return named.length > 0 && named.every((line) => files(line).every((file) => !baseText.includes(file))) ? fresh : null;
}

const normal = (text: string, folder: string) => new Set(fold(text, folder).split('\n').map((line) => line.trim()).filter(Boolean));

/** A check's failing lines with its folder and every number set aside: the same failure reads the same in any task's folder. */
export function failureSignature(output: string, folder: string): string[] {
  return [...failureLines(output, folder)];
}

/** The lines a runner marks as failing carry the failure; the rest (temporary folders, warnings) is noise that differs per run. */
function failureLines(output: string, folder: string): Set<string> {
  const marked = markedFailures(output);
  return marked.length ? normal(marked.join('\n'), folder) : normal(output, folder);
}

function fold(text: string, folder: string): string {
  let out = text;
  for (const path of new Set([folder, real(folder)])) if (path) out = out.split(path).join('<dir>');
  // keyword-ok: machine text, the output of a check command
  // keyword-ok: removing terminal colour codes from machine text
  return out.replace(/\u001b\[[0-9;]*m/g, '').replace(/\d+/g, '#');
}

function real(path: string): string {
  try { return realpathSync(path); } catch { return ''; }
}

/** Runs a check on a base commit once per project, commit and command; parallel askers share the run. */
export class BaseChecks {
  private readonly runs = new Map<string, Promise<BaseCheckRun | null>>();
  private readonly d: { worktreeRoot: string; home: string; runProgram: RunProgram; timeoutMs: number };

  constructor(deps: { worktreeRoot: string; home: string; runProgram: RunProgram; timeoutMs: number }) {
    this.d = deps;
  }

  /** Whether `output`, a failure of `argv` in `taskDir`, is the same failure the base commit already has. */
  async inherited(input: BaseCheckInput): Promise<BaseCheckRun | null> {
    const verdict = await this.compare(input);
    return verdict?.same ? verdict.run : null;
  }

  /**
   * The base's verdict on a failure: the same one (the base's), another one or a pass (the work's own), or null when
   * nothing was compared (no output, a cancelled or unprepared base run).
   */
  async compare(input: BaseCheckInput): Promise<{ run: BaseCheckRun; same: boolean; fewer: boolean; beyond: string[] | null } | null> {
    // A failure with no output has nothing to compare: the base is not run for it.
    if (!input.output.trim()) return null;
    const key = JSON.stringify([input.projectId, input.baseSha, input.argv]);
    let pending = this.runs.get(key);
    if (!pending) {
      pending = this.run(input);
      this.runs.set(key, pending);
      // Only a settled answer is kept: a cancelled or unprepared run is asked again next time.
      // A failed run is not kept either, and its rejection is handled here as well as by the await below.
      void pending.then((run) => { if (!run) this.runs.delete(key); }, () => this.runs.delete(key));
    }
    const run = await pending.catch((error: unknown) => { console.error('base check failed', error); return null; });
    if (!run) return null;
    const folders = { task: input.taskDir, base: run.dir };
    return { run, same: run.failed && sameFailure(input.output, run.output, folders), fewer: run.failed && fewerFailures(input.output, run.output, folders),
      beyond: run.failed ? beyondBase(input.output, run.output, folders) : null };
  }

  private async run(input: { projectId: string; repoPath: string; baseSha: string; argv: string[]; taskDir: string;
    projectKeys?: Record<string, string>; signal?: AbortSignal }): Promise<BaseCheckRun | null> {
    const dir = join(this.d.worktreeRoot, input.projectId, `_base-check-${randomUUID().slice(0, 8)}`);
    try {
      await git(input.repoPath, ['worktree', 'prune'], { allowFailure: true });
      // Hooks off: `worktree add` runs post-checkout, and repository code must not run from Orqestria's own git.
      const added = await git(input.repoPath, [...noHooksConfig(this.d.home), 'worktree', 'add', '--detach', '--quiet', dir, input.baseSha], { allowFailure: true });
      if (added.exitCode !== 0 || input.signal?.aborted) return null;
      pinWorktree(dir, input.repoPath);
      await placePackages(input.repoPath, dir, { signal: input.signal }).catch(() => undefined);
      if (input.signal?.aborted) return null;
      const argv = input.argv.map((arg) => arg.split(input.taskDir).join(dir));
      const ran = await this.d.runProgram(argv[0]!, argv.slice(1), { cwd: dir, env: testEnv(dir, argv), projectKeys: input.projectKeys ?? {},
        timeoutMs: this.d.timeoutMs, signal: input.signal, allowBatch: true, reachesOwnServers: true });
      // Only a check that ran to its own end answers; a stopped or unstarted one says nothing about the base.
      if (ran.cancelled || ran.timedOut || ran.exitCode === null) return null;
      return { failed: ran.exitCode !== 0, output: `${ran.stdout}\n${ran.stderr}`, dir };
    } catch {
      return null;
    } finally {
      await git(input.repoPath, ['worktree', 'remove', '--force', dir], { allowFailure: true }).catch(() => undefined);
      // `force` skips only a missing folder: a process still writing there (ENOTEMPTY) or a locked file must not fail the check.
      try { rmSync(dir, { recursive: true, force: true }); } catch (error) { console.error(`base check folder ${dir} was not removed`, error); }
    }
  }
}

