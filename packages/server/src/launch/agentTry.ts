/**
 * The agent's own try of Open project (spec 4.2): while it works on a task, the agent starts the
 * project from its folder's recipe the way Open does, outside its sandbox, and reads how it went:
 * the app answered (its address and HTTP status), or what failed with the report and the log, or why
 * nothing started. The environment is always given back. The failure reaches the agent that made
 * the recipe, so it can fix it in the same work. One try runs per task at a time. What it returns
 * is model input and stored nowhere, so it stays in English.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { git } from '../git.ts';
import { RECIPE_FILE, RECIPE_FORMAT_FOR_AGENTS } from './recipe.ts';
import type { PreviewStart } from './service.ts';

/** How long one launch_status call waits for a try to settle before it answers "starting". */
export const STATUS_WAIT_MS = 25_000;

export const tryLaunchTool = {
  name: 'try_launch',
  description: [
    'Start this project from a copy of your folder the way the person\'s Open button will, outside your sandbox (nothing in your folder changes, so a reviewer can use it too): the environment from .orqestria/launch.json "environment", then its "steps", then its "services", and check that the app answers (an HTTP status below 500 at its address). Use it after you wrote or changed the launch recipe and prepared the environment (prepare_environment).', // i18n-ignore: model input
    'It returns a tryId; call launch_status with it until state is answered, failed or not_started. A failed try gives the step or service that failed, the report and the end of its log: fix the recipe or the project and try again. The app is stopped again after each try; nothing of it keeps running. Run the application preview through try_launch, which owns its app processes and port. A writing run may start, inspect and stop the short-lived test workers and fixture servers it creates inside its own sandbox; keep that lifecycle within the test and leave other processes alone.', // i18n-ignore: model input
    RECIPE_FORMAT_FOR_AGENTS.join('\n'),
  ].join('\n\n'),
  inputSchema: z.toJSONSchema(z.object({}).strict()),
  // It changes nothing in the folder (it runs a copy), so a read-only reviewer may call it too.
  annotations: { readOnlyHint: true, destructiveHint: false },
};

/**
 * What the specification of a task that makes a project openable (chat.ts startLaunchTask) tells
 * its lead: model input for the speaker, who puts it into the description and the acceptance.
 */
export const LAUNCH_SETUP_BRIEF = [
  'This task makes the project openable with Open project. The tools named here are Orqestria tools of the orqestria_roadmap MCP server (in a tool list their names end with these words), not programs or files. The lead writes the launch recipe in .orqestria/launch.json (its "environment" tools and services, "steps", "services" and "url"; call try_launch once without a recipe to get the format), calls prepare_environment and waits with environment_status, then calls try_launch and launch_status until the state is answered, fixing the recipe or the project after every failed try.', // i18n-ignore: model input
  'Put these into the description for the lead: run the application preview through try_launch, which owns its app processes and port. A writing run may start, inspect and stop the short-lived test workers and fixture servers it creates inside its own sandbox; keep that lifecycle within the test and leave other processes alone. Install project dependencies through recipe steps, not globally; never delete or reset data that is already there. The acceptance includes that try_launch answers below HTTP 500 from the merged recipe; reviewers check that themselves with try_launch, which runs a copy and changes nothing.', // i18n-ignore: model input
].join(' ');

/**
 * What the task that gets to know an existing project (projectDiscovery.ts) adds to the launch brief:
 * the screens as they are today, kept as the project's design proposal. Whether the project has
 * screens a person looks at is the lead's judgement from the project itself. Model input.
 */
export const DISCOVERY_BRIEF = 'This task gets to know a project the person just added with its own code. After try_launch answers, and only when the project has screens a person looks at, the lead opens its main screens with the browser tools, takes a screenshot of each, imports them with import_design_image and proposes a design description of how the project looks today (colours, type, spacing, components, layout) with propose_design_update. It describes what is there; it does not redesign, and it changes nothing the project does. A project without such screens skips this part and says so in its report.'; // i18n-ignore: model input

/**
 * What a writing task run reads when it opened its own local app in the browser while no recipe
 * starts the project (browser/service.ts openNote): the way it started the app goes into the recipe
 * in the same work, so Open project needs no separate task. Model input.
 */
export const OPENABLE_NOTE = [
  `Open project cannot start this project yet: there is no working launch recipe in ${RECIPE_FILE}. You got the app running, so record how in this task: write ${RECIPE_FILE} with the steps and services you used (call try_launch once without a recipe to get the format), then call try_launch and launch_status until it answers, fixing the recipe after a failed try.`, // i18n-ignore: model input
  'The recipe is part of this task\'s change, so reviewers should expect it. Install dependencies through recipe steps, not globally, and never delete or reset data that is already there.', // i18n-ignore: model input
].join(' ');

export const launchStatusInput = z.object({ tryId: z.string().min(1).max(64) }).strict();

export const launchStatusTool = {
  name: 'launch_status',
  description: 'The state of a try_launch of this task: starting (call again), answered (with the address and HTTP status), window (a native app opened its window: its title and size), device (a mobile app started on a virtual phone: its app id), failed (with the failed step or service, the report and the log) or not_started (with the reason). Waits up to 25 seconds for a starting try to settle.', // i18n-ignore: model input
  inputSchema: z.toJSONSchema(launchStatusInput),
  annotations: { readOnlyHint: true, destructiveHint: false },
};

export type LaunchTry =
  | { id: string; workItemId: string; state: 'starting' }
  | { id: string; workItemId: string; state: 'answered'; url: string; status: number | null }
  /** A native app (a service of kind `app`) opened its window. */
  | { id: string; workItemId: string; state: 'window'; title: string; width: number; height: number }
  /** A mobile app (a service with a `device`) started on a virtual phone. */
  | { id: string; workItemId: string; state: 'device'; app: string }
  | { id: string; workItemId: string; state: 'failed'; failed: string; report: string; log: string }
  | { id: string; workItemId: string; state: 'not_started'; reason: string; programs?: string[] };

export interface LaunchTriesDeps {
  launch: { startForPreview(projectId: string, workItemId: string, signal: AbortSignal, options?: { cwd?: string }): Promise<PreviewStart>; release(environmentId: string, token?: string): Promise<void> };
  /**
   * A copy of the task folder as it is now (its uncommitted edits and new files included), in a
   * folder the agent cannot see, where the try runs: the try never puts back or removes anything in
   * the agent's own folder, and what Open places there (a .env, a database copy) stays out of its reach.
   */
  snapshot?: (projectId: string, workItemId: string) => Promise<{ cwd: string; dispose: () => Promise<void> }>;
  /** The HTTP status the app's address gives now, or null when it does not answer. */
  status?: (url: string) => Promise<number | null>;
  /** A try that answered below HTTP 500, with its report (English, stored): the run it was asked in gets it as evidence. */
  answered?: (input: { workItemId: string; runId: string; report: string }) => void;
}

const KEEP_TRIES = 50;

/**
 * What the agent reads of a try: its id as `tryId`, and the rest as it is. A try that did not
 * answer also says where the recipe goes and its format: only then does the agent need it, so no
 * other run's prompt carries it.
 */
export function tryView(found: LaunchTry): object {
  const { id, workItemId: _task, ...rest } = found;
  const help = found.state === 'failed' || found.state === 'not_started' ? { recipeFile: RECIPE_FILE, recipeFormat: RECIPE_FORMAT_FOR_AGENTS.join('\n') } : {};
  // A program the person installs (an engine, an editor from its maker) is their cost and scope call, not the agent's to work around.
  const person = found.state === 'not_started' && found.programs?.length
    ? { personStep: `${found.programs.join(', ')} is missing on this computer and only the person can install it or show where it is (Open project: Locate). Do not download, install or replace it yourself, and do not rewrite the recipe around it: ask the person whether to install it, since that is their cost and scope decision, then try again.` } // i18n-ignore: model input
    : {};
  return { tryId: id, ...rest, ...help, ...person };
}

async function httpStatus(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    await res.body?.cancel();
    return res.status;
  } catch {
    return null;
  }
}

/**
 * A detached worktree at `target` holding `folder` as it is now: HEAD plus every change and new file
 * git sees there (ignored ones left out), committed through a separate index so the folder, its
 * index and its branch stay as they are. `dispose` removes the copy.
 */
export async function snapshotWorktree(repoPath: string, folder: string, target: string): Promise<{ cwd: string; dispose: () => Promise<void> }> {
  const env = {
    GIT_INDEX_FILE: `${target}.index`,
    GIT_AUTHOR_NAME: 'Orqestria', GIT_AUTHOR_EMAIL: 'orqestria@localhost', GIT_COMMITTER_NAME: 'Orqestria', GIT_COMMITTER_EMAIL: 'orqestria@localhost',
  }; // i18n-ignore: git identity of a throwaway commit
  await mkdir(dirname(target), { recursive: true });
  try {
    await git(folder, ['read-tree', 'HEAD'], { env });
    await git(folder, ['add', '-A'], { env });
    const tree = (await git(folder, ['write-tree'], { env })).stdout.trim();
    const commit = (await git(folder, ['commit-tree', tree, '-p', 'HEAD', '-m', 'agent try'], { env })).stdout.trim(); // i18n-ignore: a throwaway commit message
    await git(repoPath, ['worktree', 'add', '--detach', '--quiet', target, commit]);
  } finally {
    await rm(env.GIT_INDEX_FILE, { force: true });
  }
  return {
    cwd: target,
    dispose: async () => {
      await git(repoPath, ['worktree', 'remove', '--force', target], { allowFailure: true });
      await rm(target, { recursive: true, force: true });
    },
  };
}

export class LaunchTries {
  private readonly d: LaunchTriesDeps;
  private readonly tries = new Map<string, LaunchTry>();
  /** The tries still starting, by id, so the end of their run stops them. */
  private readonly running = new Map<string, AbortController>();

  constructor(d: LaunchTriesDeps) {
    this.d = d;
  }

  /** Starts a try for the task (asked in `runId`, when a run asks), or returns the one still starting. */
  start(projectId: string, workItemId: string, runId?: string): LaunchTry {
    const running = [...this.tries.values()].find((t) => t.workItemId === workItemId && t.state === 'starting');
    if (running) return running;
    const id = randomUUID();
    const begun: LaunchTry = { id, workItemId, state: 'starting' };
    this.tries.set(id, begun);
    while (this.tries.size > KEEP_TRIES) this.tries.delete(this.tries.keys().next().value!);
    const controller = new AbortController();
    this.running.set(id, controller);
    void this.run(projectId, begun, controller.signal).then((done) => {
      this.tries.set(id, done);
      const report = runId && done.state === 'answered' && done.status !== null && done.status < 500
        ? `Open project's try of the task folder (as the lead left it) answered with HTTP ${done.status} at ${done.url}.`
        : runId && done.state === 'window' ? `Open project's try of the task folder (as the lead left it) opened the app's window "${done.title}" (${done.width}×${done.height}).`
          : runId && done.state === 'device' ? `Open project's try of the task folder (as the lead left it) installed and started the app ${done.app} on a virtual phone.` : null;
      if (runId && report) {
        try {
          this.d.answered?.({ workItemId, runId, report });
        } catch (error) {
          console.error('launch: could not record an agent try as evidence', error);
        }
      }
    }).finally(() => this.running.delete(id));
    return begun;
  }

  /** The task's run ended: its tries stop, so none outlives the work that asked for it. */
  cancel(workItemId: string): void {
    for (const [id, controller] of this.running) {
      if (this.tries.get(id)?.workItemId === workItemId) controller.abort();
    }
  }

  job(id: string): LaunchTry | null {
    return this.tries.get(id) ?? null;
  }

  /** The try once it settled, or as it is after `waitMs`. */
  async settled(id: string, waitMs = STATUS_WAIT_MS): Promise<LaunchTry | null> {
    const deadline = Date.now() + waitMs;
    while (this.tries.get(id)?.state === 'starting' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    return this.job(id);
  }

  private async run(projectId: string, begun: Extract<LaunchTry, { state: 'starting' }>, signal: AbortSignal): Promise<LaunchTry> {
    const { id, workItemId } = begun;
    const failed = (error: unknown): LaunchTry => ({ id, workItemId, state: 'not_started', reason: error instanceof Error ? error.message : String(error) });
    let copy: { cwd: string; dispose: () => Promise<void> } | null = null;
    let start: PreviewStart | null = null;
    try {
      copy = this.d.snapshot ? await this.d.snapshot(projectId, workItemId) : null;
      start = await this.d.launch.startForPreview(projectId, workItemId, signal, copy ? { cwd: copy.cwd } : {});
      if (start.state === 'running') return { id, workItemId, state: 'answered', url: start.url, status: await (this.d.status ?? httpStatus)(start.url) };
      if (start.state === 'window') return { id, workItemId, state: 'window', title: start.window.title, width: start.window.width, height: start.window.height };
      if (start.state === 'device') return { id, workItemId, state: 'device', app: start.app };
      if (start.state === 'failed') return { id, workItemId, state: 'failed', failed: start.failed, report: start.report, log: start.log };
      return { id, workItemId, state: 'not_started', reason: start.reason, ...(start.programs ? { programs: start.programs } : {}) };
    } catch (error) {
      return failed(error);
    } finally {
      // Only this try's own start: never one that began after it (the Preview phase's, the person's Open).
      if (start && 'environmentId' in start && start.environmentId) {
        await this.d.launch.release(start.environmentId, start.token).catch((error: unknown) => console.error('launch: could not give an agent try back', error));
      }
      await copy?.dispose().catch((error: unknown) => console.error('launch: could not remove an agent try\'s copy', error));
    }
  }
}
