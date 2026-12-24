/**
 * The try-out (design 2026-10-21-real-tryout): the Preview phase starts the task's app the way Open
 * project does, photographs the screens the change shows on, stops it, and says what it found. Only
 * what certainly comes from the change is sent back to the developer:
 *
 * - a start failure Open project traces to the branch (`sendBack`), or whose log names a file the
 *   branch changed;
 * - a screen the developer named that answers with a server error (HTTP 500 or above) or throws an
 *   uncaught error, while the home page (the control, photographed only then) does not. When the
 *   home page fails the same way, the whole app is failing, which a machine problem (a database that
 *   is down, an expired key) causes as often as a change: it is said, not sent back;
 * - a named screen the page did not show: it answers with an error of its own (HTTP 4xx), a sign-in page opens
 *   instead, or what the developer said must be visible or done is not (the control cannot excuse these);
 * - a named screen that loads but breaks its layout as measured (layoutProbe.ts: sideways
 *   scrolling, a broken image, unreadable text), at a width where the control does not.
 *
 * A project with its own `settings.preview` command keeps today's runner (preview.ts), judged the
 * same way. Default screens (the developer named none) are never sent back. Reports, reasons and
 * findings are in English: they are stored and read by agents.
 */
import { m } from '@orqestria/i18n';
import { redact, runProcess } from '@orqestria/providers';
import type { ProviderProbeRunner } from './execution/providerProbe.ts';
import { git } from './git.ts';
import type { PreviewStart } from './launch/service.ts';
import { KeyedMutex } from './locks.ts';
import { previewReport, resolvePreview, sizesFor, smallSizes, unexpectedStatus, type CaptureInput, type PreviewOutcome, type PreviewSettings, type Screen, type Shot, type SmallSizes } from './preview.ts';
import type { Project } from './projects.ts';
import { needsApp, runApiCheck, runBrowserCheck, runCommandCheck, runTestCheck, type CheckOutcome } from './roadmap/checks.ts';
import { maskOutcome, stepsFor, type CheckLogin, type EarlyLogin } from './roadmap/login.ts';
import type { BrowserStep, CheckDef } from './roadmap/types.ts';

/** What the try-out needs of Open project (LaunchService). */
export interface LaunchLike {
  hasRecipe(project: Project, cwd?: string): boolean;
  startForPreview(projectId: string, workItemId: string, signal: AbortSignal, options?: { cwd?: string; signIn?: Record<string, string> }): Promise<PreviewStart>;
  release(environmentId: string): Promise<void>;
}

/** What the try-out needs of the screenshots (PreviewService). */
export interface PreviewsLike {
  enabled(): boolean;
  capture(input: CaptureInput): Promise<Shot[]>;
  run(input: { settings: PreviewSettings; cwd: string; repoPath: string; screens: Screen[]; signal: AbortSignal }): Promise<PreviewOutcome>;
}

export type TryoutPlan = { via: 'launch'; paths: string[]; mobile: SmallSizes } | { via: 'runner'; settings: PreviewSettings };

/**
 * `detail` and `evidence` are English, for the report and the developer. For the person's line a
 * sent-back verdict also says which `screen` (its title) and `status` (null for an uncaught error),
 * or which `step` of the start failed; `content` is set when the page answered but did not show the screen.
 * `screens` are checked again even when the developer no longer names them: those the app itself fails on. One whose
 * declaration may be what is wrong (a path that is not there, a missing role) is left to the corrected list.
 */
export type TryoutVerdict =
  | { kind: 'shown' }
  | { kind: 'app_failing'; detail: string }
  | { kind: 'not_started'; reason: string }
  | { kind: 'sent_back'; cause: 'start' | 'screen'; detail: string; evidence: string; screens: Screen[]; screen?: string; status?: number | null; step?: string; layout?: true; content?: true };

/** A Roadmap check and how it went (roadmap/checks.ts). */
export interface CheckResult { def: CheckDef; outcome: CheckOutcome }

/** How the try-out runs Roadmap checks (tests replace them). */
export interface CheckRunners {
  browser: (def: Extract<CheckDef, { kind: 'browser' }>, options: { baseUrl: string; signal: AbortSignal; before?: BrowserStep[]; mask?: string[] }) => Promise<CheckOutcome>;
  api: (def: Extract<CheckDef, { kind: 'api' }>, options: { baseUrl: string; signal: AbortSignal; before?: BrowserStep[]; mask?: string[] }) => Promise<CheckOutcome>;
  test: (def: Extract<CheckDef, { kind: 'test' }>, options: { cwd: string; signal: AbortSignal }) => Promise<CheckOutcome>;
  command: (def: Extract<CheckDef, { kind: 'command' }>, options: { cwd: string; signal: AbortSignal }) => Promise<CheckOutcome>;
}

export const DEFAULT_CHECK_RUNNERS: CheckRunners = {
  browser: (def, options) => runBrowserCheck(def, options),
  api: (def, options) => runApiCheck(def, options),
  test: (def, options) => runTestCheck(def, { ...options, run: runProcess }),
  command: (def, options) => runCommandCheck(def, { ...options, run: runProcess }),
};

export interface TryoutResult {
  /** The report next to the pictures. */
  report: string;
  /** The Roadmap checks run on the app (and in the worktree); absent when there were none to run. */
  checks?: CheckResult[];
  /** The pictures to keep: the named screens, and the control when it was taken. */
  shots: Shot[];
  url: string | null;
  verdict: TryoutVerdict;
}

/** A page no app has: when the home page is itself a named screen, the app still answers it (404) unless the whole app fails. */
const NOT_FOUND_PATH = '/orqestria-try-out-control';

/** The control page: the home page, or a page no app has when the home page is named. */
function controlFor(screens: Screen[]): Screen {
  return screens.some((s) => s.path === '/')
    ? { path: NOT_FOUND_PATH, title: 'Not-found page (control)', click: [], waitFor: null }
    : { path: '/', title: 'Home page (control)', click: [], waitFor: null };
}

const serverError = (shot: Shot): boolean => shot.status !== null && shot.status >= 500;
const assertionError = (shot: Shot): boolean => (shot.assertionErrors?.length ?? 0) > 0;
const thrown = (shot: Shot): boolean => (shot.pageErrors?.length ?? 0) > 0;
const failing = (shot: Shot): boolean => unexpectedStatus(shot) || thrown(shot) || assertionError(shot);
/** The app failed, whatever the declaration says about the screen. */
const appError = (shot: Shot): boolean => (serverError(shot) && unexpectedStatus(shot)) || thrown(shot);
const blockingLayout = (shot: Shot) => (shot.layout ?? []).filter((finding) => finding.blocking);

/** The named screen the control failed the same way as: a server error for a server error, the same uncaught error for one. */
function sameWay(failed: Shot[], control: Shot[]): Shot | undefined {
  return failed.find((shot) => (serverError(shot) && control.some(serverError))
    || (shot.pageErrors ?? []).some((message) => control.some((c) => (c.pageErrors ?? []).includes(message))));
}

/** The dev server of today's runner ended on its own (preview.ts DevServer), so its output says why. */
const DEV_SERVER_STOPPED = /^The dev server stopped /;

/** The files the branch changed since it left the default branch; [] when git cannot tell. */
export async function changedFiles(cwd: string, defaultBranch: string): Promise<string[]> {
  if (defaultBranch === '' || defaultBranch.startsWith('-')) return [];
  const base = await git(cwd, ['merge-base', `refs/heads/${defaultBranch}`, 'HEAD'], { allowFailure: true });
  if (base.exitCode !== 0) return [];
  const diff = await git(cwd, ['diff', '--name-only', base.stdout.trim(), 'HEAD', '--'], { allowFailure: true });
  return diff.exitCode === 0 ? diff.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
}

/** The first changed file a log names as a whole path (`src/app.ts`, not `src/app.tsx`); null when none. */
export function namesChangedFile(log: string, files: string[]): string | null {
  for (const file of files) {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^\\w.-])${escaped}(?![\\w-]|\\.\\w)`, 'm').test(log)) return file;
  }
  return null;
}

/** One line per failing shot, for the developer: where, what the page answered, what it threw. */
function evidenceOf(shots: Shot[]): string {
  return shots.map((shot) => {
    const parts = [
      shot.status !== null ? `HTTP ${shot.status}` : null,
      shot.pageErrors?.length ? `uncaught: ${shot.pageErrors.join(' | ')}` : null,
      shot.assertionErrors?.length ? `assertion: ${shot.assertionErrors.join(' | ')}` : null,
      shot.consoleErrors.length ? `console: ${shot.consoleErrors.slice(0, 3).join(' | ')}` : null,
      ...blockingLayout(shot).map((finding) => `${finding.rule}: ${finding.detail}`),
    ];
    return `- ${shot.screen.title} (${shot.screen.path}, ${shot.viewport}${shot.screen.state ? `, ${shot.screen.state} state` : ''}): ${parts.filter(Boolean).join('; ')}`;
  }).join('\n');
}

const whatFailed = (shot: Shot): string =>
  unexpectedStatus(shot)
    ? `HTTP ${shot.status}${shot.screen.expectStatus !== undefined ? ` instead of ${shot.screen.expectStatus}` : ''}`
    : thrown(shot)
      ? 'an uncaught error'
      : (shot.assertionErrors?.[0] ?? 'a failed screen assertion');

export class TryoutService {
  private readonly d: {
    previews: PreviewsLike;
    /** Open project; null until the runtime has built it (it comes after the orchestrator). */
    launch?: () => LaunchLike | null;
    /** For tests: the files the branch changed. */
    changedFiles?: (cwd: string, defaultBranch: string) => Promise<string[]>;
    /** For tests: how Roadmap checks run. */
    checkRunners?: CheckRunners;
    /** The same credential-isolated project runner used by the standard testing phase. */
    runProgram?: ProviderProbeRunner['runProgram'];
    /** A throwaway copy of the task's folder (snapshotWorktree): where an app with its own data files may get a test user. */
    copy?: (project: Project, cwd: string) => Promise<{ cwd: string; dispose: () => Promise<void> }>;
    /** Makes a test user for the checks that need one (roadmap/login.ts): in the settings before the start, or in the running app. */
    login?: Pick<CheckLogin, 'prepare'> & Partial<Pick<CheckLogin, 'beforeStart'>>;
  };
  private readonly lock = new KeyedMutex();

  constructor(d: TryoutService['d']) {
    this.d = d;
  }

  /** An authorized project verification can be repeated after repair, as its normal test suite can. */
  usesProjectVerification(def: CheckDef): boolean {
    return !this.d.checkRunners && Boolean(this.d.runProgram) && (def.kind === 'test' || def.kind === 'command');
  }

  private checkRunners(projectKeys: Record<string, string> = {}): CheckRunners {
    if (this.d.checkRunners) return this.d.checkRunners;
    const host = this.d.runProgram;
    if (!host) return DEFAULT_CHECK_RUNNERS;
    const run: ProviderProbeRunner['runProgram'] = (binary, args, options) => host(binary, args, { ...options, projectKeys, reachesOwnServers: true });
    const safe = (text: string) => redact(Object.values(projectKeys).filter(Boolean).sort((a, b) => b.length - a.length)
      .reduce((value, secret) => value.replaceAll(secret, '••••'), text));
    const masked = (outcome: CheckOutcome): CheckOutcome => ({ ...outcome,
      log: outcome.log.slice(-30).map(line => safe(line).slice(-2000)), reason: outcome.reason === null ? null : safe(outcome.reason),
      ...(outcome.execution ? { execution: { ...outcome.execution, argv: outcome.execution.argv.map(token => safe(token).slice(0, 2000)) } } : {}) });
    return { ...DEFAULT_CHECK_RUNNERS,
      test: async (def, options) => masked(await runTestCheck(def, { ...options, run, projectVerification: true })),
      command: async (def, options) => masked(await runCommandCheck(def, { ...options, run, projectVerification: true })),
    };
  }

  /** How the project is tried out; null when it is not (screenshots off, `settings.preview: false`, nothing to start it with). */
  planFor(project: Project, cwd = project.repoPath): TryoutPlan | null {
    if (!this.d.previews.enabled()) return null;
    const raw = project.settings.preview;
    if (raw === false || raw === null) return null;
    const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    const settings = resolvePreview(project);
    // A preview command of the project's own is the person's: today's runner.
    if (settings?.source === 'settings') return { via: 'runner', settings };
    if (this.d.launch?.()?.hasRecipe(project, cwd)) {
      return { via: 'launch', paths: settings?.paths ?? pathsOf(given), mobile: smallSizes(given?.mobile) };
    }
    return settings ? { via: 'runner', settings } : null;
  }

  /**
   * Tries the change out, one try-out at a time. `named`: the developer named the screens (a failing
   * default screen is never sent back). The environment is always given back before this returns.
   */
  run(input: TryoutInput): Promise<TryoutResult> {
    return this.lock.run('tryout', async () => {
      const plan = this.planFor(input.project, input.cwd);
      if (!plan) return withChecks({ report: 'Not tried out: screenshots are off, or the project has nothing to start it with.', shots: [], url: null, verdict: { kind: 'not_started', reason: m.srv_roadmap_check_no_start() } }, input.checks);
      const changed = await (this.d.changedFiles ?? changedFiles)(input.cwd, input.project.defaultBranch).catch(() => [] as string[]);
      const result = plan.via === 'launch' ? await this.viaLaunch(input, plan, changed) : await this.viaRunner(input, plan.settings, changed);
      return withChecks(result, input.checks);
    });
  }

  /**
   * A project with nothing to start or photograph (no try-out plan): its Roadmap checks that need no
   * app, test and command checks, run in the worktree as in a try-out. Browser and API checks never come here.
   */
  async runWithoutApp(input: { cwd: string; checks: CheckDef[]; signal: AbortSignal; projectKeys?: Record<string, string> }): Promise<{ report: string; checks: CheckResult[] }> {
    const checks = await runCheckList(input.checks, this.checkRunners(input.projectKeys), { baseUrl: null, cwd: input.cwd, signal: input.signal, notStarted: m.srv_roadmap_check_no_start(), login: null });
    const result = withChecks({ report: 'Not tried out: the project has nothing to start, so only the Roadmap checks that need no app ran.', shots: [], url: null, verdict: { kind: 'shown' }, checks }, input.checks);
    return { report: result.report, checks: result.checks ?? [] };
  }

  /**
   * Runs the Roadmap checks while the app answers at `baseUrl` (null: it was not started, so only test
   * checks run, in the worktree). A check that needs a signed-in user waits for a test user (design §7.5).
   */
  private async runChecks(input: TryoutInput & { throwaway?: boolean }, baseUrl: string | null, notStarted: string, dbCopy = false, env: NodeJS.ProcessEnv = {}, early: EarlyLogin | null = null): Promise<CheckResult[]> {
    const checks = input.checks ?? [];
    const needsLogin = baseUrl !== null && checks.some((def) => def.login && needsApp(def));
    const login = !needsLogin ? null : early ? early.login
      : this.d.login ? await this.d.login.prepare(input.project, { cwd: input.cwd, ...(input.throwaway ? { throwaway: true } : {}), dbCopy, env, signal: input.signal, roles: rolesNamed([], checks) }) : { reason: m.srv_roadmap_login_unavailable() };
    return runCheckList(checks, this.checkRunners(input.projectKeys), { baseUrl, cwd: input.cwd, signal: input.signal, notStarted, login });
  }

  private async viaLaunch(input: TryoutInput, plan: Extract<TryoutPlan, { via: 'launch' }>, changed: string[]): Promise<TryoutResult> {
    const launch = this.d.launch?.();
    if (!launch) return { report: 'Not tried out: Open project is not available.', shots: [], url: null, verdict: { kind: 'not_started', reason: m.srv_roadmap_check_launch_unavailable() } };
    const started = Date.now();
    // A sign-in the app keeps in its settings is made before it starts (roadmap/login.ts).
    const screensSignIn = input.screens.some((screen) => screen.signedIn);
    const signsIn = this.d.login && (screensSignIn || (input.checks ?? []).some((def) => def.login && needsApp(def)));
    // Without the copy the app still runs in the task's folder; only the test user may be missing, and the report says so.
    // What a screen's steps change in the app's data goes with the copy too: the next check starts from the same data.
    const copy = signsIn || input.screens.some((screen) => screen.click.length || screen.steps?.length) ? await this.d.copy?.(input.project, input.cwd).catch((error: unknown) => { console.error('tryout: could not copy the folder', error); return undefined; }) : undefined;
    try {
      return await this.inFolder(input, plan, changed, launch, { cwd: copy?.cwd ?? input.cwd, throwaway: copy !== undefined, signsIn: Boolean(signsIn), screensSignIn, started });
    } finally {
      await copy?.dispose().catch((error: unknown) => console.error('tryout: could not remove the folder copy', error));
    }
  }

  /** `viaLaunch` in the folder the app runs from: the task's own, or a throwaway copy of it when something signs in. */
  private async inFolder(input: TryoutInput, plan: Extract<TryoutPlan, { via: 'launch' }>, changed: string[], launch: LaunchLike,
    { cwd, throwaway, signsIn, screensSignIn, started }: { cwd: string; throwaway: boolean; signsIn: boolean; screensSignIn: boolean; started: number }): Promise<TryoutResult> {
    const folder = { cwd, ...(throwaway ? { throwaway } : {}) };
    const early = this.d.login?.beforeStart && signsIn ? await this.d.login.beforeStart(input.project, { cwd, signal: input.signal }) : null;
    const start = await launch.startForPreview(input.project.id, input.workItemId, input.signal, { ...(throwaway ? { cwd } : {}), ...(early && Object.keys(early.env).length > 0 ? { signIn: early.env } : {}) });
    let environmentId = 'environmentId' in start ? start.environmentId : undefined;
    const giveBack = async () => {
      const id = environmentId;
      environmentId = undefined;
      if (id) await launch.release(id).catch((error: unknown) => console.error('tryout: could not give the environment back', error));
    };
    try {
      if (start.state === 'not_started') {
        return { report: `Not tried out: ${start.reason}`, shots: [], url: null, verdict: { kind: 'not_started', reason: start.reason } };
      }
      if (start.state === 'window') {
        // A web try-out photographs pages; a native app's window is checked by the agents with the app tools.
        const reason = m.srv_launch_tryout_window({ title: start.window.title });
        return { report: `Not tried out: ${reason}`, shots: [], url: null, verdict: { kind: 'not_started', reason } };
      }
      if (start.state === 'device') {
        const reason = m.srv_launch_tryout_device({ app: start.app });
        return { report: `Not tried out: ${reason}`, shots: [], url: null, verdict: { kind: 'not_started', reason } };
      }
      if (start.state === 'failed') {
        // Only what the failed process printed after it ended on its own can name the change's file:
        // not the command line, Orqestria's own lines, or a readiness timeout.
        const named = start.sendBack || !start.exited ? null : namesChangedFile(start.log, changed);
        const report = `The app did not start (Open project's recipe).\n\n${start.report}`;
        if (start.sendBack || named) {
          const why = named ? `Its output names ${named}, which this change changed.` : 'Open project traces it to what this change changed.';
          return { report, shots: [], url: null, verdict: { kind: 'sent_back', cause: 'start', detail: firstLine(start.report), evidence: `${start.report}\n\n${why}`, screens: [], step: start.failed } };
        }
        return { report, shots: [], url: null, verdict: { kind: 'not_started', reason: firstLine(start.report) } };
      }
      const sizes = sizesFor(plan.mobile);
      const controlScreen = controlFor(input.screens);
      // One test sign-in for the screens behind the app's sign-in and for the checks that need one.
      const login = !screensSignIn ? null : early ? early.login
        : this.d.login ? await this.d.login.prepare(input.project, { ...folder, dbCopy: start.dbCopy, env: start.env, signal: input.signal, roles: rolesNamed(input.screens, (input.checks ?? []).filter(needsApp)) }) : { reason: m.srv_roadmap_login_unavailable() };
      const signIn = !login ? undefined : 'before' in login ? { steps: login.before, ...(login.roles ? { roles: login.roles } : {}) } : { reason: login.reason };
      let shots: Shot[];
      try {
        shots = await this.d.previews.capture({ baseUrl: start.url, screens: input.screens, ...sizes, signal: input.signal, ...(signIn ? { signIn } : {}) });
        const control = this.needsControl(shots, input) ? await this.d.previews.capture({ baseUrl: start.url, screens: [controlScreen], ...sizes, signal: input.signal }) : [];
        shots = [...shots, ...control];
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { report: `Not tried out: ${reason}`, shots: [], url: start.url, verdict: { kind: 'not_started', reason } };
      }
      const verdict = this.judge(shots, input, controlScreen);
      // Browser and API checks use the running app. Test and command checks start their own programs
      // (a test server, a browser suite), which would find the app's ports, files and services taken:
      // they run once the environment is given back.
      const all = input.checks ?? [];
      const withApp = await this.runChecks({ ...input, ...folder, checks: all.filter(needsApp) }, start.url, '', start.dbCopy, start.env, login ? { env: {}, login } : early);
      await giveBack();
      const own = await this.runChecks({ ...input, checks: all.filter((def) => !needsApp(def)) }, null, '');
      const pending = { app: [...withApp], own: [...own] };
      const checks = all.flatMap((def) => (needsApp(def) ? pending.app : pending.own).shift() ?? []);
      const report = previewReport({
        heading: `Try-out of ${start.url} (started with Open project's recipe).`,
        outcome: { url: start.url, shots, error: null, log: '', durationMs: Date.now() - started },
        screensFrom: input.named ? 'lead' : 'defaults',
      });
      return { report: withVerdict(report, verdict), shots, url: start.url, verdict, checks };
    } finally {
      await giveBack();
    }
  }

  private async viaRunner(input: TryoutInput, settings: PreviewSettings, changed: string[]): Promise<TryoutResult> {
    // The dev server stops when the runner returns, so the control is taken with the named screens and kept only when needed.
    const controlScreen = controlFor(input.screens);
    const outcome = await this.d.previews.run({ settings, cwd: input.cwd, repoPath: input.project.repoPath, screens: input.named ? [...input.screens, controlScreen] : input.screens, signal: input.signal, ...(input.projectKeys ? { projectKeys: input.projectKeys } : {}) });
    if (outcome.error) {
      // Only a dev server that ended on its own can name the change's file in what it printed.
      const named = DEV_SERVER_STOPPED.test(outcome.error) ? namesChangedFile(outcome.log, changed) : null;
      const report = previewReport({ settings, outcome, screensFrom: input.named ? 'lead' : 'defaults' });
      if (named) {
        const step = settings.command.join(' ');
        return { report, shots: [], url: outcome.url, verdict: { kind: 'sent_back', cause: 'start', detail: step, evidence: `${outcome.error}\n\nLast output of the dev server:\n${outcome.log.trim().split('\n').slice(-40).join('\n')}\n\nIt names ${named}, which this change changed.`, screens: [], step } };
      }
      return { report, shots: [], url: outcome.url, verdict: { kind: 'not_started', reason: outcome.error } };
    }
    const own = outcome.shots.filter((shot) => shot.screen !== controlScreen);
    const shots = this.needsControl(own, input) ? outcome.shots : own;
    const verdict = this.judge(shots, input, controlScreen);
    const report = previewReport({ settings, outcome: { ...outcome, shots }, screensFrom: input.named ? 'lead' : 'defaults' });
    // The project's own preview command stops its dev server before this returns: only test checks run.
    const checks = await this.runChecks(input, null, m.srv_roadmap_check_preview_unreachable());
    return { report: withVerdict(report, verdict), shots, url: outcome.url, verdict, checks };
  }

  /** A named screen failed: the control tells the app from the change. */
  private needsControl(shots: Shot[], input: { named: boolean }): boolean {
    return input.named && shots.some((shot) => failing(shot) || blockingLayout(shot).length > 0);
  }

  private judge(shots: Shot[], input: { named: boolean }, controlScreen: Screen): TryoutVerdict {
    if (!input.named) return { kind: 'shown' };
    const failed = shots.filter((shot) => shot.screen !== controlScreen && failing(shot));
    const control = shots.filter((shot) => shot.screen === controlScreen);
    if (failed.length === 0) return this.judgeLayout(shots, control, controlScreen);
    const shared = sameWay(failed, control);
    if (shared) {
      return { kind: 'app_failing', detail: `${whatFailed(shared)} on the ${controlScreen.title.toLowerCase()} too` };
    }
    const first = failed.find(appError) ?? failed[0]!;
    const own = appError(first);
    return {
      kind: 'sent_back',
      cause: 'screen',
      detail: `${first.screen.title} (${whatFailed(first)})`,
      evidence: [evidenceOf(failed),
        ...(own ? [`The ${controlScreen.title.toLowerCase()} does not fail this way, so this comes from the change: make these screens load without a server error or an uncaught error.`] : []),
        ...(failed.some((shot) => !appError(shot)) ? ['A page that answers is not yet the screen you named. Make it show and do what the screen list says. When the list itself is wrong, correct it: the path, "signedIn" or the role that reaches the page, the steps, what must be visible, or "expectStatus" for a screen that is an error page.'] : []),
      ].join('\n\n'),
      screens: [...new Set(failed.filter(appError).map((shot) => shot.screen))],
      screen: first.screen.title,
      status: unexpectedStatus(first) ? first.status : null,
      ...(!own && !unexpectedStatus(first) ? { content: true as const } : {}),
    };
  }

  /**
   * Measured layout problems (layoutProbe.ts) of the named screens. One the control page has at the
   * same width (a shared header that overflows) is the app's, not the change's: it is only reported.
   */
  private judgeLayout(shots: Shot[], control: Shot[], controlScreen: Screen): TryoutVerdict {
    const shared = (shot: Shot, rule: string) => control.some((c) => c.viewport === shot.viewport && blockingLayout(c).some((f) => f.rule === rule));
    const failed = shots.filter((shot) => shot.screen !== controlScreen)
      .map((shot) => ({ ...shot, layout: blockingLayout(shot).filter((finding) => !shared(shot, finding.rule)) }))
      .filter((shot) => shot.layout.length > 0);
    if (failed.length === 0) return { kind: 'shown' };
    const first = failed[0]!;
    return {
      kind: 'sent_back',
      cause: 'screen',
      detail: `${first.screen.title} (${first.layout[0]!.rule})`,
      evidence: `${evidenceOf(failed)}\n\nThe try-out measured these on the page; the ${controlScreen.title.toLowerCase()} does not have them, so they come from the change: make the content fit the screen, the images load and the text readable.`,
      screens: [...new Set(failed.map((shot) => shot.screen))],
      screen: first.screen.title,
      status: null,
      layout: true,
    };
  }
}

export interface TryoutInput {
  project: Project;
  workItemId: string;
  cwd: string;
  screens: Screen[];
  named: boolean;
  signal: AbortSignal;
  /** The Roadmap checks of the task's lead (roadmap/checks.ts), run after the screens. */
  checks?: CheckDef[];
  /** The project keys (projectKeys.ts), for the project's own preview command. */
  projectKeys?: Record<string, string>;
}

/** The roles that screens and checks sign in as by name (true signs in as the first test user). */
export const rolesNamed = (screens: Array<{ signedIn?: true | string }>, checks: CheckDef[]): string[] =>
  [...new Set([...screens.map((s) => s.signedIn), ...checks.map((c) => c.login)].filter((role): role is string => typeof role === 'string'))];

const notRun = (reason: string): CheckOutcome => ({ result: 'not_run', log: [], failedStep: null, reason, pictures: [] });

/**
 * Runs checks in order: test and command checks in `cwd`, browser and API checks on the app at `baseUrl` (null: it
 * did not start, `notStarted` says why). A check that needs a signed-in user logs in first with the
 * run's test user in an isolated browser session; its log and reason never show the user's values.
 */
export async function runCheckList(checks: CheckDef[], runners: CheckRunners, input: { baseUrl: string | null; cwd: string; signal: AbortSignal; notStarted: string; login: { before: BrowserStep[]; mask: string[]; roles?: Record<string, BrowserStep[]> } | { reason: string } | null }): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const def of checks) {
    if (input.signal.aborted) break;
    let outcome: CheckOutcome;
    if (def.kind === 'test') outcome = await runners.test(def, { cwd: input.cwd, signal: input.signal });
    else if (def.kind === 'command') outcome = await runners.command(def, { cwd: input.cwd, signal: input.signal });
    else if (input.baseUrl === null) outcome = notRun(input.notStarted);
    else if (def.login && (!input.login || 'reason' in input.login)) outcome = notRun(input.login && 'reason' in input.login ? input.login.reason : m.srv_roadmap_login_required());
    else {
      const steps = def.login && input.login && 'before' in input.login ? stepsFor(input.login, def.login) : null;
      const mask = input.login && 'mask' in input.login ? input.login.mask : [];
      if (steps && 'reason' in steps) outcome = notRun(steps.reason);
      else {
        const options = { baseUrl: input.baseUrl, signal: input.signal, ...(steps ? { before: steps, mask } : {}) };
        const run = def.kind === 'browser' ? await runners.browser(def, options) : await runners.api(def, options);
        outcome = steps ? maskOutcome(run, mask) : run;
      }
    }
    results.push({ def, outcome });
  }
  return results;
}

/**
 * The result with every check accounted for (a try-out that did not start ran none of them), and the
 * report's last line saying how they went.
 */
function withChecks(result: TryoutResult, checks: CheckDef[] | undefined): TryoutResult {
  if (!checks?.length) return result;
  const done = result.checks ?? [];
  const reason = result.verdict.kind === 'not_started' ? result.verdict.reason : m.srv_roadmap_check_tryout_ended();
  const all = checks.map((def, i) => done[i] ?? { def, outcome: notRun(reason) });
  const count = (r: CheckOutcome['result']) => all.filter((c) => c.outcome.result === r).length;
  const lines = [`Roadmap checks: ${count('passed')} passed, ${count('failed')} failed, ${count('not_run')} not run.`];
  for (const { def, outcome } of all) {
    if (outcome.result !== 'passed') {
      lines.push(`- ${def.criterionId} (${def.kind}): ${outcome.result === 'failed' ? `step ${(outcome.failedStep ?? 0) + 1} failed: ` : 'not run: '}${outcome.reason ?? ''}`);
      if (outcome.log.length) lines.push(outcome.log.slice(-12).join('\n').slice(-4000));
    }
    if (outcome.execution) lines.push(`Execution: ${JSON.stringify(outcome.execution)}`);
  }
  return { ...result, report: `${result.report}\n\n${lines.join('\n')}`, checks: all };
}

function pathsOf(given: Record<string, unknown> | null): string[] {
  const paths = Array.isArray(given?.paths) ? given.paths.filter((p): p is string => typeof p === 'string' && p.startsWith('/')) : [];
  return paths.length ? paths : ['/'];
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? text;
}

/** The report with what the try-out found, as its last lines. */
function withVerdict(report: string, verdict: TryoutVerdict): string {
  switch (verdict.kind) {
    case 'sent_back':
      return `${report}\n\nSent back to the developer: ${verdict.detail}.`;
    case 'app_failing':
      return `${report}\n\nEvery page answers with an error (${verdict.detail}): this looks like the machine or a service, so nothing was sent back.`;
    default:
      return report;
  }
}
