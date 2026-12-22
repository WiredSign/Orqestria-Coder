/**
 * Roadmap checks in a task's run (Roadmap design §7.2): the lead of a code step whose work item serves
 * Roadmap parts is told their criteria and writes checks, reviewers see them, and the Preview runs them
 * on the app Open project started. A pass waits for the merge; a failure goes back to the developer.
 * API checks need no browser, so they drive these tests against a small dev server.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { git } from '../src/git.ts';
import type { Capturer } from '../src/preview.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { roadmapSnapshot } from '../src/roadmap/snapshot.ts';
import { TryoutService } from '../src/tryout.ts';
import type { Runtime } from '../src/runtime.ts';
import { evidenceGaps } from '../src/workflow/evidence.ts';
import { cleanup, fakeProbe, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const rt of runtimes.splice(0)) {
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const DEV_SERVER = `
import { createServer } from 'node:http';
const port = Number(process.env.PORT);
createServer((req, res) => {
  if (req.url === '/api/notes') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[{"text":"kept"}]'); return; }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>' + req.url + '</h1>');
}).listen(port, '127.0.0.1');
`;
const RECIPE = { url: 'http://localhost:{port}', services: [{ id: 'web', run: [process.execPath, 'server.mjs'], kind: 'web', ready: { http: '/' } }] };
const capture: Capturer = async (input) => input.viewports.flatMap((viewport) => input.screens.map((screen) => ({
  screen, viewport, url: new URL(screen.path, input.baseUrl).href, png: PNG, status: 200, error: null, consoleErrors: [], pageErrors: [],
})));

/** The lead's calls in a phase (the fixture answers the reuse check before them; makeRuntime). */
const work = (backend: ScriptedBackend, phase: string) => backend.calls.filter((c) => c.role === 'lead' && c.phase === phase);

/** `app: false`: a project with nothing to start (no launch recipe) and its screenshots off, a command-line tool say. */
async function setup(script: ScriptFn, options: { app?: boolean } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'fallback', reason: 'test', options: adapter.modelOptions([...adapter.knownModels]),
  });
  const rt = makeRuntime(dir, {}, { backend, previewCapture: capture, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  writeFileSync(join(repo, 'server.mjs'), DEV_SERVER);
  await git(repo, ['add', 'server.mjs']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'dev server']);
  const project = await rt.projects.register({ repoPath: repo, name: 'Notes', settings: options.app === false ? { preview: false } : { preview: { paths: ['/'] }, launch: RECIPE } }, 'test');
  for (const [name, role, provider] of [['Leo', 'Lead developer', 'claude-code'], ['Maya', 'Code reviewer', 'codex'], ['Nova', 'QA reviewer', 'antigravity']] as const) {
    rt.agents.create({ name, role, provider }, 'test');
  }
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Jegyzetek', committed: true }, 't');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'A jegyzet újratöltés után is megvan', 't');
  return { rt, backend, project, part, criterion };
}

/** The implementation writes a file and ends with the checks `checks` gives for its round. */
function lead(checks: (round: number, criterionId: string) => unknown, criterionId: () => string): ScriptFn {
  const runs = new Map<string, number>();
  return async (req: ExecutionRequest) => {
    if (req.role === 'reviewer') return { answer: APPROVE };
    if (req.mode === 'workspace_write') {
      const n = (runs.get(req.phase) ?? 0) + 1;
      runs.set(req.phase, n);
      writeFileSync(join(req.cwd, `${req.phase}-${n}.txt`), `${req.phase}\n`);
      const maintenance = req.prompt.includes('ROADMAP MAINTENANCE REQUIRED') ? `\n\`\`\`orqestria-roadmap-changes\n${JSON.stringify({
        requestId: `notes-${req.phase}-${n}`, expectedVersion: Number(/Observed plan version: (\d+)/.exec(req.prompt)![1]), changes: [],
        reason: 'This verification fixture only adds phase notes and checks the existing notes API; the documented capability and acceptance are unchanged.',
      })}\n\`\`\`` : '';
      if (req.phase !== 'implementation') return { answer: `Docs updated.${maintenance}` };
      return { answer: `Done.\n\`\`\`orqestria-screens\n[]\n\`\`\`\n\`\`\`orqestria-checks\n${JSON.stringify(checks(n, criterionId()))}\n\`\`\`${maintenance}` };
    }
    return { answer: `# ${req.phase}\n\nContent.` };
  };
}

/** A command check that reads the file the implementation wrote and expects `text` in it. */
const commandCheck = (criterionId: string, text: string) => [{ criterionId, kind: 'command', argv: [process.execPath, '-e', "process.stdout.write(require('fs').readFileSync('implementation-1.txt', 'utf8'))"], expectStdout: text }];
const apiCheck = (criterionId: string, status: number) => [{ criterionId, kind: 'api', requests: [{ method: 'GET', path: '/api/notes', expectStatus: status, expectJson: { '0.text': 'kept' } }] }];

describe('Roadmap checks in a run', () => {
  it('publishes current test proof after a terminal Dynamic repair changes only documentation and the check definition', async () => {
    let criterionId = '';
    let writes = 0;
    const { rt, backend, project, part, criterion } = await setup(async request => {
      if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'The export total and its verification are checked.', findings: [], verified: [1] }) };
      if (request.phase !== 'dynamic' || request.mode !== 'workspace_write') return { answer: 'The existing export is the required capability.' };
      const round = ++writes;
      if (round === 1) writeFileSync(join(request.cwd, 'export.cjs'), "console.log('Total: 42');\n");
      else {
        mkdirSync(join(request.cwd, 'docs'), { recursive: true });
        writeFileSync(join(request.cwd, 'docs/export.md'), 'The exported total is 42. The check now expects the actual output format.\n');
      }
      const checks = [{ criterionId, kind: 'command', argv: [process.execPath, 'export.cjs'], expectStdout: round === 1 ? 'Exported total: 42' : 'Total: 42' }];
      const maintenance = request.prompt.includes('ROADMAP MAINTENANCE REQUIRED') ? `\n\`\`\`orqestria-roadmap-changes\n${JSON.stringify({
        requestId: `export-verification-${round}`, expectedVersion: Number(/Observed plan version: (\d+)/.exec(request.prompt)![1]), changes: [],
        reason: 'The fixture verifies the existing export capability; only the documented command expectation changes during repair.',
        exempt: [{ path: 'export.cjs', reason: 'Isolated orchestration fixture program.' }, ...(round > 1 ? [{ path: 'docs/export.md', reason: 'Records the corrected verification command without changing the export.' }] : [])],
      })}\n\`\`\`` : '';
      return { answer: `Export verification prepared.\n\`\`\`orqestria-screens\n[{"path":"/","title":"Export result"}]\n\`\`\`\n\`\`\`orqestria-checks\n${JSON.stringify(checks)}\n\`\`\`${maintenance}` };
    });
    criterionId = criterion.id;
    const models = rt.providers.models.bind(rt.providers);
    vi.spyOn(rt.providers, 'models').mockImplementation(async provider => {
      const catalog = await models(provider);
      return { ...catalog, source: 'live', options: catalog.options?.map(option => ({ ...option, inputModalities: ['text', 'image'] })) };
    });
    rt.projects.update(project.id, { settings: { ...project.settings, testCommand: [process.execPath, '-e', "require('node:assert').match(require('node:fs').readFileSync('export.cjs', 'utf8'), /Total: 42/)"] } }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Verify the exported total',
      description: 'The export reports the recorded total and its preview can be checked.', acceptance: ['The export reports total 42'],
      acceptanceChecks: [[{ kind: 'test' }, { kind: 'preview' }, { kind: 'review' }]], runPolicy: { weight: 'normal', reviewRounds: 1 } }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 'test');
    const testChecks = vi.spyOn(rt.orchestrator as unknown as { executeTestCheck: (...args: unknown[]) => Promise<unknown> }, 'executeTestCheck');
    // A recovered completion carries this terminal policy into its code repair. Seed only
    // that initial condition; all reviews, host checks, repair and completion below are real.
    const unsubscribe = rt.events.subscribe(event => {
      if (event.type === 'phase_attempt.queued' && event.payload.workItemId === item.id && event.payload.phase === 'dynamic' && event.payload.attempt === 1) {
        rt.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.finalVerification', json('true')) WHERE id = ?").run(event.payload.attemptId as string);
      }
    });
    try {
      await rt.orchestrator.start(item.id, 'test');
      await rt.orchestrator.waitForIdle();
    } finally { unsubscribe(); }

    const run = rt.orchestrator.latestRun(item.id)!;
    const attempts = rt.orchestrator.attempts(run.id);
    const changes = attempts.filter(attempt => attempt.phase === 'dynamic');
    expect(changes, run.blockedReason ?? JSON.stringify(attempts.map(attempt => ({ phase: attempt.phase, state: attempt.state, outcome: attempt.outcome })))).toHaveLength(2);
    const repair = changes[1]!;
    const original = rt.orchestrator.artifact(changes[0]!.artifactId!);
    const repaired = rt.orchestrator.artifact(repair.artifactId!);
    expect(repaired.commitSha).not.toBe(original.commitSha);
    expect((await git(rt.worktrees.forWorkItem(item.id)!.path, ['diff', '--name-only', original.commitSha!, repaired.commitSha!])).stdout.trim()).toBe('docs/export.md');
    expect(repair.selection.preReviewTest).toMatchObject({ result: 'passed', commitSha: repaired.commitSha, origin: 'project' });
    expect(repair.selection.finalVerification).toBe(true);
    expect(rt.roadmapEvidence.verifications(project.id).map(entry => entry.result)).toEqual(['failed', 'passed']);
    const previews = attempts.filter(attempt => attempt.phase === 'preview');
    expect(previews.map(attempt => attempt.state)).toEqual(['failed', 'complete']);
    expect(previews[1]!.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'passed', execution: expect.objectContaining({ state: 'completed', exitCode: 0 }) })]);
    const evidence = rt.workItems.get(item.id).evidence;
    expect(evidence.some(entry => entry.kind === 'test' && entry.invalidatedByAttempt === repair.id)).toBe(true);
    expect(backend.calls.filter(call => call.role === 'lead' && call.phase === 'dynamic' && call.mode === 'workspace_write')).toHaveLength(2);
    expect(run.state, run.blockedReason ?? '').toBe('completed');
    // Each author checkpoint already ran its selected command. The final test phase
    // validates and publishes that cache instead of running the same command a third time.
    expect(testChecks).toHaveBeenCalledTimes(2);
    expect(evidenceGaps(rt.workItems.get(item.id), run.id)).toEqual([]);
    const test = attempts.filter(attempt => attempt.phase === 'testing').at(-1)!;
    expect(rt.orchestrator.artifact(test.artifactId!).commitSha).toBe(repaired.commitSha);
    expect(evidence).toContainEqual(expect.objectContaining({ kind: 'test', ref: test.artifactId, runId: run.id }));
    expect(evidence.find(entry => entry.kind === 'test' && entry.ref === test.artifactId)?.invalidatedByAttempt).toBeUndefined();
  }, 90_000);

  it.each(['none', 'off'] as const)('does not repeat a terminal %s test phase or an explicitly skipped preview merely because they produced no proof', async testMode => {
    const { rt, backend, project, part } = await setup(async request => {
      if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'The exported metadata is present.', findings: [], verified: [1] }) };
      if (request.phase !== 'dynamic' || request.mode !== 'workspace_write') return { answer: 'The metadata remains within the existing export capability.' };
      writeFileSync(join(request.cwd, 'metadata.txt'), 'Export metadata retained.\n');
      const maintenance = request.prompt.includes('ROADMAP MAINTENANCE REQUIRED') ? `\n\`\`\`orqestria-roadmap-changes\n${JSON.stringify({
        requestId: 'export-metadata', expectedVersion: Number(/Observed plan version: (\d+)/.exec(request.prompt)![1]), changes: [],
        reason: 'The isolated metadata fixture adds no product capability.', exempt: [{ path: 'metadata.txt', reason: 'Synthetic export metadata.' }],
      })}\n\`\`\`` : '';
      return { answer: `Metadata retained.\n\`\`\`orqestria-screens\n[]\n\`\`\`${maintenance}` };
    });
    if (testMode === 'off') rt.projects.update(project.id, { settings: { ...project.settings, testCommand: false } }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Retain export metadata',
      acceptance: ['The export metadata is present'], acceptanceChecks: [[{ kind: 'review' }]], runPolicy: { weight: 'normal' } }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 'test');
    const unsubscribe = rt.events.subscribe(event => {
      if (event.type === 'phase_attempt.queued' && event.payload.workItemId === item.id && event.payload.phase === 'dynamic' && event.payload.attempt === 1) {
        rt.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.finalVerification', json('true')) WHERE id = ?").run(event.payload.attemptId as string);
      }
    });
    try {
      await rt.orchestrator.start(item.id, 'test');
      await rt.orchestrator.waitForIdle();
    } finally { unsubscribe(); }
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state, run.blockedReason ?? '').toBe('completed');
    const attempts = rt.orchestrator.attempts(run.id);
    expect(attempts.filter(attempt => attempt.phase === 'testing')).toHaveLength(1);
    expect(attempts.filter(attempt => attempt.phase === 'preview')).toHaveLength(1);
    expect(rt.workItems.get(item.id).evidence.filter(entry => entry.kind === 'test' || entry.kind === 'preview')).toEqual([]);
    expect(backend.calls.filter(call => call.role === 'lead' && call.phase === 'dynamic' && call.mode === 'workspace_write')).toHaveLength(1);
    expect(rt.events.matching(project.id, 'preview.finished', 'workItemId', item.id)).toEqual([expect.objectContaining({ payload: expect.objectContaining({ skipped: true }) })]);
  }, 60_000);

  it.each(['command', 'api'] as const)('finishes the real %s-only run and autonomously merges without inventing a screen', async kind => {
    let criterionId = '';
    const { rt, backend, project, part, criterion } = await setup(lead((_round, id) => kind === 'command' ? commandCheck(id, 'implementation') : apiCheck(id, 200), () => criterionId), { app: kind === 'api' });
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Read the exported data', acceptance: ['The data can be read'] }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 'test');
    const conversationId = randomUUID(), stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations(id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(conversationId, project.id, item.title, 'test', stamp, stamp);
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: null, originMessageId: null,
      title: item.title, summary: '', consult: [], path: 'chat', autonomy: 'autonomous', status: 'awaiting_unblock', settings: { ...HUB_TASK_DEFAULTS } }, 'test');
    rt.chat.tasks.update(task.id, { workItemIds: [item.id], spec: { title: item.title, description: item.description, acceptance: item.acceptance, lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], subtasks: [], dependsOn: [], askBeforeStart: false, askBeforeMerge: false, reason: '' },
      question: { kind: 'unblock', text: 'Waiting for retained proof', why: 'Waiting for retained proof', title: item.title, workItemId: item.id, speaker: 'Leo', choices: [], serious: true, machineReason: { kind: 'completion_preview', title: item.title } } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    await rt.chat.idle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state, run.blockedReason ?? '').toBe('completed');
    const preview = rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'preview').at(-1)!;
    expect(preview.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'passed', artifactId: preview.artifactId })]);
    expect(rt.attachments.forOwner('preview', preview.artifactId!)).toEqual([]);
    expect(rt.workItems.get(item.id).evidence.some(entry => entry.kind === 'preview')).toBe(false);
    const calls = backend.calls.length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    rt.chat.recover();
    await rt.chat.supervise();
    await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(integrate).toHaveBeenCalledTimes(1);
    expect(backend.calls).toHaveLength(calls);
    expect(rt.roadmapEvidence.currentChecks(project.id).map(check => check.id)).toContain((preview.selection.roadmapCheckResults as Array<{ checkId: string }>)[0]!.checkId);
    await rt.chat.reconcileCompletion(task.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(integrate).toHaveBeenCalledTimes(1);
  }, 60_000);

  it.each([{ recipe: 'settings', repair: false }, { recipe: 'settings', repair: true }, { recipe: 'worktree', repair: false }])('runs and repairs app checks when a $recipe launch recipe becomes available after the run started without one (first check fails: $repair)', async ({ recipe, repair }) => {
    let criterionId = '';
    let makeAvailable = (_cwd: string) => {};
    const author = lead((round, id) => apiCheck(id, repair && round === 1 ? 503 : 200), () => criterionId);
    const { rt, project, part, criterion } = await setup(async request => {
      if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'The saved note is checked.', findings: [], verified: [1] }) };
      const answer = await author(request);
      if (request.phase === 'implementation' && request.mode === 'workspace_write') {
        makeAvailable(request.cwd);
        return { ...answer, answer: answer.answer!.replace('orqestria-screens\n[]', `orqestria-screens\n${JSON.stringify([{ path: '/', title: 'Customer notes' }])}`) };
      }
      return answer;
    }, { app: false });
    criterionId = criterion.id;
    const models = rt.providers.models.bind(rt.providers);
    vi.spyOn(rt.providers, 'models').mockImplementation(async provider => {
      const catalog = await models(provider);
      return { ...catalog, source: 'live', options: catalog.options?.map(option => ({ ...option, inputModalities: ['text', 'image'] })) };
    });
    rt.projects.update(project.id, { settings: { preview: { paths: ['/'] } } }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Start the customer notes API', acceptance: ['Notes can be read'], acceptanceChecks: [[{ kind: 'preview' }, { kind: 'review' }]] }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    let startedWithoutApp = false;
    makeAvailable = cwd => {
      startedWithoutApp ||= rt.orchestrator.latestRun(item.id)!.steps!.preview!.checksWithoutApp === true;
      if (recipe === 'worktree') {
        mkdirSync(join(cwd, '.orqestria'), { recursive: true });
        writeFileSync(join(cwd, '.orqestria', 'launch.json'), JSON.stringify(RECIPE));
      } else rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, launch: RECIPE } }, 'test');
    };
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(startedWithoutApp).toBe(true);
    expect(rt.roadmapEvidence.verifications(project.id).map(entry => entry.result)).toEqual(repair ? ['failed', 'passed'] : ['passed']);
    expect(rt.roadmapEvidence.verifications(project.id).at(-1)).toMatchObject({ kind: 'api', result: 'passed', stage: 'branch', evidence: { log: ['1. GET /api/notes: 200'] } });
    expect(rt.orchestrator.latestRun(item.id)!.state, rt.orchestrator.latestRun(item.id)!.blockedReason ?? '').toBe('completed');
    expect(rt.orchestrator.latestRun(item.id)!.steps!.preview!.checksWithoutApp).not.toBe(true);
    expect(rt.workItems.get(item.id).evidence.some(entry => entry.standsInFor?.includes('preview'))).toBe(false);
    expect(rt.workItems.get(item.id).evidence.some(entry => entry.kind === 'preview')).toBe(true);
    if (recipe === 'worktree') {
      expect(existsSync(join(project.repoPath, '.orqestria', 'launch.json'))).toBe(false);
      expect(rt.projects.get(project.id).settings.launch).toBeUndefined();
    }
  }, 60_000);

  it.each(['command', 'api'] as const)('adds verification when %s criteria first become linked during implementation', async kind => {
    let criterionId = '';
    let makeAvailable = (_cwd: string) => {};
    const author = lead((_round, id) => kind === 'api' ? apiCheck(id, 200) : commandCheck(id, 'implementation'), () => criterionId);
    const { rt, project, part, criterion } = await setup(async request => {
      if (request.prompt.includes('orqestria-roadmap-classification')) {
        return { answer: JSON.stringify({ kind: 'existing', itemIds: [part.id] }) };
      }
      if (request.phase === 'implementation' && request.mode === 'workspace_write') makeAvailable(request.cwd);
      return author(request);
    }, { app: false });
    criterionId = criterion.id;
    if (kind === 'api') rt.projects.update(project.id, { settings: { preview: { paths: ['/'] } } }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', template: 'small', title: 'Build the new data export' }, 'test');
    let beganWithoutChecks = false;
    makeAvailable = cwd => {
      beganWithoutChecks = !rt.orchestrator.latestRun(item.id)!.phases.includes('preview');
      if (kind === 'api') {
        mkdirSync(join(cwd, '.orqestria'), { recursive: true });
        writeFileSync(join(cwd, '.orqestria', 'launch.json'), JSON.stringify(RECIPE));
      }
    };
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(beganWithoutChecks, JSON.stringify(rt.orchestrator.attempts(run.id).map(a => ({ phase: a.phase, outcome: a.outcome })))).toBe(true);
    expect(run.state, run.blockedReason ?? '').toBe('completed');
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([expect.objectContaining({ kind, result: 'passed', stage: 'branch' })]);
    expect(rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'preview')).toHaveLength(1);
    expect(run.steps?.preview?.checksWithoutApp).toBe(kind === 'command');
  }, 60_000);

  it('keeps a disabled preview off when a recipe appears while still running its command checks', async () => {
    let criterionId = '';
    let makeAvailable = () => {};
    const author = lead((_round, id) => [...apiCheck(id, 200), ...commandCheck(id, 'implementation')], () => criterionId);
    const { rt, project, part, criterion } = await setup(async request => {
      const answer = await author(request);
      if (request.phase === 'implementation' && request.mode === 'workspace_write') makeAvailable();
      return answer;
    }, { app: false });
    criterionId = criterion.id;
    makeAvailable = () => rt.projects.update(project.id, { settings: { preview: false, launch: RECIPE } }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Print the total with optional API support' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(rt.orchestrator.latestRun(item.id)!.steps!.preview!.checksWithoutApp).toBe(true);
    expect(rt.roadmapEvidence.verifications(project.id).map(entry => [entry.kind, entry.result])).toEqual([['command', 'passed']]);
    expect(rt.projects.get(project.id).settings.preview).toBe(false);
    expect(rt.events.readAfter({ projectId: project.id }).some(event => event.type === 'run.preview_available')).toBe(false);
  }, 60_000);

  it('keeps required app checks when an available launch recipe later disappears', async () => {
    let criterionId = '';
    let makeAvailable = () => {};
    const author = lead((_round, id) => apiCheck(id, 200), () => criterionId);
    const { rt, project, part, criterion } = await setup(async request => {
      const answer = await author(request);
      if (request.phase === 'implementation' && request.mode === 'workspace_write') makeAvailable();
      return answer;
    }, { app: false });
    criterionId = criterion.id;
    rt.projects.update(project.id, { settings: { preview: { paths: ['/'] } } }, 'test');
    makeAvailable = () => {
      rt.projects.update(project.id, { settings: { preview: { paths: ['/'] }, launch: RECIPE } }, 'test');
      makeAvailable = () => {};
    };
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Read the notes API' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    const unsubscribe = rt.events.subscribe(event => {
      if (event.projectId === project.id && event.type === 'run.preview_available') rt.projects.update(project.id, { settings: { preview: { paths: ['/'] } } }, 'test');
    });
    try {
      await rt.orchestrator.start(item.id, 'test');
      await rt.orchestrator.waitForIdle();
    } finally { unsubscribe(); }

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.steps!.preview!.checksWithoutApp).not.toBe(true);
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toMatchObject({ code: 'verification_failed', check: 'roadmap', outcome: 'unavailable' });
    expect(rt.roadmapEvidence.checksOfWorkItem(project.id, item.id).map(check => check.definition.kind)).toEqual(['api']);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
  }, 60_000);

  it('records a distinct receipt for every check sharing a criterion, including duplicate definitions', async () => {
    let criterionId = '';
    const { rt, project, part, criterion } = await setup(lead((_n, id) => [
      ...apiCheck(id, 200),
      { criterionId: id, kind: 'api', requests: [{ method: 'GET', path: '/notes/new', expectStatus: 200 }] },
      ...apiCheck(id, 200),
    ], () => criterionId));
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Create and revisit notes' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    const saved = rt.roadmapEvidence.checksOfWorkItem(project.id, item.id);
    const receipts = rt.roadmapEvidence.verifications(project.id);
    expect(receipts).toHaveLength(3);
    expect(new Set(receipts.map(receipt => receipt.checkId)).size).toBe(3);
    expect(receipts.map(receipt => receipt.checkId).sort()).toEqual(saved.map(check => check.id).sort());
    for (const receipt of receipts) {
      const definition = saved.find(check => check.id === receipt.checkId)!.definition;
      expect(definition.kind).toBe('api');
      if (definition.kind === 'api') expect(receipt.evidence.log.join('\n')).toContain(definition.requests[0]!.path);
      expect(receipt.result).toBe('passed');
    }
  }, 60_000);

  it.each(['not_run', 'missing'] as const)('returns unavailable %s checks to the lead and stops after unchanged repair attempts', async (result) => {
    const tryout = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async input => ({
      verdict: { kind: 'shown' }, shots: [], url: null, report: 'Required check unavailable.',
      checks: result === 'missing' ? [] : (input.checks ?? []).map(def => ({ def, outcome: { result: 'not_run', log: [], failedStep: null, reason: 'Required browser unavailable.', pictures: [] } })),
    }));
    let criterionId = '';
    const { rt, backend, project, part, criterion } = await setup(lead((_n, id) => apiCheck(id, 200), () => criterionId));
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Required notes check' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toBeTruthy();
    expect(run.blockedDetail).toMatchObject({ code: 'verification_failed', check: 'roadmap', outcome: 'unavailable', artifactId: expect.any(String) });
    expect(rt.workItems.get(item.id).state).not.toBe('done');
    expect(tryout).toHaveBeenCalledTimes(3);
    expect(rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'implementation')).toHaveLength(3);
    expect(backend.calls.some(call => call.role === 'lead' && call.phase === 'implementation' && call.prompt.includes('Roadmap'))).toBe(true);
    expect(rt.roadmapEvidence.verifications(project.id).some(verification => verification.result === 'passed')).toBe(false);
  });

  it('tells the lead the criteria, shows reviewers the checks, and a passing check waits for the merge', async () => {
    let criterionId = '';
    const { rt, backend, project, part, criterion } = await setup(lead((_n, id) => apiCheck(id, 200), () => criterionId));
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Notes stay' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state, rt.orchestrator.latestRun(item.id)!.blockedReason ?? '').toBe('completed');
    const leadPrompt = work(backend, 'implementation')[0]!.prompt;
    expect(leadPrompt).toContain('ROADMAP PARTS THIS WORK SERVES');
    expect(leadPrompt).toContain(`A jegyzet újratöltés után is megvan (id: ${criterion.id})`);
    expect(leadPrompt).toContain('orqestria-checks');
    const review = backend.calls.find((c) => c.role === 'reviewer' && c.phase === 'implementation')!.prompt;
    expect(review).toContain('ROADMAP CHECKS THE AUTHOR WROTE');
    expect(review).toContain('a check that would pass without the change is a finding');

    expect(rt.roadmapEvidence.currentChecks(project.id)).toEqual([]);
    expect(rt.roadmapEvidence.checksOfWorkItem(project.id, item.id).map((k) => [k.criterionId, k.criterionVersion, k.workItemId, k.sourceRunId])).toEqual([[criterion.id, 1, item.id, rt.orchestrator.latestRun(item.id)!.id]]);
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => [v.stage, v.result, v.kind])).toEqual([['branch', 'passed', 'api']]);
    const snap = roadmapSnapshot(rt, project.id);
    expect(snap.progress.criteria[criterion.id]!.state).toBe('waiting_merge');
    expect(snap.progress.items[part.id]!.percent).toBe(0);
    expect(rt.previews.list(item.id)[0]!.report).toContain('Roadmap checks: 1 passed');
  }, 60_000);

  it('sends a failing check back to the developer with its step, and goes on once it passes', async () => {
    let criterionId = '';
    const { rt, backend, project, part, criterion } = await setup(lead((n, id) => apiCheck(id, n === 1 ? 201 : 200), () => criterionId));
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Notes stay' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state, rt.orchestrator.latestRun(item.id)!.blockedReason ?? '').toBe('completed');
    const preview = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).filter((a) => a.phase === 'preview');
    expect(preview.map((a) => a.outcome?.startsWith('sent back') ? a.outcome : a.state)).toEqual(['sent back: a Roadmap check failed', 'complete']);
    const fix = work(backend, 'implementation')[1]!.prompt;
    expect(fix).toContain('A jegyzet újratöltés után is megvan');
    expect(fix).toContain('answered 200, not 201');
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => v.result)).toEqual(['failed', 'passed']);
  }, 60_000);

  it('runs a command check of a project with no app to start, and the merged code proves the criterion', async () => {
    let criterionId = '';
    const { rt, backend, project, part, criterion } = await setup(lead((_n, id) => commandCheck(id, 'implementation'), () => criterionId), { app: false });
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Print the total' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state, rt.orchestrator.latestRun(item.id)!.blockedReason ?? '').toBe('completed');
    // Nothing to photograph: the lead is not asked for screens.
    expect(work(backend, 'implementation')[0]!.prompt).not.toContain('orqestria-screens');
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => [v.stage, v.result, v.kind])).toEqual([['branch', 'passed', 'command']]);
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]!.state).toBe('waiting_merge');

    expect((await rt.integration.integrate(item.id, 'person')).state).toBe('completed');
    await rt.roadmapVerifier.idle();
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]!.state).toBe('verified');
    expect(roadmapSnapshot(rt, project.id).progress.items[part.id]!.percent).toBe(100);
  }, 90_000);

  it('accepts the app picture retained by a Roadmap check when no separate screen was requested', async () => {
    let criterionId = '';
    const { rt, project, part, criterion } = await setup(lead((_n, id) => apiCheck(id, 200), () => criterionId));
    criterionId = criterion.id;
    vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async input => ({ report: 'API report and captured result', shots: [], url: 'http://localhost/', verdict: { kind: 'shown' },
      checks: (input.checks ?? []).map(def => ({ def, outcome: { result: 'passed', log: [], failedStep: null, reason: null, pictures: [{ caption: 'Export result', png: PNG }] } })),
    }));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Inspect the export result' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state, run.blockedReason ?? '').toBe('completed');
    const attempt = rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'preview').at(-1)!;
    expect(rt.attachments.forOwner('preview', attempt.artifactId!)).toHaveLength(1);
  }, 60_000);

  it('returns a completed command failure to the lead and verifies its corrected program with the unchanged check', async () => {
    let criterionId = '';
    let observed: Runtime | undefined;
    const author = lead((_n, id) => [{ criterionId: id, kind: 'command', argv: [process.execPath, 'total.cjs'], expectStdout: 'Total: 42' }], () => criterionId);
    const { rt, backend, project, part, criterion } = await setup(async request => {
      const answer = await author(request);
      if (request.phase === 'implementation' && request.mode === 'workspace_write') {
        const repairing = observed?.db.prepare("SELECT 1 FROM roadmap_verifications WHERE criterion_id = ? AND result = 'failed'").get(criterionId);
        writeFileSync(join(request.cwd, 'total.cjs'), `console.log('Total: ${repairing ? 42 : 41}');\n`);
      }
      return answer;
    }, { app: false });
    observed = rt;
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Print the total' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state, run.blockedReason ?? '').toBe('completed');
    const attempt = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'preview')!;
    expect(attempt.selection.recoveryRequired).not.toBe(true);
    expect(attempt.selection.roadmapChecksInFlight).toEqual([]);
    expect(attempt.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'failed', execution: expect.objectContaining({ runner: 'project_verification', state: 'completed', exitCode: 0 }) })]);
    expect(rt.roadmapEvidence.verifications(project.id).map((v) => [v.stage, v.result, v.kind, v.evidence.reason])).toEqual([
      ['branch', 'failed', 'command', 'the output does not contain "Total: 42"'], ['branch', 'passed', 'command', null],
    ]);
    expect(rt.previews.list(item.id).some(preview => preview.report.includes('Roadmap checks: 0 passed, 1 failed'))).toBe(true);
    const repairs = backend.calls.filter((call) => call.role === 'lead' && call.phase === 'implementation' && call.mode === 'workspace_write');
    expect(rt.orchestrator.attempts(run.id).filter(attempt => attempt.phase === 'implementation')).toHaveLength(2);
    expect(repairs.some(repair => repair.prompt.includes('the output does not contain'))).toBe(true);
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]!.state).not.toBe('verified');
  }, 90_000);

  it('keeps the browser and API checks of a project with no app to start as before: not run, and nothing blocks', async () => {
    let criterionId = '';
    const { rt, project, part, criterion } = await setup(lead((_n, id) => apiCheck(id, 200), () => criterionId), { app: false });
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Notes stay' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state, rt.orchestrator.latestRun(item.id)!.blockedReason ?? '').toBe('completed');
    expect(rt.roadmapEvidence.checksOfWorkItem(project.id, item.id)).toEqual([]);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
    expect(rt.previews.list(item.id)).toEqual([]);
  }, 60_000);

  it('classifies development documentation explicitly and gives it no product criteria', async () => {
    const author = lead(() => [], () => '');
    const { rt, backend, project } = await setup((req) => {
      if (req.prompt.startsWith('Classify this authorized work item')) {
        expect(req.mode).toBe('read_only');
        return { answer: JSON.stringify({ kind: 'not_product', reason: 'Write local development phase notes without changing product behavior.' }) };
      }
      return author(req);
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Document the local development workflow' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(rt.roadmapClassification.requireClassified(item.id).decision.kind).toBe('not_product');
    expect(backend.calls.find((c) => c.role === 'lead' && c.phase === 'implementation' && c.mode === 'workspace_write')!.prompt).not.toContain('ROADMAP PARTS THIS WORK SERVES');
  }, 60_000);

  it('does not bind a lead answer to criteria edited after its authoring prompt', async () => {
    let criterionId = '';
    let changed = false;
    const { rt, project, part, criterion } = await setup(lead((_n, id) => apiCheck(id, 200), () => criterionId));
    criterionId = criterion.id;
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Notes stay' }, 'test');
    rt.roadmap.link(project.id, part.id, item.id, 't');
    // A person edits the criterion after the author's metadata proposal was staged, but before
    // its answer is frozen. The already-written check must retain its authoring version fence.
    const unsubscribe = rt.events.subscribe((event) => {
      if (changed || event.type !== 'roadmap.changes_staged' || event.payload.workItemId !== item.id) return;
      const run = rt.orchestrator.latestRun(item.id)!;
      if (rt.orchestrator.attempts(run.id).find((attempt) => attempt.id === event.payload.attemptId)?.phase !== 'implementation') return;
      changed = true;
      rt.roadmap.updateCriterion(project.id, criterion.id, { text: 'The note survives changing accounts', expectedVersion: criterion.version }, 'person');
    });
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    unsubscribe();
    expect(changed).toBe(true);
    expect(rt.orchestrator.latestRun(item.id)!.state, rt.orchestrator.latestRun(item.id)!.blockedReason ?? '').toBe('completed');
    expect(rt.roadmapEvidence.checksOfWorkItem(project.id, item.id)).toEqual([]);
    expect(rt.roadmapEvidence.verifications(project.id)).toEqual([]);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(0);
  }, 60_000);
});
