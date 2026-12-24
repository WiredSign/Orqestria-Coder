/**
 * The Preview phase (preview.ts): after the tests the orchestrator starts the worktree's dev
 * server, photographs the screens the lead named and keeps the pictures; the worktree is left as
 * it was found. The browser is replaced by a capturer here, except in the one test that drives
 * the installed Chrome.
 */
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, win32 } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { withPreview } from '../src/orchestrator.ts';
import { parseFidelity } from '../src/orchestrator/designFidelity.ts';
import { captureWithChrome, detectCommand, extractLocalUrl, findChrome, linkDependencies, parseScreens, previewReport, resolvePreview, runPreview, safePath, type Capturer, type CaptureInput, type PreviewHost, type PreviewSettings } from '../src/preview.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { TryoutService, type TryoutVerdict } from '../src/tryout.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  for (const s of servers.splice(0)) s.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const screensFence = (value: unknown) => `\n\`\`\`orqestria-screens\n${JSON.stringify(value)}\n\`\`\``;

/**
 * A dev server as a project has one: it listens on PORT and prints its address like Vite. It also
 * writes a cache file and touches the README, which the preview must put back.
 */
const DEV_SERVER = `
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
if (process.env.DEV_FAIL) { console.error('Error: Cannot find module vite'); process.exit(1); }
writeFileSync('dev-cache.log', 'started\\n');
appendFileSync('README.md', 'touched by the dev server\\n');
const port = Number(process.env.PORT);
createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>' + req.url + '</h1>'); })
  .listen(port, '127.0.0.1', () => console.log('\\u001b[32m  ➜  Local:\\u001b[39m   http://localhost:' + port + '/'));
`;

/** Records what it was asked and whether the dev server answered meanwhile. */
function fakeCapture() {
  const calls: Array<CaptureInput & { answered: boolean }> = [];
  const capture: Capturer = async (input) => {
    const answered = await fetch(input.baseUrl).then((r) => r.ok, () => false);
    calls.push({ ...input, answered });
    return input.viewports.flatMap((viewport) => input.screens.map((screen) => ({
      screen, viewport, url: new URL(screen.path, input.baseUrl).href, png: screen.path === '/broken' ? null : PNG,
      status: 200, error: screen.path === '/broken' ? 'Timeout 30000ms exceeded' : null, consoleErrors: [],
    })));
  };
  return { capture, calls };
}

/** The lead's calls in a phase (the fixture answers the reuse check before them; makeRuntime). */
const work = (backend: ScriptedBackend, phase: string) => backend.calls.filter((c) => c.role === 'lead' && c.phase === phase);

async function setup(options: { script: ScriptFn; preview?: unknown; capture?: Capturer; launch?: unknown }) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script: options.script });
  // These scripted runtimes can inspect the screenshots attached by Preview. An unknown or
  // text-only catalog is intentionally refused by the adaptive capability checks.
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'live', reason: 'test',
    options: adapter.modelOptions([...adapter.knownModels]).map(option => ({ ...option, inputModalities: ['text', 'image'] })),
  });
  const fake = fakeCapture();
  const rt = makeRuntime(dir, {}, { backend, previewCapture: options.capture ?? fake.capture, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  writeFileSync(join(repo, 'server.mjs'), DEV_SERVER);
  await git(repo, ['add', 'server.mjs']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'dev server']);
  const preview = options.preview === undefined ? { command: [process.execPath, 'server.mjs'], paths: ['/'] } : options.preview;
  const project = await rt.projects.register({ repoPath: repo, name: 'Demo', settings: { preview, ...(options.launch ? { launch: options.launch } : {}) } }, 'test');
  // The kinds of work each covers, as whoever made the agent set them: allocation ranks by these, not the role's words.
  for (const [name, role, provider, roleKinds] of [['Leo', 'Lead developer', 'claude-code', ['developer']], ['Maya', 'Code reviewer', 'codex', ['reviewer']], ['Nova', 'QA reviewer', 'antigravity', ['reviewer', 'tester']]] as const) {
    rt.agents.create({ name, role, provider, roleKinds: [...roleKinds] }, 'test');
  }
  return { rt, backend, project, repo, fake };
}

/** Write phases change a file (one per run of the phase); the code step (implementation, or Dynamic's) names its screens. */
const lead = (answer: string): ScriptFn => {
  const runs = new Map<string, number>();
  return async (req: ExecutionRequest) => {
    if (req.role === 'reviewer') return { answer: APPROVE };
    if (req.mode === 'workspace_write') {
      const n = (runs.get(req.phase) ?? 0) + 1;
      runs.set(req.phase, n);
      writeFileSync(join(req.cwd, req.phase === 'documentation' ? 'README.md' : `${req.phase}-${n}.txt`), `${req.phase}\n`);
      return { answer: req.phase === 'implementation' || req.phase === 'dynamic' ? answer : 'Docs updated.' };
    }
    return { answer: `# ${req.phase}\n\nContent.` };
  };
};

describe('required preview completion', () => {
  it.each([
    ['nothing starts the app', {}, true, 'no screenshots: no usable start command or .orqestria/launch.json was found', '.orqestria/launch.json'],
    ['the project turned them off', false, true, "no screenshots: they are turned off in the project's settings", 'turned off'],
    ['the System settings turned them off', {}, false, 'no screenshots: they are turned off in the System settings', 'turned off'],
  ])('tells the lead and the person the real reason when %s', async (_case, preview, enabled, outcome, told) => {
    // Planned while the app could be tried out; what starts it is gone by the end of the work.
    let change = () => {};
    const write = lead('The price list pages are ready.');
    const { rt, backend, project } = await setup({ script: (req) => { if (req.mode === 'workspace_write') change(); return write(req); } });
    change = () => {
      rt.projects.update(project.id, { settings: { preview } }, 'test');
      if (!enabled) rt.settings.update({ 'previews.enabled': false }, 'test');
    };
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Price list',
      acceptance: ['The price list is shown.'], acceptanceChecks: [[{ kind: 'preview' }]] }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toContain(outcome);
    const repair = backend.calls.filter((call) => call.mode === 'workspace_write').at(-1)!.prompt;
    expect(repair).toContain('CURRENT HOST VERIFICATION');
    expect(repair).toContain(told);
    // A switch nobody turned is never named as the reason.
    if (told !== 'turned off') expect(repair).not.toMatch(/Screenshots are off|turned off in the/);
  });

  it('repairs a missing rendering prerequisite with the current lead before asking a coordinator', async () => {
    const report = 'Render preparation failed: generated schema-view.json is missing.';
    let calls = 0;
    const tryout = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async input => ++calls === 1
      ? { verdict: { kind: 'not_started', reason: report }, shots: [], url: null, report }
      : { verdict: { kind: 'shown' }, url: 'http://localhost:4412', report: 'The requested report rendered.',
        shots: input.screens.map(screen => ({ screen, viewport: 'desktop', url: 'http://localhost:4412/report', png: PNG,
          status: 200, error: null, consoleErrors: [], pageErrors: [] })) });
    const { rt, project, backend } = await setup({ script: lead(`Done.${screensFence([{ path: '/report', title: 'Research report' }])}`) });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Render the research report' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const repairs = work(backend, 'implementation').filter(call => call.mode === 'workspace_write');
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(tryout).toHaveBeenCalledTimes(2);
    expect(repairs).toHaveLength(2);
    expect(repairs[1]!.agent.id).toBe(repairs[0]!.agent.id);
    expect(repairs[1]!.cwd).toBe(repairs[0]!.cwd);
    expect(repairs[1]!.prompt).toContain('CURRENT HOST VERIFICATION');
    expect(repairs[1]!.prompt).toContain(report);
    expect(repairs[1]!.prompt).toContain('taskStrategy');
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter(event => event.type === 'run.blocked')).toEqual([]);
  });

  it('keeps the actual host failure and launch evidence available while reconciling an uncertain preview', async () => {
    const report = 'First navigation failed: net::ERR_CONNECTION_REFUSED; later interactions did not run.';
    vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ verdict: { kind: 'not_started', reason: report }, shots: [], url: null, report });
    const { rt, project } = await setup({ script: lead(`Done.${screensFence([{ path: '/catalogue', title: 'Catalogue' }])}`) });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Check the catalogue' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    const context = rt.chat as unknown as { verificationRecoveryContext(work: typeof item, executionRun: typeof run): string | null };
    const uncertain = { ...run, blockedDetail: { code: 'recovery_required' as const, phase: 'preview', executions: [] } };
    expect(context.verificationRecoveryContext(item, uncertain)).toContain(report);
    expect(context.verificationRecoveryContext(item, uncertain)).toContain('CURRENT HOST VERIFICATION');
    expect(context.verificationRecoveryContext(item, uncertain)).toContain('launch');
    // Stored evidence informs the diagnosis; it does not settle effects or grant a replay.
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
    const attempt = rt.orchestrator.attempts(run.id).findLast(value => value.phase === 'preview')!;
    rt.db.prepare("UPDATE artifacts SET content = 'untrusted altered report' WHERE id = ?").run(attempt.artifactId);
    expect(context.verificationRecoveryContext(item, uncertain)).toBeNull();
  });

  it.each([
    { kind: 'not_started', reason: 'Browser executable is unavailable on this machine.' },
    { kind: 'app_failing', detail: 'The control page also returns HTTP 503.' },
  ] satisfies TryoutVerdict[])('bounds unchanged $kind failures without claiming completion', async (verdict) => {
    const tryout = vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ verdict, shots: [], url: null, report: 'Required preview could not be verified.' });
    const { rt, project, backend } = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings' }])}`) });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Settings preview' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toBeTruthy();
    expect(run.blockedDetail).toMatchObject({ code: 'verification_failed', check: 'preview', outcome: verdict.kind === 'not_started' ? 'unavailable' : 'failed', artifactId: expect.any(String) });
    expect(rt.workItems.get(item.id).state).not.toBe('done');
    expect(tryout).toHaveBeenCalledTimes(3);
    const repairs = backend.calls.filter(call => call.role === 'lead' && call.phase === 'implementation' && call.mode === 'workspace_write');
    expect(repairs).toHaveLength(3);
    expect(repairs[2]!.prompt).toContain('SAME RESULT AS THE LAST ROUND');
    expect(rt.workItems.get(item.id).evidence.filter(evidence => evidence.kind === 'preview')).toEqual([]);
  });

  it.each([false, true])('delivers an unavailable preview repair to the implementation before checking again (legacy block: %s)', async (legacy) => {
    vi.spyOn(TryoutService.prototype, 'run').mockResolvedValue({ verdict: { kind: 'not_started', reason: 'The local render service could not start.' }, shots: [], url: null, report: 'Render process exited before readiness.' });
    const { rt, project, backend } = await setup({ script: lead(`Done.${screensFence([{ path: '/report', title: 'Research report' }])}`) });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Render the research report' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const initial = rt.orchestrator.latestRun(item.id)!;
    if (legacy) rt.db.prepare('UPDATE runs SET blocked_detail = NULL WHERE id = ?').run(initial.id);
    const progressAt = '2026-01-01T00:00:00.000Z';
    rt.db.prepare("UPDATE runs SET recovery_state = json_set(recovery_state, '$.ladder', json(?)) WHERE id = ?")
      .run(JSON.stringify({ causes: {}, startedAt: progressAt, progressAt }), initial.id);
    const advice = 'Inspect the renderer startup output and repair the missing local prerequisite before checking the report again.';
    rt.orchestrator.resume(item.id, 'project-owner', undefined, { recoveryAdvice: advice });
    await rt.orchestrator.waitForIdle();
    const repairs = work(backend, 'implementation').filter(call => call.mode === 'workspace_write');
    expect(repairs).toHaveLength(6);
    expect(repairs[3]!.cwd).toBe(repairs[0]!.cwd);
    expect(repairs[3]!.prompt).toContain(advice);
    expect(rt.orchestrator.attempts(initial.id).map(attempt => `${attempt.phase}:${attempt.state}`)).toEqual(Array.from({ length: 6 }, () => ['implementation:complete', 'testing:complete', 'preview:failed']).flat());
    expect(rt.orchestrator.latestRun(item.id)!.id).toBe(initial.id);
    expect(rt.workItems.get(item.id).evidence.filter(evidence => evidence.kind === 'preview')).toEqual([]);
    const state = rt.db.prepare('SELECT recovery_state AS state FROM runs WHERE id = ?').get(initial.id) as { state: string };
    expect(JSON.parse(state.state).ladder.progressAt).toBe(progressAt);
    expect(rt.orchestrator.latestRun(item.id)!.progress!.stall).toBeGreaterThanOrEqual(2);
    expect(() => rt.orchestrator.resume(item.id, 'project-owner', undefined, { standIn: { criteria: [0], verification: 'A review checked the report.' } })).toThrow();
  });

  it.each([false, true])('blocks a failed capture even with shown verdict (image retained: %s)', async (hasImage) => {
    vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async input => ({
      verdict: { kind: 'shown' }, url: 'http://localhost:4412', report: 'The requested page capture timed out.',
      shots: input.screens.map(screen => ({ screen, viewport: 'desktop', url: 'http://localhost:4412/settings', png: hasImage ? PNG : null,
        status: 200, error: 'Timeout waiting for the required page content.', consoleErrors: [], pageErrors: [] })),
    }));
    const { rt, project, backend } = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings' }])}`) });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Required capture' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect.soft(run.state).toBe('blocked');
    expect.soft(run.blockedReason).toBeTruthy();
    expect.soft(rt.workItems.get(item.id).state).not.toBe('done');
    expect.soft(rt.workItems.get(item.id).evidence.filter(evidence => evidence.kind === 'preview')).toEqual([]);
    expect(backend.calls.filter(call => call.role === 'lead' && call.phase === 'implementation' && call.mode === 'workspace_write')).toHaveLength(3);
  });

  it('allows a library change with no configured preview to complete', async () => {
    const tryout = vi.spyOn(TryoutService.prototype, 'run');
    const { rt, project } = await setup({ script: lead('The library checks are complete.'), preview: false });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Library change' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(tryout).not.toHaveBeenCalled();
  });
});

describe('the screens a lead names', () => {
  it('reads the last orqestria-screens block, keeps pages of the dev server only, and tells none from empty', () => {
    const answer = `Done.${screensFence([{ path: '/old' }])}\nThen I changed more.${screensFence([
      { path: '/settings?tab=appearance', title: '  Settings  ', click: ['text=Dark mode', 42], waitFor: '#preview' },
      '/reports',
      { path: '/admin', title: 'Admin', signedIn: true },
      { path: '/me', signedIn: ' staff ' },
      { path: '/odd', signedIn: 7 },
      { path: 'https://evil.example/' },
      { path: '//evil.example/x' },
      { path: '/a b' },
      { title: 'no path' },
    ])}`;
    expect(parseScreens(answer)).toEqual([
      { path: '/settings?tab=appearance', title: 'Settings', click: ['text=Dark mode'], waitFor: '#preview' },
      { path: '/reports', title: '/reports', click: [], waitFor: null },
      { path: '/admin', title: 'Admin', click: [], waitFor: null, signedIn: true },
      { path: '/me', title: '/me', click: [], waitFor: null, signedIn: 'staff' },
      { path: '/odd', title: '/odd', click: [], waitFor: null },
    ]);
    expect(parseScreens('No block at all.')).toBeNull();
    expect(parseScreens(`Back end only.${screensFence([])}`)).toEqual([]);
    expect(parseScreens('```orqestria-screens\nnot json\n```')).toBeNull();
    expect(parseScreens(screensFence(Array.from({ length: 14 }, (_, i) => `/p${i}`)))).toHaveLength(10);
    expect([safePath('/x'), safePath('x'), safePath('/\\x'), safePath('/x\ny')]).toEqual(['/x', null, null, null]);
  });

  it('finds the address a dev server prints', () => {
    expect(extractLocalUrl('\u001b[32m  ➜  Local:\u001b[39m   http://localhost:\u001b[1m5174\u001b[22m/\n  ➜  Network: use --host')).toBe('http://localhost:5174/');
    expect(extractLocalUrl('   - Local:        http://localhost:3000\n   - Network:      http://192.168.1.2:3000')).toBe('http://localhost:3000');
    expect(extractLocalUrl('Listening on http://0.0.0.0:8080.')).toBe('http://127.0.0.1:8080');
    expect(extractLocalUrl('compiled successfully')).toBeNull();
  });
});

describe('the try-out through Open project', () => {
  /** Open project's recipe for the dev server above. */
  const RECIPE = { url: 'http://localhost:{port}', services: [{ id: 'web', run: [process.execPath, 'server.mjs'], kind: 'web', ready: { http: '/' } }] };

  /** A capturer that answers each path with the status `status` gives it, and records the calls. */
  function statusCapture(status: (path: string, call: number) => number) {
    const calls: string[][] = [];
    const capture: Capturer = async (input) => {
      const call = calls.length;
      calls.push(input.screens.map((s) => s.path));
      return input.viewports.flatMap((viewport) => input.screens.map((screen) => ({
        screen, viewport, url: new URL(screen.path, input.baseUrl).href, png: PNG, status: status(screen.path, call), error: null, consoleErrors: [], pageErrors: [],
      })));
    };
    return { capture, calls };
  }

  const attemptsOf = (rt: Runtime, itemId: string) => rt.orchestrator.attempts(rt.orchestrator.latestRun(itemId)!.id).map((a) => `${a.phase}:${a.state}`);

  it('gives a project with only a recipe the Preview phase, and leaves the worktree as it was', async () => {
    const shots = statusCapture(() => 200);
    const { rt, project } = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings' }])}`), preview: { paths: ['/'] }, launch: RECIPE, capture: shots.capture });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Settings' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.phases).toContain('preview');
    expect(attemptsOf(rt, item.id)).toEqual(['implementation:complete', 'testing:complete', 'preview:complete']);
    // Only the named screen: the control is taken only when one fails.
    expect(shots.calls).toEqual([['/settings']]);
    expect(rt.previews.list(item.id)[0]!.report).toContain("started with Open project's recipe");
    const wt = rt.worktrees.forWorkItem(item.id)!;
    const files = (await git(wt.path, ['log', '--name-only', '--format=', `${wt.baseSha}..HEAD`])).stdout.split('\n').filter(Boolean);
    expect(files.sort()).toEqual(['implementation-1.txt']);
    // The pictures prove the work (workflow/evidence.ts).
    const preview = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).find((a) => a.phase === 'preview')!;
    expect(rt.workItems.get(item.id).evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'preview', criterion: null, ref: preview.artifactId })]));
  });

  it('sends a screen with a server error back to the developer, checks it again and goes on once it loads', async () => {
    const shots = statusCapture((path, call) => (path === '/settings' && call === 0 ? 500 : 200));
    const { rt, project, backend } = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings' }])}`), preview: { paths: ['/'] }, launch: RECIPE, capture: shots.capture });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Settings' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(attemptsOf(rt, item.id)).toEqual([
      'implementation:complete', 'testing:complete', 'preview:failed', 'implementation:complete', 'testing:complete', 'preview:complete',
    ]);
    expect(shots.calls).toEqual([['/settings'], ['/'], ['/settings']]);
    const preview = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).find((a) => a.phase === 'preview')!;
    expect(preview.outcome).toBe('sent back: a screen answers with an error');
    const fix = work(backend, 'implementation')[1]!;
    expect(fix.prompt).toContain('HTTP 500');
    expect(fix.prompt).toContain('Make these screens load without a server error or an uncaught error');
    // One line in the task's timeline for each try-out.
    expect(rt.conversation.timeline(item.id).filter((e) => e.kind === 'milestone' && e.title.startsWith('Tried out')).map((e) => e.title))
      .toEqual(['Tried out: "Settings" answers with an error (HTTP 500); back to the developer', 'Tried out: 2 pictures']);
    // Only the try-out that loaded is evidence; the one that found the error is not.
    expect(rt.workItems.get(item.id).evidence.filter((e) => e.kind === 'preview')).toHaveLength(1);
  });

  it('sends a screen back for a layout problem the control page does not have, and only reports one it shares', async () => {
    const overflow = { rule: 'horizontal-overflow' as const, blocking: true, detail: '"Price table" (table) reaches 900px of 390px' };
    const tiny = { rule: 'tiny-text' as const, blocking: false, detail: '"Terms" (small) 9px' };
    const calls: string[][] = [];
    // The first try-out: /pricing overflows, the control does not. The second: both overflow, so it is the app's.
    const capture: Capturer = async (input) => {
      const call = calls.length;
      calls.push(input.screens.map((s) => s.path));
      return input.viewports.flatMap((viewport) => input.screens.map((screen) => ({
        screen, viewport, url: new URL(screen.path, input.baseUrl).href, png: PNG, status: 200, error: null, consoleErrors: [], pageErrors: [],
        layout: screen.path === '/pricing' || call >= 2 ? [overflow, tiny] : [tiny],
      })));
    };
    const { rt, project, backend } = await setup({ script: lead(`Done.${screensFence([{ path: '/pricing', title: 'Pricing' }])}`), preview: { paths: ['/'] }, launch: RECIPE, capture });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Pricing' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(attemptsOf(rt, item.id)).toEqual([
      'implementation:complete', 'testing:complete', 'preview:failed', 'implementation:complete', 'testing:complete', 'preview:complete',
    ]);
    const preview = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).find((a) => a.phase === 'preview')!;
    expect(preview.outcome).toBe('sent back: a screen breaks its layout');
    const fix = work(backend, 'implementation')[1]!;
    expect(fix.prompt).toContain('horizontal-overflow');
    expect(fix.prompt).toContain('Price table');
    expect(fix.prompt).not.toContain('tiny-text');
    expect(rt.conversation.timeline(item.id).filter((e) => e.kind === 'milestone' && e.title.startsWith('Tried out')).map((e) => e.title)[0])
      .toBe('Tried out: "Pricing" breaks its layout (cut off, unreadable or off the screen); back to the developer');
    // The second try-out: the control overflows the same way, so it is reported, not sent back.
    expect(rt.previews.list(item.id)[0]!.report).toContain('Layout (desktop): horizontal-overflow');
  });

  it('checks a sent-back screen again although the developer no longer names it', async () => {
    let n = 0;
    const answers = [screensFence([{ path: '/settings', title: 'Settings' }]), screensFence([{ path: '/profile', title: 'Profile' }])];
    const shots = statusCapture((path, call) => (path === '/settings' && call === 0 ? 500 : 200));
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.mode === 'workspace_write') {
        writeFileSync(join(req.cwd, `${req.phase}-${++n}.txt`), 'x\n');
        return { answer: req.phase === 'implementation' ? `Done.${answers.shift() ?? ''}` : 'Docs.' };
      }
      return { answer: '# doc' };
    };
    const { rt, project } = await setup({ script, preview: { paths: ['/'] }, launch: RECIPE, capture: shots.capture });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Profile' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(shots.calls.at(-1)!.sort()).toEqual(['/profile', '/settings']);
  });

  it('blocks after the rounds when the screen keeps failing', async () => {
    const shots = statusCapture((path) => (path === '/settings' ? 500 : 200));
    const { rt, project } = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings' }])}`), preview: { paths: ['/'] }, launch: RECIPE, capture: shots.capture });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Always broken', runPolicy: { reviewRounds: 1 } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!).toMatchObject({ state: 'blocked', blockedDetail: { code: 'tryout_rounds', rounds: 1 } });
  });

  it('blocks when the whole requested app preview fails, home page too', async () => {
    const shots = statusCapture(() => 503);
    const { rt, project } = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings' }])}`), preview: { paths: ['/'] }, launch: RECIPE, capture: shots.capture });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Machine' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).find((e) => e.type === 'preview.finished')!.payload).toMatchObject({ verdict: 'app_failing' });
  });

  const fidelityFence = (value: unknown) => `\n\`\`\`orqestria-design-fidelity\n${JSON.stringify(value)}\n\`\`\``;

  it('compares the screens with the accepted design and sends a clear deviation back to the developer', async () => {
    const shots = statusCapture(() => 200);
    const verdicts = [
      [{ decision: 'Headings in a serif face on deep green', status: 'deviates', evidence: 'The Menu heading is a grey sans-serif on white.' },
        { decision: 'Prices right-aligned in the dish list', status: 'matches', evidence: 'Prices sit at the right edge.' }],
      [{ decision: 'Headings in a serif face on deep green', status: 'matches', evidence: 'Serif heading on green.' }],
    ];
    const judged: ExecutionRequest[] = [];
    const base = lead(`Done.${screensFence([{ path: '/menu', title: 'Menu' }])}`);
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer' && req.phase === 'preview') {
        judged.push(req);
        return { answer: `Compared.${fidelityFence(verdicts.shift())}` };
      }
      return base(req);
    };
    const { rt, project, backend } = await setup({ script, preview: { paths: ['/'] }, launch: RECIPE, capture: shots.capture });
    rt.knowledge.createDocument({ projectId: project.id, canonicalKey: 'project:design', docType: 'ux', title: 'design.md', content: '# Trattoria look\n\nHeadings in a serif face on deep green. Prices right-aligned in the dish list.' }, 'user');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Menu page' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(attemptsOf(rt, item.id)).toEqual([
      'implementation:complete', 'testing:complete', 'preview:failed', 'implementation:complete', 'testing:complete', 'preview:complete',
    ]);
    expect(judged).toHaveLength(2);
    // An independent teammate judges: not the developer who built the screens.
    const developer = work(backend, 'implementation')[0]!.agent.id;
    expect(judged.every((req) => req.agent.id !== developer && req.mode === 'read_only')).toBe(true);
    expect(judged[0]!.prompt).toContain('Headings in a serif face on deep green');
    expect(judged[0]!.attachments?.some((file) => file.mime === 'image/png')).toBe(true);
    const preview = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).find((a) => a.phase === 'preview')!;
    expect(preview.outcome).toBe('sent back: the screens differ from the accepted design');
    const fix = work(backend, 'implementation')[1]!;
    expect(fix.prompt).toContain('The Menu heading is a grey sans-serif on white.');
    expect(fix.prompt).not.toContain('Prices sit at the right edge.');
  });

  it('reads only a complete fidelity ledger, the last one given', () => {
    const entry = { decision: 'Rounded cards', status: 'matches', evidence: 'Cards are rounded.' };
    expect(parseFidelity(`a${fidelityFence([entry])}\nb${fidelityFence([{ ...entry, status: 'deviates' }])}`)).toEqual([{ ...entry, status: 'deviates' }]);
    expect(parseFidelity(`x${fidelityFence([entry, { decision: 'Bold', status: 'unsure', evidence: '' }])}`)).toBeNull();
    expect(parseFidelity('No block at all.')).toBeNull();
  });

  it('leaves the screens alone when the project has no accepted design', async () => {
    const shots = statusCapture(() => 200);
    const { rt, project, backend } = await setup({ script: lead(`Done.${screensFence([{ path: '/menu', title: 'Menu' }])}`), preview: { paths: ['/'] }, launch: RECIPE, capture: shots.capture });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Menu page' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(attemptsOf(rt, item.id)).toEqual(['implementation:complete', 'testing:complete', 'preview:complete']);
    expect(backend.calls.some((req) => req.phase === 'preview')).toBe(false);
  });

  it('asks nothing at a Preview gate for a sent-back try-out, and never sends back the pictures before a decision', async () => {
    const shots = statusCapture((path, call) => (path === '/settings' && call === 0 ? 500 : 200));
    const { rt, project } = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings' }])}`), preview: { paths: ['/'] }, launch: RECIPE, capture: shots.capture });
    const gated = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Gated', approvalPhases: ['preview'] }, 'test');
    await rt.orchestrator.start(gated.id, 'test');
    await rt.orchestrator.waitForIdle();
    // The first try-out went back; the second one's pictures wait for the person.
    expect(attemptsOf(rt, gated.id).filter((a) => a.startsWith('preview'))).toEqual(['preview:failed', 'preview:waiting_approval']);

    const decision = statusCapture(() => 500);
    const second = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings' }])}`), preview: { paths: ['/'] }, launch: RECIPE, capture: decision.capture });
    const item = second.rt.workItems.create({ projectId: second.project.id, type: 'subtask', title: 'Decide', approvalPhases: ['implementation'] }, 'test');
    await second.rt.orchestrator.start(item.id, 'test');
    await second.rt.orchestrator.waitForIdle();
    expect(attemptsOf(second.rt, item.id)).toEqual(['implementation:waiting_approval']);
  });
});

describe('the preview report', () => {
  it('lists what a page threw apart from what it logged, under the heading it is given', () => {
    const screen = { path: '/settings', title: 'Settings', click: [], waitFor: null };
    const report = previewReport({
      heading: 'Try-out of http://localhost:4412 (started with Open project\'s recipe).',
      outcome: { url: 'http://localhost:4412', shots: [{ screen, viewport: 'desktop', url: 'x', png: Buffer.from('p'), status: 500, error: null, consoleErrors: ['logged'], pageErrors: ['TypeError: x'] }], error: null, log: '', durationMs: 1200 },
      screensFrom: 'lead',
    });
    expect(report.split('\n')[0]).toBe('Try-out of http://localhost:4412 (started with Open project\'s recipe).');
    expect(report).toContain('  Uncaught in the page: TypeError: x');
    expect(report).toContain('  Errors in the page: logged');
  });
});

describe('preview settings', () => {
  it('detects a front-end dev script by its tool, with the project’s package manager', () => {
    dir = scratchDir();
    const write = (pkg: unknown, lock?: string) => {
      writeFileSync(join(dir!, 'package.json'), JSON.stringify(pkg));
      if (lock) writeFileSync(join(dir!, lock), '');
    };
    write({ scripts: { dev: 'node server.js' } });
    expect(detectCommand(dir)).toBeNull();
    write({ scripts: { dev: 'vite' }, devDependencies: { vite: '^7' } });
    expect(detectCommand(dir)).toEqual(['npm', 'run', 'dev', '--', '--port', '{port}']);
    write({ scripts: { dev: 'next dev' } }, 'pnpm-lock.yaml');
    expect(detectCommand(dir)).toEqual(['pnpm', 'run', 'dev', '--port', '{port}']);
    expect(resolvePreview({ repoPath: dir, settings: {} })).toMatchObject({ command: ['pnpm', 'run', 'dev', '--port', '{port}'], url: null, paths: ['/'], mobile: 'responsive', readyTimeoutMs: 90_000, source: 'detected' });
    // An object without a command keeps the detected one; false turns the preview off.
    expect(resolvePreview({ repoPath: dir, settings: { preview: { mobile: true, paths: ['/app', 'bad'], readyTimeoutSeconds: 2 } } })).toMatchObject({ command: ['pnpm', 'run', 'dev', '--port', '{port}'], paths: ['/app'], mobile: true, readyTimeoutMs: 5000 });
    expect(resolvePreview({ repoPath: dir, settings: { preview: false } })).toBeNull();
    expect(resolvePreview({ repoPath: join(dir, 'missing'), settings: {} })).toBeNull();
    expect(resolvePreview({ repoPath: join(dir, 'missing'), settings: { preview: { command: ['php', 'artisan', 'serve', '--port={port}'], url: 'http://127.0.0.1:{port}' } } })).toMatchObject({ command: ['php', 'artisan', 'serve', '--port={port}'], url: 'http://127.0.0.1:{port}', source: 'settings' });
  });

  it('puts the Preview phase right after a change’s tests, and only into runs that change code', () => {
    expect(withPreview(['implementation', 'testing', 'documentation'], true)).toEqual(['implementation', 'testing', 'preview', 'documentation']);
    expect(withPreview(['diagnosis', 'fix_plan', 'fix', 'regression', 'documentation'], true)).toEqual(['diagnosis', 'fix_plan', 'fix', 'regression', 'preview', 'documentation']);
    expect(withPreview(['merge_resolution', 'implementation', 'testing', 'documentation'], true)).toEqual(['merge_resolution', 'implementation', 'testing', 'preview', 'documentation']);
    expect(withPreview(['investigation', 'decision'], true)).toEqual(['investigation', 'decision']);
    expect(withPreview(['implementation', 'testing', 'documentation'], false)).toEqual(['implementation', 'testing', 'documentation']);
  });
});

describe('the Preview phase', () => {
  it('photographs the screens the lead named after the tests, keeps the pictures and leaves the worktree as it was', async () => {
    const { rt, backend, project, fake } = await setup({
      script: lead(`Added the settings page.${screensFence([{ path: '/settings', title: 'Settings page' }, { path: 'https://evil.example/' }])}`),
      preview: { command: [process.execPath, 'server.mjs'], mobile: true },
    });
    // The small workflow with its former documentation step and two reviewers: a lead after the
    // preview, who gets the pictures and writes them into the implementation note.
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [{ type: 'implementation', tdd: true }, { type: 'testing' }, { type: 'documentation' }] }, small.version, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Settings page', acceptance: ['/settings shows the settings'] }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.phases).toEqual(['implementation', 'testing', 'preview', 'documentation']);
    expect(rt.orchestrator.attempts(run.id).map((a) => `${a.phase}:${a.state}:${a.outcome}`)).toEqual([
      'implementation:complete:approved (Nova: approved, Maya: approved)',
      'testing:complete:no automated tests',
      'preview:complete:2 screenshots',
      'documentation:complete:approved (Nova: approved, Maya: approved)',
    ]);
    expect(rt.workItems.get(item.id).state).toBe('done');
    // The implementation lead was told to name the screens; the documentation lead was not.
    expect(work(backend, 'implementation')[0]!.prompt).toContain('```orqestria-screens');
    expect(backend.calls.find((c) => c.role === 'lead' && c.phase === 'documentation')!.prompt).not.toContain('orqestria-screens');

    // The dev server ran (and answered) while the pictures were taken, on the screens named.
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ answered: true, viewports: ['desktop', 'tablet', 'mobile'], everySize: true });
    expect(fake.calls[0]!.baseUrl).toMatch(/^http:\/\/localhost:\d+\/$/);
    // The home page is taken with them as a control (tryout.ts), and kept only when a named screen fails.
    expect(fake.calls[0]!.screens.map((s) => s.path)).toEqual(['/settings', '/']);
    expect(await fetch(fake.calls[0]!.baseUrl).then(() => 'up', () => 'stopped')).toBe('stopped');

    const [preview, ...older] = rt.previews.list(item.id);
    expect(older).toEqual([]);
    expect(preview!.shots.map((s) => `${s.title} ${s.viewport} ${s.path}`)).toEqual(['Settings page desktop /settings', 'Settings page mobile /settings']);
    expect(preview!.shots[0]!.attachment).toMatchObject({ kind: 'image', mime: 'image/png', name: '1 Settings page (desktop).png', createdBy: 'orchestrator' });
    expect(preview!.report).toContain('Screens named by the lead.');
    expect(preview!.report).toContain('✓ Settings page — /settings (desktop, tablet, mobile)');
    // The latest pictures are the task's attachments too; the agents after the preview get them
    // apart from the person's files, and the implementation note in the Knowledge Base shows them.
    expect(rt.attachments.forOwner('work_item', item.id).map((a) => a.name)).toEqual(['1 Settings page (desktop).png', '1 Settings page (mobile).png']);
    const docsPrompt = backend.calls.find((c) => c.role === 'lead' && c.phase === 'documentation')!.prompt;
    expect(docsPrompt).toContain('Screenshots Orqestria took of the running app with this change');
    expect(docsPrompt).not.toContain('examples from the person');
    const note = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `impl-note:${item.id}`)!;
    const noteText = rt.knowledge.revisions(note.id).at(-1)!.content;
    expect(noteText).toContain('## Screenshots');
    expect(noteText).toContain('### Settings page (`/settings`)');
    expect(noteText).toContain(`![Settings page, desktop](attachment:${preview!.shots[0]!.attachment.id}) ![Settings page, phone](attachment:${preview!.shots[1]!.attachment.id})`);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).find((e) => e.type === 'preview.finished')!.payload).toMatchObject({ workItemId: item.id, shots: 2, failed: 0, error: null, skipped: false });

    // The dev server cache and README mutation are absent; only the authored documentation remains.
    const wt = rt.worktrees.forWorkItem(item.id)!;
    expect(existsSync(join(wt.path, 'dev-cache.log'))).toBe(false);
    expect(readFileSync(join(wt.path, 'README.md'), 'utf8')).not.toContain('touched');
    const files = (await git(wt.path, ['log', '--name-only', '--format=', `${wt.baseSha}..HEAD`])).stdout.split('\n').filter(Boolean);
    expect(files.sort()).toEqual(['README.md', 'implementation-1.txt']);
  });

  it('blocks a requested preview when the dev server stops and retains its output', async () => {
    const { rt, project, fake } = await setup({ script: lead('Done, no screens block.'), preview: { command: ['/usr/bin/env', 'DEV_FAIL=1', process.execPath, 'server.mjs'] } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Break the dev server' }, 'test');
    // The dev server inherits the runtime's environment.
    process.env.DEV_FAIL = '1';
    try {
      await rt.orchestrator.start(item.id, 'test');
      await rt.orchestrator.waitForIdle();
    } finally {
      delete process.env.DEV_FAIL;
    }

    expect(rt.workItems.get(item.id).state).not.toBe('done');
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'preview')!.outcome).toBe('no screenshots: The dev server stopped (exit 1) before it answered');
    expect(fake.calls).toEqual([]);
    const [preview] = rt.previews.list(item.id);
    expect(preview!.shots).toEqual([]);
    expect(preview!.report).toContain('Last output of the dev server:\nError: Cannot find module vite');
  });

  it('takes the project’s pages when the lead names none, and nothing when it says the change shows on no screen', async () => {
    const front = lead('Done.');
    const back = lead(`Only the API changed.${screensFence([])}`);
    const { rt, project, fake } = await setup({
      script: (req) => (req.prompt.includes('): Speed up the API') ? back(req) : front(req)),
      preview: { command: [process.execPath, 'server.mjs'], paths: ['/', '/about'] },
    });
    const pages = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Pages' }, 'test');
    await rt.orchestrator.start(pages.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(fake.calls[0]!.screens.map((s) => `${s.path} ${s.title}`)).toEqual(['/ Home page', '/about /about']);
    expect(rt.previews.list(pages.id)[0]!.report).toContain("Screens: the project's preview pages (the lead named none).");

    const api = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Speed up the API' }, 'test');
    await rt.orchestrator.start(api.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(fake.calls).toHaveLength(1);
    const run = rt.orchestrator.latestRun(api.id)!;
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'preview')!.outcome).toBe('no screenshots taken');
    expect(rt.previews.list(api.id)[0]!.report).toBe('The lead named no screen this change shows on, so no screenshots were taken.');
    expect(rt.workItems.get(api.id).state).toBe('done');
  });

  it('asks the person at a Preview gate, and changes they ask for go back to the implementation', async () => {
    const { rt, project, fake } = await setup({ script: lead(`Done.${screensFence(['/'])}`) });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Gate', approvalPhases: ['preview'] }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    let run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('waiting_approval');
    const [approval] = rt.orchestrator.approvals(project.id, 'pending');
    expect(approval!.phase).toBe('preview');
    expect(approval!.summary).toContain('Screenshots of the change: 2 screenshots.');

    rt.orchestrator.decideApproval(approval!.id, 'request_changes', 'test', 'The button should be blue');
    await rt.orchestrator.waitForIdle();
    run = rt.orchestrator.latestRun(item.id)!;
    expect(rt.orchestrator.attempts(run.id).map((a) => `${a.phase}:${a.state}`)).toEqual([
      'implementation:complete', 'testing:complete', 'preview:revision_requested', 'implementation:complete', 'testing:complete', 'preview:waiting_approval',
    ]);
    expect(fake.calls).toHaveLength(2);
    const previews = rt.previews.list(item.id);
    expect(previews).toHaveLength(2);
    // Only the latest pictures stay attached to the task; the earlier ones keep their preview.
    expect(rt.attachments.forOwner('work_item', item.id).map((a) => a.id)).toEqual(previews[0]!.shots.map((s) => s.attachment.id));
    expect(previews[1]!.shots).toHaveLength(2);
  });

  it('gives a new work item the Preview gate its workflow sets, and waits after the Preview', async () => {
    const { rt, project } = await setup({ script: lead(`Done.${screensFence(['/'])}`) });
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, automatic: { preview: { type: 'preview', gate: true } } }, small.version, 'u');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Gate from the workflow' }, 'test');
    expect(item.approvalPhases).toEqual(['preview']);
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('waiting_approval');
    expect(rt.orchestrator.attempts(run.id).map((a) => `${a.phase}:${a.state}`)).toEqual(['implementation:complete', 'testing:complete', 'preview:waiting_approval']);
    expect(rt.orchestrator.approvals(project.id, 'pending').map((a) => a.phase)).toEqual(['preview']);
  });

  it('photographs a code change before a person decides on it', async () => {
    const { rt, project, fake } = await setup({ script: lead(`Done.${screensFence([{ path: '/settings', title: 'Settings page' }])}`) });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Decide', approvalPhases: ['implementation'] }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('waiting_approval');
    const [approval] = rt.orchestrator.approvals(project.id, 'pending');
    expect(approval!.phase).toBe('implementation');
    expect(approval!.summary).toContain("Screenshots of the change: 2 screenshots (the task's Screenshots tab).");
    expect(fake.calls[0]!.screens.map((s) => s.path)).toEqual(['/settings', '/']);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'preview.finished').map((e) => e.payload.moment)).toEqual(['decision']);

    rt.orchestrator.decideApproval(approval!.id, 'approve', 'test');
    await rt.orchestrator.waitForIdle();
    // The end of the work is photographed again; the task keeps the latest pictures.
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(fake.calls).toHaveLength(2);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter((e) => e.type === 'preview.finished').map((e) => e.payload.moment)).toEqual(['decision', 'end']);
  });

  it('takes no screenshots when they are turned off in the System settings', async () => {
    const { rt, backend, project, fake } = await setup({ script: lead(`Done.${screensFence(['/'])}`) });
    expect(rt.settings.get('previews.enabled')).toBe(true);
    expect(() => rt.settings.update({ 'previews.enabled': 'no' }, 'test')).toThrow('previews.enabled must be true or false');
    rt.settings.update({ 'previews.enabled': false }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Off', approvalPhases: ['implementation'] }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.phases).toEqual(['implementation', 'testing']);
    expect(run.state).toBe('waiting_approval');
    expect(fake.calls).toEqual([]);
    expect(work(backend, 'implementation')[0]!.prompt).not.toContain('orqestria-screens');
    expect(rt.orchestrator.approvals(project.id, 'pending')[0]!.summary).not.toContain('Screenshots');
  });

  it('shows the pictures in the Agent Hub conversation of a task carried through there', async () => {
    const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
    const spec = { title: 'Add a settings page', description: 'Settings.', acceptance: ['/settings shows it'], lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '' };
    const script: ScriptFn = async (req) => {
      if (req.phase === 'chat') {
        if (req.prompt.includes('Now write the specification')) return { answer: `Plan.${fence('orqestria-task-spec', spec)}` };
        return { answer: `A settings page.${fence('orqestria-task', { title: 'Add a settings page', summary: '', consult: [] })}` };
      }
      // A Hub task runs as Dynamic since chat tasks prefer it (18d9ee5b): its review names the criterion it verified.
      if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [], verified: [1] }) };
      return lead(`Done.${screensFence([{ path: '/settings', title: 'Settings page' }])}`)(req);
    };
    const { rt, project } = await setup({ script });
    // A Dynamic criterion is proven by a passing test run and the reviewer's check: the suite passes here.
    rt.projects.update(project.id, { settings: { ...project.settings, testCommand: [process.execPath, '-e', 'console.log("settings checked")'] } }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Add a settings page' }, 'test');
    await rt.chat.idle();
    const [task] = rt.chat.tasks.list(sent.conversation.id) as [ChatTask];
    rt.chat.choose(task.id, 'auto', 'test');
    for (let i = 0; i < 200 && rt.chat.tasks.get(task.id).status !== 'done'; i++) {
      await rt.chat.idle();
      await rt.orchestrator.waitForIdle();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    const note = rt.chat.get(sent.conversation.id).messages.find((m) => m.kind === 'note' && m.note?.kind === 'screenshots')!;
    expect(note.content).toBe('Screenshots of "Add a settings page": 2 pictures of the running app.');
    expect(note.note).toMatchObject({ kind: 'screenshots', title: 'Add a settings page', count: 2, failed: 0, decision: false, screens: [{ title: 'Settings page', path: '/settings' }] });
    expect(note.attachments.map((a) => a.name)).toEqual(['1 Settings page (desktop).png', '1 Settings page (mobile).png']);
  });
});

describe('the dev server', () => {
  it('gets the project keys, and its output masks them', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'keyed.mjs'), `import { createServer } from 'node:http';
console.log('key=' + process.env.STRIPE_KEY);
createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));`);
    const outcome = await runPreview({
      settings: { command: [process.execPath, 'keyed.mjs'], url: 'http://127.0.0.1:{port}/', setup: null, paths: ['/'], mobile: 'responsive', readyTimeoutMs: 20_000, source: 'settings' },
      cwd: repo, repoPath: repo, screens: [{ path: '/', title: 'Home', click: [], waitFor: null }], signal: new AbortController().signal,
      projectKeys: { STRIPE_KEY: 'sk_live_123456789' }, dataDir: dir,
      capture: async () => [],
    });
    expect(outcome.error).toBeNull();
    expect(outcome.log).toContain('key=••••');
    expect(outcome.log).not.toContain('sk_live_123456789');
  });

  it('stops it and puts the worktree back when the browser fails', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'server.mjs'), DEV_SERVER);
    let base = '';
    const outcome = await runPreview({
      settings: { command: [process.execPath, 'server.mjs'], url: 'http://127.0.0.1:{port}/', setup: null, paths: ['/'], mobile: 'responsive', readyTimeoutMs: 20_000, source: 'settings' },
      cwd: repo,
      repoPath: repo,
      screens: [{ path: '/', title: 'Home', click: [], waitFor: null }],
      signal: new AbortController().signal,
      dataDir: dir!,
      capture: async (input) => {
        base = input.baseUrl;
        throw new Error('Chrome crashed');
      },
    });
    expect(outcome).toMatchObject({ error: 'Chrome crashed', shots: [] });
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(outcome.log).toContain('Local:');
    expect(await fetch(base).then(() => 'up', () => 'stopped')).toBe('stopped');
    // server.mjs was untracked before the preview, so it stays; what the server wrote goes.
    expect(existsSync(join(repo, 'server.mjs'))).toBe(true);
    expect(existsSync(join(repo, 'dev-cache.log'))).toBe(false);
    expect((await git(repo, ['status', '--porcelain'])).stdout.trim()).toBe('?? server.mjs');
  });

  it('puts a file the dev server rewrote back without running the repository hooks (a post-checkout hook planted in the repository)', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'server.mjs'), DEV_SERVER);
    const marker = join(dir, 'hook-ran');
    // Forward slashes: Git for Windows runs the hook with its own sh.
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\necho ran >> "${marker.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
    const outcome = await runPreview({
      settings: { command: [process.execPath, 'server.mjs'], url: 'http://127.0.0.1:{port}/', setup: null, paths: ['/'], mobile: 'responsive', readyTimeoutMs: 20_000, source: 'settings' },
      cwd: repo,
      repoPath: repo,
      screens: [{ path: '/', title: 'Home', click: [], waitFor: null }],
      signal: new AbortController().signal,
      capture: async () => [],
      dataDir: join(dir, 'data'),
    });
    expect(outcome.error).toBeNull();
    // The dev server appended to the tracked README.md; the preview put it back with `git checkout`.
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# test repository\n');
    expect(existsSync(marker)).toBe(false);
    // The hook does run when nothing turns it off.
    writeFileSync(join(repo, 'README.md'), 'changed\n');
    await git(repo, ['checkout', '--', 'README.md'], { runHooks: true });
    expect(existsSync(marker)).toBe(true);
  });
});

// ------------------------------------------------------------------ Windows

describe('finding the browser', () => {
  const programFiles = 'C:\\Program Files';
  const programFilesX86 = 'C:\\Program Files (x86)';
  const localAppData = 'C:\\Users\\me\\AppData\\Local';
  const env = { ProgramFiles: programFiles, 'ProgramFiles(x86)': programFilesX86, LOCALAPPDATA: localAppData };
  const chrome = (base: string) => `${base}\\Google\\Chrome\\Application\\chrome.exe`;
  const edge = (base: string) => `${base}\\Microsoft\\Edge\\Application\\msedge.exe`;
  const installed = (...paths: string[]) => (path: string) => paths.includes(path);

  it('finds Edge when Chrome is missing on Windows', () => {
    expect(findChrome('win32', env, installed(edge(programFilesX86)))).toBe(edge(programFilesX86));
    expect(findChrome('win32', env, installed(edge(localAppData)))).toBe(edge(localAppData));
  });

  it('prefers Chrome to Edge on Windows, in Program Files, Program Files (x86) and the user’s folder', () => {
    expect(findChrome('win32', env, installed(edge(programFiles), chrome(localAppData)))).toBe(chrome(localAppData));
    expect(findChrome('win32', env, installed(chrome(localAppData), chrome(programFilesX86), chrome(programFiles)))).toBe(chrome(programFiles));
    expect(findChrome('win32', env, installed(chrome(localAppData), chrome(programFilesX86)))).toBe(chrome(programFilesX86));
  });

  it('lets ORQESTRIA_CHROME and CHROME_PATH win on Windows, and finds nothing without a browser', () => {
    const own = 'D:\\Browsers\\chrome.exe';
    expect(findChrome('win32', { ...env, ORQESTRIA_CHROME: own }, installed(own, chrome(programFiles)))).toBe(own);
    expect(findChrome('win32', { ...env, CHROME_PATH: own }, installed(own, chrome(programFiles)))).toBe(own);
    // A name that points nowhere is skipped.
    expect(findChrome('win32', { ...env, ORQESTRIA_CHROME: own }, installed(chrome(programFiles)))).toBe(chrome(programFiles));
    expect(findChrome('win32', env, installed())).toBeNull();
  });

  it('reads the Windows folder variables whatever their case, and skips the ones that are not set', () => {
    expect(findChrome('win32', { PROGRAMFILES: programFiles }, installed(chrome(programFiles)))).toBe(chrome(programFiles));
    expect(findChrome('win32', { localappdata: localAppData }, installed(edge(localAppData)))).toBe(edge(localAppData));
    expect(findChrome('win32', {}, () => true)).toBeNull();
  });

  it('looks only in the Windows places on Windows and only in the others elsewhere', () => {
    expect(findChrome('win32', env, installed('/usr/bin/chromium'))).toBeNull();
    expect(findChrome('darwin', env, installed(chrome(programFiles)))).toBeNull();
    expect(findChrome('darwin', env, installed('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'))).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    expect(findChrome('linux', env, installed('/usr/bin/chromium-browser'))).toBe('/usr/bin/chromium-browser');
  });
});

/**
 * A child process that has not exited, or has exited by the time the dev server listens for it;
 * nothing is started. An exit that arrives later would let the first ready() pass probe the
 * network first (a refused loopback connection can take a second or two on Windows).
 */
function fakeSpawn(options: { exit?: number } = {}) {
  const calls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
  const spawnFn = ((file: string, args: string[], spawnOptions: Record<string, unknown>) => {
    calls.push({ file, args, options: spawnOptions });
    const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new PassThrough(), stderr: new PassThrough() });
    if (options.exit !== undefined) {
      child.on('newListener', (event, listener: (...args: unknown[]) => void) => {
        if (event === 'exit') listener(options.exit, null);
      });
    }
    return child;
  }) as unknown as typeof spawn;
  return { spawnFn, calls };
}

/** What runPreview asks to stop, link and unlink, without stopping, linking or unlinking anything. */
function recorders() {
  const stops: unknown[][] = [];
  const links: unknown[][] = [];
  const unlinks: unknown[][] = [];
  const host: Pick<PreviewHost, 'stopGroup' | 'symlink' | 'unlink'> = {
    stopGroup: (async (...args: unknown[]) => { stops.push(args); return true; }) as unknown as PreviewHost['stopGroup'],
    symlink: (async (...args: unknown[]) => { links.push(args); }) as unknown as PreviewHost['symlink'],
    unlink: (async (...args: unknown[]) => { unlinks.push(args); }) as unknown as PreviewHost['unlink'],
  };
  return { stops, links, unlinks, host };
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
const settingsFor = (command: string[], over: Partial<PreviewSettings> = {}): PreviewSettings =>
  ({ command, url: null, setup: null, paths: ['/'], mobile: 'responsive', readyTimeoutMs: 20_000, source: 'settings', ...over });
const screen = { path: '/', title: 'Home', click: [], waitFor: null };

describe('the dev server on Windows', () => {
  /** A PATH folder with the programs a Windows machine would have there. */
  function windowsMachine(files: Record<string, string>) {
    dir = scratchDir();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(bin, name), content);
    const env = { PATH: bin, PATHEXT: '.EXE;.CMD', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' };
    return { bin, env };
  }
  const run = async (repo: string, settings: PreviewSettings, host: PreviewHost) =>
    runPreview({ settings, cwd: repo, repoPath: repo, screens: [screen], signal: new AbortController().signal, capture: async () => [], dataDir: dir!, host });

  it('starts a configured batch command through cmd.exe, every argument escaped', async () => {
    const { bin, env } = windowsMachine({ 'devtool.CMD': '@echo off\r\necho serving %*\r\n' });
    const repo = await makeRepo(dir!);
    const { spawnFn, calls } = fakeSpawn({ exit: 1 });
    const outcome = await run(repo, settingsFor(['devtool', '--title', 'A & B', '--port={port}']), { platform: 'win32', env, spawn: spawnFn, ...recorders().host });
    expect(outcome.error).toContain('The dev server stopped (exit 1)');
    expect(calls).toHaveLength(1);
    const [call] = calls;
    const port = (call!.options.env as Record<string, string>).PORT;
    const batch = join(bin, 'devtool.CMD').replace(CMD_META, '^$1');
    expect(call!.file).toBe('C:\\Windows\\System32\\cmd.exe');
    // The line is quoted once for cmd.exe's /s, each argument is quoted and its metacharacters caret-escaped.
    expect(call!.args).toEqual(['/d', '/s', '/c', `"${batch} ^"--title^" ^"A^ ^&^ B^" ^"--port=${port}^""`]);
    expect(call!.options).toMatchObject({ cwd: repo, shell: false, windowsVerbatimArguments: true, windowsHide: true, detached: false });
    expect(call!.options.env).toMatchObject({ PORT: port, BROWSER: 'none' });
  });

  it('starts npm run dev as node and npm’s script, not as a bare npm that Windows cannot find', async () => {
    const npmCmd = ['@ECHO OFF', 'SET "NODE_EXE=%~dp0\\node.exe"', 'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"', '"%NODE_EXE%" "%NPM_CLI_JS%" %*', ''].join('\r\n');
    const { bin, env } = windowsMachine({ 'npm.CMD': npmCmd });
    const repo = await makeRepo(dir!);
    const { spawnFn, calls } = fakeSpawn({ exit: 1 });
    await run(repo, settingsFor(['npm', 'run', 'dev']), { platform: 'win32', env, spawn: spawnFn, ...recorders().host });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe(process.execPath);
    expect(calls[0]!.args).toEqual([win32.join(win32.dirname(join(bin, 'npm.CMD')), 'node_modules\\npm\\bin\\npm-cli.js'), 'run', 'dev']);
    expect(calls[0]!.options).toMatchObject({ shell: false, windowsHide: true, detached: false });
    expect(calls[0]!.options).not.toHaveProperty('windowsVerbatimArguments');
  });

  it('says so when the command is not on PATH, like any dev server that cannot start', async () => {
    const { env } = windowsMachine({});
    const repo = await makeRepo(dir!);
    const { spawnFn, calls } = fakeSpawn();
    const recorded = recorders();
    const outcome = await run(repo, settingsFor(['no-such-tool', 'dev']), { platform: 'win32', env, spawn: spawnFn, ...recorded.host });
    expect(calls).toEqual([]);
    expect(outcome.error).toBe('The dev server could not start: no-such-tool not found on PATH');
    expect(recorded.stops).toEqual([]);
  });

  it('starts a program that is not a batch file as it is, in no window and without detaching', async () => {
    const { env } = windowsMachine({});
    const repo = await makeRepo(dir!);
    const { spawnFn, calls } = fakeSpawn({ exit: 1 });
    await run(repo, settingsFor([process.execPath, 'server.mjs', '--port', '{port}']), { platform: 'win32', env, spawn: spawnFn, ...recorders().host });
    const port = (calls[0]!.options.env as Record<string, string>).PORT;
    expect(calls[0]!.file).toBe(process.execPath);
    expect(calls[0]!.args).toEqual(['server.mjs', '--port', port]);
    expect(calls[0]!.options).toMatchObject({ shell: false, windowsHide: true, detached: false, stdio: ['ignore', 'pipe', 'pipe'] });
  });

  it('keeps POSIX as it was: no lookup, a process group of its own, no window flag', async () => {
    const repo = await makeRepo((dir = scratchDir()));
    const { spawnFn, calls } = fakeSpawn({ exit: 1 });
    await run(repo, settingsFor(['npm', 'run', 'dev', '--', '--port', '{port}']), { platform: 'linux', env: {}, spawn: spawnFn, ...recorders().host });
    const port = (calls[0]!.options.env as Record<string, string>).PORT;
    expect(calls[0]!.file).toBe('npm');
    expect(calls[0]!.args).toEqual(['run', 'dev', '--', '--port', port]);
    expect(calls[0]!.options).toMatchObject({ shell: false, detached: true });
    expect(calls[0]!.options).not.toHaveProperty('windowsHide');
    expect(calls[0]!.options).not.toHaveProperty('windowsVerbatimArguments');
  });

  it('runs the person’s setup command with the batch route allowed, so npm ci works on Windows', async () => {
    const { env } = windowsMachine({});
    const repo = await makeRepo(dir!);
    const runs: Array<{ binary: string; args: string[]; options: Record<string, unknown> }> = [];
    const runProcess = (async (binary: string, args: string[], options: Record<string, unknown>) => {
      runs.push({ binary, args, options });
      return { exitCode: 0, signal: null, timedOut: false, cancelled: false, durationMs: 1, stdout: 'installed', stderr: '', truncated: false };
    }) as unknown as PreviewHost['runProcess'];
    const { spawnFn } = fakeSpawn({ exit: 1 });
    await run(repo, settingsFor(['devtool'], { setup: ['npm', 'ci'] }), { platform: 'win32', env, spawn: spawnFn, runProcess, ...recorders().host });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.binary).toBe('npm');
    expect(runs[0]!.args).toEqual(['ci']);
    expect(runs[0]!.options).toMatchObject({ cwd: repo, allowBatch: true, platform: 'win32', env });
  });

  it('runs the setup command before the dev server where there is no host to replace', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'server.mjs'), DEV_SERVER);
    let setupDone = false;
    const outcome = await runPreview({
      settings: settingsFor([process.execPath, 'server.mjs'], { url: 'http://127.0.0.1:{port}/', setup: [process.execPath, '-e', "require('node:fs').writeFileSync('setup-ran.txt', 'yes')"] }),
      cwd: repo,
      repoPath: repo,
      screens: [screen],
      signal: new AbortController().signal,
      dataDir: dir!,
      capture: async () => {
        setupDone = existsSync(join(repo, 'setup-ran.txt'));
        return [];
      },
    });
    expect(outcome.error).toBeNull();
    expect(setupDone).toBe(true);
    // The file the setup wrote is not the project’s: it goes with the rest.
    expect(existsSync(join(repo, 'setup-ran.txt'))).toBe(false);
  });
});

describe('stopping the dev server', () => {
  const running = async () => {
    const server = createServer((req, res) => res.writeHead(200).end('ok'));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  };

  it('does not stop a dev server that has already exited on Windows: its pid may be another program’s now', async () => {
    const repo = await makeRepo((dir = scratchDir()));
    const { spawnFn } = fakeSpawn({ exit: 1 });
    const recorded = recorders();
    const outcome = await runPreview({
      settings: settingsFor([process.execPath, 'dev.js']),
      cwd: repo, repoPath: repo, screens: [screen], signal: new AbortController().signal, capture: async () => [],
      dataDir: dir!,
      host: { platform: 'win32', env: {}, spawn: spawnFn, ...recorded.host },
    });
    expect(outcome.error).toContain('The dev server stopped (exit 1) before it answered');
    expect(recorded.stops).toEqual([]);
  });

  it('stops a dev server that is still running on Windows, with its tree', async () => {
    const repo = await makeRepo((dir = scratchDir()));
    const { spawnFn } = fakeSpawn();
    const recorded = recorders();
    const outcome = await runPreview({
      settings: settingsFor([process.execPath, 'dev.js'], { url: await running() }),
      cwd: repo, repoPath: repo, screens: [screen], signal: new AbortController().signal,
      capture: async () => { throw new Error('Chrome crashed'); },
      dataDir: dir!,
      host: { platform: 'win32', env: {}, spawn: spawnFn, ...recorded.host },
    });
    expect(outcome.error).toBe('Chrome crashed');
    expect(recorded.stops).toEqual([[4242, 5000, 'win32']]);
  });

  it('still stops the group of a dev server that has exited on POSIX, where its helpers may live on', async () => {
    const repo = await makeRepo((dir = scratchDir()));
    const { spawnFn } = fakeSpawn({ exit: 1 });
    const recorded = recorders();
    await runPreview({
      settings: settingsFor([process.execPath, 'dev.js']),
      cwd: repo, repoPath: repo, screens: [screen], signal: new AbortController().signal, capture: async () => [],
      dataDir: dir!,
      host: { platform: 'linux', env: {}, spawn: spawnFn, ...recorded.host },
    });
    expect(recorded.stops).toEqual([[4242, 5000, 'linux']]);
  });
});

describe('the node_modules link of a preview', () => {
  const place = () => {
    dir = scratchDir();
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'node_modules'), { recursive: true });
    const cwd = join(dir, 'worktree');
    mkdirSync(cwd);
    return { repo, cwd };
  };

  it('links node_modules as a junction on Windows', async () => {
    const { repo, cwd } = place();
    const calls: unknown[][] = [];
    const link = await linkDependencies(cwd, repo, { platform: 'win32', symlink: (async (...args: unknown[]) => { calls.push(args); }) as unknown as PreviewHost['symlink'] });
    expect(calls).toEqual([[join(repo, 'node_modules'), join(cwd, 'node_modules'), 'junction']]);
    expect(link).toBe(join(cwd, 'node_modules'));
  });

  it('links it as a directory link elsewhere, and not at all without a node_modules to link', async () => {
    const { repo, cwd } = place();
    const calls: unknown[][] = [];
    const symlink = (async (...args: unknown[]) => { calls.push(args); }) as unknown as PreviewHost['symlink'];
    expect(await linkDependencies(cwd, repo, { platform: 'darwin', symlink })).toBe(join(cwd, 'node_modules'));
    expect(calls).toEqual([[join(repo, 'node_modules'), join(cwd, 'node_modules'), 'dir']]);
    expect(await linkDependencies(cwd, join(dirname(repo), 'elsewhere'), { platform: 'win32', symlink })).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('links it as a junction when a preview runs on Windows, and takes the link away afterwards', async () => {
    const { repo } = place();
    const worktree = await makeRepo(dir!, 'worktree-repo');
    const { spawnFn } = fakeSpawn({ exit: 1 });
    const recorded = recorders();
    await runPreview({
      settings: settingsFor([process.execPath, 'dev.js']),
      cwd: worktree, repoPath: repo, screens: [screen], signal: new AbortController().signal, capture: async () => [],
      dataDir: dir!,
      host: { platform: 'win32', env: {}, spawn: spawnFn, ...recorded.host },
    });
    expect(recorded.links).toEqual([[join(repo, 'node_modules'), join(worktree, 'node_modules'), 'junction']]);
    expect(recorded.unlinks).toEqual([[join(worktree, 'node_modules')]]);
  });
});

describe.skipIf(!findChrome())('the installed Chrome', () => {
  it('opens the page, clicks what the lead named and takes it from the top', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/favicon.ico') {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><body style="margin:0"><button id="open" onclick="document.getElementById('panel').hidden=false">Open</button>
        <div id="panel" hidden style="height:3000px;background:#0a0">Panel</div><script>console.error('boom'); setTimeout(() => { throw new Error('uncaught boom'); });</script></body>`);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const shots = await captureWithChrome({
      baseUrl: base,
      screens: [
        { path: '/', title: 'Panel', click: ['#open'], waitFor: '#panel' },
        { path: '/', title: 'Missing', click: ['#nope'], waitFor: null },
      ],
      viewports: ['desktop', 'mobile'],
      everySize: true,
      signal: new AbortController().signal,
    });
    expect(shots.map((s) => `${s.screen.title} ${s.viewport} ${s.status} ${s.error ?? 'ok'}`)).toEqual([
      'Panel desktop 200 ok', 'Panel mobile 200 ok', 'Missing desktop 200 could not click #nope',
    ]);
    expect(shots.every((s) => s.png?.subarray(0, 8).equals(PNG.subarray(0, 8)))).toBe(true);
    // Full height after the click (3000 px panel), the page without it only one screen high.
    expect(shots[0]!.png!.readUInt32BE(16)).toBe(1440);
    expect(shots[0]!.png!.readUInt32BE(20)).toBeGreaterThan(3000);
    expect(shots[2]!.png!.readUInt32BE(20)).toBe(900);
    expect(shots[1]!.png!.readUInt32BE(16)).toBe(750);
    // The page's own error is reported; the browser's favicon request is not. What it threw is kept apart.
    expect(shots[0]!.consoleErrors).toEqual(['boom']);
    expect(shots[0]!.pageErrors).toEqual(['uncaught boom']);
  }, 60_000);

  it('looks again before it calls a text missing that a busy machine shows late', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<h1 hidden>Tide table</h1><script>setTimeout(() => { document.querySelector("h1").hidden = false; }, 9000)</script>');
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const shots = await captureWithChrome({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      screens: [{ path: '/', title: 'Tides', click: [], waitFor: null, expectText: 'Tide table' }],
      viewports: ['desktop'], signal: new AbortController().signal,
    });
    expect(shots.map((s) => s.error)).toEqual([null]);
  }, 60_000);

  it('signs in once for the screens behind the sign-in and leaves the others signed out', async () => {
    const server = createServer((req, res) => {
      const signedIn = (req.headers.cookie ?? '').includes('s=1');
      if (req.url === '/login' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => res.writeHead(303, { location: '/admin', 'set-cookie': `s=1; Path=/`, ...(body.includes('staff') ? { 'set-cookie': 's=1staff; Path=/' } : {}) }).end());
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      if (req.url === '/login') res.end('<form method="post" action="/login"><label>Password <input name="p" type="password"></label><button>Sign in</button></form>');
      else if (req.url === '/admin') res.end(signedIn ? '<h1>Opening hours</h1>' : '<h1>Please sign in</h1>');
      else if (req.url === '/today') res.end((req.headers.cookie ?? '').includes('staff') ? '<h1>Staff day</h1>' : '<h1>Please sign in</h1>');
      else res.end(`<h1>${signedIn ? 'Welcome back' : 'Book a time'}</h1>`);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const screens = [
      { path: '/admin', title: 'Admin', click: [], waitFor: null, signedIn: true as const, expectText: 'Opening hours' },
      { path: '/', title: 'Guest', click: [], waitFor: null, expectText: 'Book a time' },
      { path: '/today', title: 'Staff', click: [], waitFor: null, signedIn: 'staff', expectText: 'Staff day' },
      { path: '/today', title: 'Owner', click: [], waitFor: null, signedIn: 'owner' },
    ];
    const steps = [{ goto: '/login' }, { fill: 'Password', value: 'pw' }, { click: 'Sign in' }, { expectUrl: '/admin' }];
    const staff = [{ goto: '/login' }, { fill: 'Password', value: 'staff' }, { click: 'Sign in' }, { expectUrl: '/admin' }];
    const shots = await captureWithChrome({ baseUrl: base, screens, viewports: ['desktop'], signal: new AbortController().signal, signIn: { steps, roles: { manager: steps, staff } } });
    expect(shots.map((s) => s.error)).toEqual([null, null, null, expect.stringContaining('owner')]);
    const without = await captureWithChrome({ baseUrl: base, screens, viewports: ['desktop'], signal: new AbortController().signal, signIn: { reason: 'no recipe' } });
    expect(without[0]!.png).toBeNull();
    expect(without[0]!.error).toContain('no recipe');
    expect(without[1]!.error).toBeNull();
  }, 60_000);
});
