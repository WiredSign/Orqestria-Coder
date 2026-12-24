/**
 * The try-out (tryout.ts): how a project is tried out, and what a try-out's result means. Only what
 * certainly comes from the change goes back to the developer: a start failure Open project traces to
 * the branch, or whose log names a file the branch changed; a screen the change shows that answers
 * with a server error or throws, while the home page does not.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PreviewStart } from '../src/launch/service.ts';
import type { CaptureInput, PreviewOutcome, Screen, Shot } from '../src/preview.ts';
import type { Project } from '../src/projects.ts';
import { namesChangedFile, TryoutService, type LaunchLike, type PreviewsLike } from '../src/tryout.ts';

const project = (settings: Record<string, unknown> = {}): Project => ({
  id: 'p1', name: 'Shop', repoPath: '/nowhere', defaultBranch: 'main', priority: 0, settings, status: 'active', createdAt: '', updatedAt: '',
});
const screen = (path: string, title = path): Screen => ({ path, title, click: [], waitFor: null });
const SETTINGS = screen('/settings', 'Settings');
const HOME = screen('/', 'Home');

/** Answers per path: an HTTP status, and uncaught page errors. */
type Answers = Record<string, { status: number | null; pageErrors?: string[]; consoleErrors?: string[]; error?: string }>;

function shotsFor(input: CaptureInput, answers: Answers): Shot[] {
  return input.screens.flatMap((s) => input.viewports.map((viewport): Shot => {
    const a = answers[s.path] ?? { status: 200 };
    return { screen: s, viewport, url: `http://app${s.path}`, png: Buffer.from('png'), status: a.status, error: a.error ?? null, consoleErrors: a.consoleErrors ?? [], pageErrors: a.pageErrors ?? [] };
  }));
}

function previews(answers: Answers = {}, enabled = true): PreviewsLike & { captured: string[][] } {
  const captured: string[][] = [];
  return {
    captured,
    enabled: () => enabled,
    capture: vi.fn(async (input: CaptureInput) => {
      captured.push(input.screens.map((s) => s.path));
      return shotsFor(input, answers);
    }),
    run: vi.fn(async (): Promise<PreviewOutcome> => ({ url: 'http://dev', shots: [], error: null, log: '', durationMs: 1 })),
  };
}

function launch(start: PreviewStart, recipe = true): LaunchLike & { released: string[] } {
  const released: string[] = [];
  return {
    released,
    hasRecipe: () => recipe,
    startForPreview: vi.fn(async () => start),
    release: vi.fn(async (id: string) => {
      released.push(id);
    }),
  };
}

const RUNNING: PreviewStart = { state: 'running', environmentId: 'e1', url: 'http://app', dbCopy: false, env: {} };

function service(p: PreviewsLike, l: LaunchLike | null, changed: string[] = []): TryoutService {
  return new TryoutService({ previews: p, launch: () => l, changedFiles: async () => changed });
}

const run = (t: TryoutService, screens: Screen[], named = true, settings: Record<string, unknown> = {}) =>
  t.run({ project: project(settings), workItemId: 'w1', cwd: '/w', screens, named, signal: new AbortController().signal });

describe('planFor', () => {
  it('uses the host target folder for a task recipe and keeps the default checkout when no folder is given', async () => {
    const l = launch(RUNNING);
    const hasRecipe = vi.spyOn(l, 'hasRecipe').mockImplementation((_project, cwd) => cwd === '/w');
    const t = service(previews(), l);
    expect(t.planFor(project())).toBeNull();
    expect(hasRecipe).toHaveBeenLastCalledWith(project(), '/nowhere');
    expect(t.planFor(project(), '/w')).toMatchObject({ via: 'launch' });
    expect((await run(t, [HOME])).verdict).toMatchObject({ kind: 'shown' });
    expect(l.startForPreview).toHaveBeenCalledOnce();
    expect(t.planFor(project({ preview: false }), '/w')).toBeNull();
    expect(service(previews({}, false), l).planFor(project(), '/w')).toBeNull();
  });

  it('tries out through Open project when the project has a recipe, else with today’s runner', () => {
    const l = launch(RUNNING);
    expect(service(previews(), l).planFor(project())).toEqual({ via: 'launch', paths: ['/'], mobile: 'responsive' });
    expect(service(previews(), l).planFor(project({ preview: { paths: ['/shop'], mobile: true } }))).toEqual({ via: 'launch', paths: ['/shop'], mobile: true });
    // An explicit preview command is the person's: today's runner.
    expect(service(previews(), l).planFor(project({ preview: { command: ['npm', 'run', 'serve'] } }))).toMatchObject({ via: 'runner', settings: { command: ['npm', 'run', 'serve'] } });
    expect(service(previews(), l).planFor(project({ preview: false }))).toBeNull();
    expect(service(previews({}, false), l).planFor(project())).toBeNull();
    expect(service(previews(), launch(RUNNING, false)).planFor(project())).toBeNull();
  });
});

describe('a start that fails', () => {
  it('goes back when Open project says it is the task’s', async () => {
    const l = launch({ state: 'failed', environmentId: 'e1', sendBack: true, report: 'The service serve failed.\nCommand: php artisan serve', log: 'Fatal error', failed: 'serve', exited: true });
    const result = await run(service(previews(), l), [SETTINGS]);
    expect(result.verdict).toMatchObject({ kind: 'sent_back', cause: 'start', step: 'serve' });
    expect(result.verdict.kind === 'sent_back' && result.verdict.evidence).toContain('The service serve failed.');
    expect(l.released).toEqual(['e1']);
  });

  it('goes back when what the ended process printed names a file the branch changed, and not otherwise', async () => {
    const log = 'Error: Cannot find module\n    at /w/src/app.ts:12:3';
    const failed = (text: string, exited = true): PreviewStart => ({ state: 'failed', environmentId: 'e1', sendBack: false, report: 'The service web failed.\nCommand: node src/app.ts', log: text, failed: 'web', exited });
    expect((await run(service(previews(), launch(failed(log)), ['src/app.ts']), [SETTINGS])).verdict).toMatchObject({ kind: 'sent_back', cause: 'start', step: 'web' });
    expect((await run(service(previews(), launch(failed('at /w/src/app.tsx:1:1')), ['src/app.ts']), [SETTINGS])).verdict).toMatchObject({ kind: 'not_started' });
    // A readiness timeout is the machine's, whatever the output says; and the command line in the report never counts.
    expect((await run(service(previews(), launch(failed(log, false)), ['src/app.ts']), [SETTINGS])).verdict).toMatchObject({ kind: 'not_started' });
    expect((await run(service(previews(), launch(failed('nothing useful')), ['src/app.ts']), [SETTINGS])).verdict).toMatchObject({ kind: 'not_started' });
  });

  it('is a machine problem otherwise, and so is a start that never began', async () => {
    const l = launch({ state: 'not_started', reason: 'Port 4412 is in use.', environmentId: 'e1' });
    const result = await run(service(previews(), l), [SETTINGS]);
    expect(result.verdict).toEqual({ kind: 'not_started', reason: 'Port 4412 is in use.' });
    expect(l.released).toEqual(['e1']);
  });
});

describe('screens', () => {
  it('shows the pictures when the named screens load', async () => {
    const p = previews();
    const l = launch(RUNNING);
    const result = await run(service(p, l), [SETTINGS]);
    expect(result.verdict).toEqual({ kind: 'shown' });
    expect(p.captured).toEqual([['/settings']]);
    expect(result.shots.map((s) => s.viewport)).toEqual(['desktop', 'tablet', 'mobile']);
    expect(l.released).toEqual(['e1']);
  });

  it('sends back a named screen with a server error when the home page loads', async () => {
    const p = previews({ '/settings': { status: 500 } });
    const result = await run(service(p, launch(RUNNING)), [SETTINGS]);
    expect(result.verdict).toMatchObject({ kind: 'sent_back', cause: 'screen', screens: [SETTINGS], screen: 'Settings', status: 500 });
    if (result.verdict.kind === 'sent_back') {
      expect(result.verdict.detail).toBe('Settings (HTTP 500)');
      expect(result.verdict.evidence).toContain('HTTP 500');
    }
    // The control is photographed only because a named screen failed.
    expect(p.captured).toEqual([['/settings'], ['/']]);
  });

  it('calls it the app failing only when the control fails the same way', async () => {
    expect((await run(service(previews({ '/settings': { status: 500 }, '/': { status: 502 } }), launch(RUNNING)), [SETTINGS])).verdict).toMatchObject({ kind: 'app_failing' });
    // A home page that throws its own script error says nothing about the settings page's server error.
    expect((await run(service(previews({ '/settings': { status: 500 }, '/': { status: 200, pageErrors: ['analytics failed'] } }), launch(RUNNING)), [SETTINGS])).verdict)
      .toMatchObject({ kind: 'sent_back', cause: 'screen' });
    // The same uncaught error everywhere is the app's.
    expect((await run(service(previews({ '/settings': { status: 200, pageErrors: ['key expired'] }, '/': { status: 200, pageErrors: ['key expired'] } }), launch(RUNNING)), [SETTINGS])).verdict)
      .toMatchObject({ kind: 'app_failing' });
  });

  it('sends back an uncaught error in the page, not a console error or a page that does not answer', async () => {
    expect((await run(service(previews({ '/settings': { status: 200, pageErrors: ['TypeError: x is undefined'] } }), launch(RUNNING)), [SETTINGS])).verdict)
      .toMatchObject({ kind: 'sent_back', cause: 'screen' });
    expect((await run(service(previews({ '/settings': { status: 200, consoleErrors: ['404 favicon'] } }), launch(RUNNING)), [SETTINGS])).verdict).toEqual({ kind: 'shown' });
    expect((await run(service(previews({ '/settings': { status: null, error: 'Timeout 30000ms exceeded' } }), launch(RUNNING)), [SETTINGS])).verdict).toEqual({ kind: 'shown' });
  });

  it('checks a failing home page against a page no app has, and never sends back a default screen', async () => {
    const p = previews({ '/': { status: 500 } });
    expect((await run(service(p, launch(RUNNING)), [HOME])).verdict).toMatchObject({ kind: 'sent_back', cause: 'screen', status: 500 });
    expect(p.captured).toEqual([['/'], ['/orqestria-try-out-control']]);
    // The database is down: even the not-found page fails.
    expect((await run(service(previews({ '/': { status: 500 }, '/orqestria-try-out-control': { status: 500 } }), launch(RUNNING)), [HOME])).verdict).toMatchObject({ kind: 'app_failing' });
    expect((await run(service(previews({ '/': { status: 500 } }), launch(RUNNING)), [HOME], false)).verdict).toEqual({ kind: 'shown' });
  });

  it('with today’s runner, sends back only a dev server that ended naming a changed file', async () => {
    const runner = (error: string, log: string): PreviewsLike => ({ ...previews(), run: vi.fn(async () => ({ url: 'http://dev', shots: [], error, log, durationMs: 1 })) });
    const own = { preview: { command: ['node', 'server.mjs'] } };
    const crashed = await run(service(runner('The dev server stopped (exit 1) before it answered', 'at src/app.ts:3'), launch(RUNNING), ['src/app.ts']), [SETTINGS], true, own);
    expect(crashed.verdict).toMatchObject({ kind: 'sent_back', cause: 'start', step: 'node server.mjs' });
    const noChrome = await run(service(runner('Google Chrome was not found', 'at src/app.ts:3'), launch(RUNNING), ['src/app.ts']), [SETTINGS], true, own);
    expect(noChrome.verdict).toEqual({ kind: 'not_started', reason: 'Google Chrome was not found' });
  });

  it('gives the environment back when the capture throws', async () => {
    const p = previews();
    p.capture = vi.fn(async () => {
      throw new Error('Google Chrome was not found');
    });
    const l = launch(RUNNING);
    const result = await run(service(p, l), [SETTINGS]);
    expect(result.verdict).toEqual({ kind: 'not_started', reason: 'Google Chrome was not found' });
    expect(l.released).toEqual(['e1']);
  });
});

describe('screens behind the app\'s sign-in', () => {
  const ADMIN: Screen = { ...screen('/admin', 'Admin'), signedIn: true };
  const STEPS = [{ goto: '/admin/login' }, { fill: 'Password', value: 'pw' }, { click: 'Sign in' }];

  it('signs in with the run\'s test sign-in made before the start when the app keeps it in its settings', async () => {
    const p = previews();
    const l = launch(RUNNING);
    const beforeStart = vi.fn(async () => ({ env: { ADMIN_PASSWORD_HASH: 'h' }, login: { before: STEPS, mask: ['pw'], values: { password: 'pw' } } }));
    const prepare = vi.fn();
    const t = new TryoutService({ previews: p, launch: () => l, changedFiles: async () => [], login: { beforeStart, prepare } });
    await run(t, [HOME, ADMIN]);
    expect(beforeStart).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
    expect(l.startForPreview).toHaveBeenCalledWith('p1', 'w1', expect.anything(), { signIn: { ADMIN_PASSWORD_HASH: 'h' } });
    expect(vi.mocked(p.capture).mock.calls[0]![0].signIn).toEqual({ steps: STEPS });
  });

  it('makes the test user in the running app when the sign-in lives in its database', async () => {
    const p = previews();
    const l = launch(RUNNING);
    const prepare = vi.fn(async () => ({ before: STEPS, mask: ['pw'], values: { password: 'pw' } }));
    const t = new TryoutService({ previews: p, launch: () => l, changedFiles: async () => [], login: { beforeStart: vi.fn(async () => null), prepare } });
    await run(t, [ADMIN]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(vi.mocked(p.capture).mock.calls[0]![0].signIn).toEqual({ steps: STEPS });
  });

  it('tries a screen behind the sign-in out in a throwaway copy of the folder, and removes it after', async () => {
    const p = previews();
    const l = launch(RUNNING);
    const dispose = vi.fn(async () => undefined);
    const copy = vi.fn(async () => ({ cwd: '/copy', dispose }));
    const prepare = vi.fn(async () => ({ before: STEPS, mask: ['pw'], values: { password: 'pw' } }));
    const beforeStart = vi.fn(async () => null);
    const t = new TryoutService({ previews: p, launch: () => l, changedFiles: async () => [], copy, login: { beforeStart, prepare } });
    await run(t, [ADMIN]);
    expect(l.startForPreview).toHaveBeenCalledWith('p1', 'w1', expect.anything(), { cwd: '/copy' });
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cwd: '/copy', throwaway: true }));
    expect(dispose).toHaveBeenCalledOnce();
    // Steps that act on the app change its data: a copy as well.
    await run(t, [{ ...HOME, click: ['Count'] }]);
    expect(copy).toHaveBeenCalledTimes(2);
    // Nothing signs in or acts: the task's own folder, as before.
    await run(t, [HOME]);
    expect(copy).toHaveBeenCalledTimes(2);
    expect(l.startForPreview).toHaveBeenLastCalledWith('p1', 'w1', expect.anything(), {});
  });

  it('asks for the roles the screens name and hands each role\'s sign-in to the capture', async () => {
    const p = previews();
    const staff = [{ goto: '/staff/login' }];
    const prepare = vi.fn(async () => ({ before: STEPS, mask: ['pw'], values: { password: 'pw' }, roles: { manager: STEPS, staff } }));
    const t = new TryoutService({ previews: p, launch: () => launch(RUNNING), changedFiles: async () => [], login: { beforeStart: vi.fn(async () => null), prepare } });
    await run(t, [ADMIN, { ...screen('/today', 'Today'), signedIn: 'staff' }]);
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ roles: ['staff'] }));
    expect(vi.mocked(p.capture).mock.calls[0]![0].signIn).toEqual({ steps: STEPS, roles: { manager: STEPS, staff } });
  });

  it('tells the capture why there is no sign-in, and asks for none when no screen needs one', async () => {
    const p = previews();
    const t = new TryoutService({ previews: p, launch: () => launch(RUNNING), changedFiles: async () => [], login: { beforeStart: vi.fn(async () => null), prepare: vi.fn(async () => ({ reason: 'no recipe' })) } });
    await run(t, [ADMIN]);
    expect(vi.mocked(p.capture).mock.calls[0]![0].signIn).toEqual({ reason: 'no recipe' });
    const q = previews();
    const beforeStart = vi.fn();
    await run(new TryoutService({ previews: q, launch: () => launch(RUNNING), changedFiles: async () => [], login: { beforeStart, prepare: vi.fn() } }), [HOME]);
    expect(beforeStart).not.toHaveBeenCalled();
    expect(vi.mocked(q.capture).mock.calls[0]![0].signIn).toBeUndefined();
  });
});

describe('namesChangedFile', () => {
  it('finds a changed path in a log at a path boundary', () => {
    expect(namesChangedFile('at file:///w/src/app.ts:3:9', ['src/app.ts'])).toBe('src/app.ts');
    expect(namesChangedFile('./src/app.ts(12,3): error TS2304', ['src/app.ts'])).toBe('src/app.ts');
    expect(namesChangedFile('in server.mjs line 3', ['server.mjs'])).toBe('server.mjs');
    expect(namesChangedFile('at /w/src/app.tsx:1', ['src/app.ts'])).toBeNull();
    expect(namesChangedFile('at /w/src/app.ts.map', ['src/app.ts'])).toBeNull();
    expect(namesChangedFile('all good', ['src/app.ts'])).toBeNull();
  });
});

// 2026-12-17: a Playwright suite run as a command check started its own server on the port the try-out
// app still held ("Port 4173 is already in use"), and the run was sent back three times for it.
describe('Roadmap checks during a try-out', () => {
  it('runs the checks that start their own program after the try-out app is given back, in the order given', async () => {
    const l = launch(RUNNING);
    const seen: Array<{ check: string; appUp: boolean }> = [];
    const ok = { result: 'passed' as const, log: [], pictures: [], failedStep: null, reason: null };
    const record = (check: string) => { seen.push({ check, appUp: l.released.length === 0 }); return ok; };
    const t = new TryoutService({ previews: previews(), launch: () => l, changedFiles: async () => [], checkRunners: {
      browser: async (def) => record(`browser ${def.criterionId}`),
      api: async (def) => record(`api ${def.criterionId}`),
      test: async (def) => record(`test ${def.criterionId}`),
      command: async (def) => record(`command ${def.criterionId}`),
    } });
    const checks = [
      { criterionId: 'e2e', kind: 'command' as const, argv: ['npm', 'run', 'test:e2e'] },
      { criterionId: 'page', kind: 'browser' as const, steps: [] },
      { criterionId: 'unit', kind: 'test' as const, file: 'a.test.ts', name: 'adds' },
      { criterionId: 'list', kind: 'api' as const, requests: [] },
    ];
    const result = await t.run({ project: project(), workItemId: 'w1', cwd: '/w', screens: [HOME], named: true, signal: new AbortController().signal, checks });
    expect(seen).toEqual([
      { check: 'browser page', appUp: true }, { check: 'api list', appUp: true },
      { check: 'command e2e', appUp: false }, { check: 'test unit', appUp: false },
    ]);
    expect(result.checks!.map((c) => c.def.criterionId)).toEqual(['e2e', 'page', 'unit', 'list']);
    expect(l.released).toEqual(['e1']);
  });
});
