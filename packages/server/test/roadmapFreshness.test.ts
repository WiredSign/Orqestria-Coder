import { randomUUID } from 'node:crypto';
import { now } from '../src/db.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { git, gitText } from '../src/git.ts';
import { roadmapSnapshot } from '../src/roadmap/snapshot.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import type { CheckOutcome } from '../src/roadmap/checks.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
import { completedRoadmapIntegration } from './roadmapFixtures.ts';

let dir: string;
let rt: Runtime;
afterEach(async () => { await rt?.roadmapVerifier.idle(); rt?.close(); if (dir) cleanup(dir); });
const outcome = (result: CheckOutcome['result']): CheckOutcome => ({ result, log: [], pictures: [], failedStep: null, reason: result === 'passed' ? null : 'The save function is missing' });

async function commit(repo: string, source: string | null) {
  if (source !== null) { writeFileSync(join(repo, 'notes.mjs'), source); await git(repo, ['add', 'notes.mjs']); }
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'change notes']);
  return gitText(repo, ['rev-parse', 'HEAD']);
}

async function setup(options: { notRun?: boolean; script?: ScriptFn; onRun?: (call: number) => CheckOutcome } = {}) {
  dir = scratchDir();
  let calls = 0;
  const runner = vi.fn(async (_def: CheckDef, ctx: { cwd?: string; signal: AbortSignal }) => options.onRun ? options.onRun(calls++) : outcome(options.notRun ? 'not_run' : readFileSync(join(ctx.cwd!, 'notes.mjs'), 'utf8').includes('saveNote') ? 'passed' : 'failed'));
  const deps = { ...(options.script ? { backend: new ScriptedBackend({ script: options.script }) } : {}), roadmapChecks: { runners: { browser: runner, api: runner, test: runner, command: runner }, prepareTests: async () => undefined } };
  rt = makeRuntime(dir, {}, deps);
  const repo = await makeRepo(dir);
  const head = await commit(repo, 'export const saveNote = (text) => text;\n');
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Notes', committed: true }, 'test');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'Notes can be saved', 'test');
  const [check] = rt.roadmapEvidence.saveChecks(project.id, [{ criterionId: criterion.id, kind: 'test', file: 'notes.test.ts', name: 'saveNote' }], 'agent', null, { criterionVersions: { [criterion.id]: criterion.version }, commit: head });
  const record = (sha: string) => rt.roadmapEvidence.record(project.id, { criterionId: criterion.id, checkId: check!.id, kind: 'test', result: 'passed', stage: 'default', evidence: { log: [], pictures: [], reason: null, failedStep: null, commit: sha, workItemId: null }, by: 'runtime' });
  record(head);
  return { repo, head, project, part, criterion, check: check!, runner, record, deps };
}


function appliedChangeset(projectId: string, itemIds: string[], verification: 'pending' | 'started') {
  const work = rt.workItems.create({ projectId, type: 'task', title: 'Merged feature' }, 'test');
  const runId = randomUUID(), attemptId = randomUUID(), id = randomUUID();
  rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at) VALUES (?, ?, ?, 'task', '[]', 'completed', ?, ?)").run(runId, projectId, work.id, now(), now());
  rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, created_at, updated_at) VALUES (?, ?, 'implementation', 1, 'complete', ?, ?)").run(attemptId, runId, now(), now());
  rt.db.prepare("INSERT INTO roadmap_changesets (id, project_id, work_item_id, run_id, attempt_id, agent_id, request_id, base_version, payload, state, result, created_at) VALUES (?, ?, ?, ?, ?, 'agent', ?, 0, '{}', 'applied', ?, ?)").run(id, projectId, work.id, runId, attemptId, id, JSON.stringify({ itemIds, verification }), now());
  return id;
}

describe('Roadmap proof freshness', () => {
  it('immediately removes stale 100% after an external source deletion and reruns the previous check', async () => {
    const { repo, project, criterion, runner } = await setup();
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(100);
    await commit(repo, '// Feature removed\n');
    const stale = roadmapSnapshot(rt, project.id).progress;
    expect(stale.total.percent).toBe(0);
    expect(stale.criteria[criterion.id]?.state).toBe('changed');
    await rt.roadmapVerifier.idle();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]?.state).toBe('failed');
  });

  it('never revives an invalidated proof with a late result from the old commit', async () => {
    const { repo, head, project, record } = await setup({ notRun: true });
    await commit(repo, '// Feature removed\n');
    expect(record(head)).toBeNull();
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(0);
  });

  it('keeps an unavailable check stale without retrying on every snapshot or restart', async () => {
    const { repo, project, criterion, runner, deps } = await setup({ notRun: true });
    await commit(repo, '// Feature removed\n');
    roadmapSnapshot(rt, project.id);
    await rt.roadmapVerifier.idle();
    for (let i = 0; i < 3; i++) roadmapSnapshot(rt, project.id);
    await rt.roadmapVerifier.idle();
    expect(runner).toHaveBeenCalledTimes(1);
    rt.close();
    rt = makeRuntime(dir, {}, deps);
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]?.state).toBe('changed');
    await rt.roadmapVerifier.idle();
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('detects source changes across a restart before any page was opened', async () => {
    const { repo, project, deps } = await setup({ notRun: true });
    rt.close();
    await commit(repo, '// Feature removed while closed\n');
    rt = makeRuntime(dir, {}, deps);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(0);
  });

  it('preserves proof after an empty commit that changes no source tree', async () => {
    const { repo, project, runner } = await setup();
    await commit(repo, null);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(100);
    await rt.roadmapVerifier.idle();
    expect(runner).not.toHaveBeenCalled();
  });

  it('does not accept an in-flight result after a same-commit plan invalidation', async () => {
    let invalidate: () => void = () => undefined;
    const { repo, project, part, criterion, runner } = await setup({ onRun: (call) => {
      if (call === 0) { invalidate(); return outcome('passed'); }
      return outcome('failed');
    } });
    invalidate = () => rt.roadmapVerifier.invalidateParts(project.id, [part.id]);
    await commit(repo, '// Feature removed\n');
    roadmapSnapshot(rt, project.id);
    await rt.roadmapVerifier.idle();
    expect(runner).toHaveBeenCalledTimes(2);
    expect(rt.roadmapEvidence.verifications(project.id).filter((entry) => !entry.invalidatedAt).map((entry) => entry.result)).toEqual(['failed']);
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]?.state).toBe('failed');
  });

  it('fails closed while the default branch is unavailable and retries when it returns', async () => {
    const { repo, project, criterion, runner } = await setup();
    renameSync(join(repo, '.git'), join(repo, '.git-unavailable'));
    try { expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]?.state).toBe('changed'); }
    finally { renameSync(join(repo, '.git-unavailable'), join(repo, '.git')); }
    roadmapSnapshot(rt, project.id);
    await rt.roadmapVerifier.idle();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(100);
  });

  it('restoring a part requires new proof even when the source commit did not change', async () => {
    const { project, part, criterion, runner } = await setup({ notRun: true });
    rt.roadmap.archiveItem(project.id, part.id, { expectedVersion: part.version }, 'person');
    rt.roadmap.restoreItem(project.id, part.id, 'person');
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]?.state).toBe('changed');
    await rt.roadmapVerifier.idle();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(0);
  });

  it('authors missing checks once after an authorized applied change set, then proves the new criterion', async () => {
    let criterionId = '';
    const author = vi.fn(() => ({ answer: `\`\`\`orqestria-checks\n${JSON.stringify([{ criterionId, kind: 'test', file: 'notes.test.ts', name: 'saves notes' }])}\n\`\`\`` }));
    const { project, part, runner } = await setup({ script: author });
    const added = rt.roadmap.addCriterion(project.id, part.id, 'New saved note can be read', 'test');
    criterionId = added.id;
    const id = appliedChangeset(project.id, [part.id], 'pending');
    rt.roadmapVerifier.afterMaintenanceMerge(project.id, [part.id], id);
    rt.roadmapVerifier.afterMaintenanceMerge(project.id, [part.id], id);
    await rt.roadmapVerifier.idle();
    expect(author).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(100);
    expect(JSON.parse((rt.db.prepare('SELECT result FROM roadmap_changesets WHERE id = ?').get(id) as { result: string }).result).verification).toBe('finished');
  });

  it('resumes an authorized pending missing-check pass after restart', async () => {
    let criterionId = '';
    const author = vi.fn(() => ({ answer: `\`\`\`orqestria-checks\n${JSON.stringify([{ criterionId, kind: 'test', file: 'notes.test.ts', name: 'saves notes' }])}\n\`\`\`` }));
    const { project, part, deps } = await setup({ script: author });
    criterionId = rt.roadmap.addCriterion(project.id, part.id, 'New notes work', 'test').id;
    appliedChangeset(project.id, [part.id], 'pending');
    rt.close(); rt = makeRuntime(dir, {}, deps);
    rt.roadmapVerifier.resumeMaintenanceChecks();
    await rt.roadmapVerifier.idle();
    expect(author).toHaveBeenCalledTimes(1);
    expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(100);
  });

  it('never replays an ambiguous authoring call after restart and exposes its interrupted state', async () => {
    let criterionId = '';
    const author = vi.fn(() => ({ answer: `\`\`\`orqestria-checks\n${JSON.stringify([{ criterionId, kind: 'test', file: 'notes.test.ts', name: 'saves notes' }])}\n\`\`\`` }));
    const { project, part, deps } = await setup({ script: author });
    const added = rt.roadmap.addCriterion(project.id, part.id, 'Unproven new notes', 'test');
    criterionId = added.id;
    const id = appliedChangeset(project.id, [part.id], 'started');
    rt.close(); rt = makeRuntime(dir, {}, deps);
    rt.roadmapVerifier.resumeMaintenanceChecks();
    await rt.roadmapVerifier.idle();
    expect(author).not.toHaveBeenCalled();
    expect(roadmapSnapshot(rt, project.id).progress.criteria[added.id]?.state).toBe('open');
    expect(rt.roadmapVerifier.status(project.id).last?.notRun.some((entry) => entry.criterionId === added.id)).toBe(true);
    expect(rt.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'roadmap.check_interrupted'").get()).toEqual({ n: 1 });
    rt.roadmapVerifier.checkNow(project.id, [part.id], 'person');
    await rt.roadmapVerifier.idle();
    expect(author).toHaveBeenCalledTimes(1);
    expect(JSON.parse((rt.db.prepare('SELECT result FROM roadmap_changesets WHERE id = ?').get(id) as { result: string }).result).verification).toBe('finished');
  });

  it('a merge reruns earlier current checks even when its task authored no new checks', async () => {
    const { repo, project, criterion, runner } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Remove notes' }, 'test');
    const head = await commit(repo, '// Feature removed by another task\n');
    rt.roadmapVerifier.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await rt.roadmapVerifier.idle();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]?.state).toBe('failed');
  });
});

it.each(['missing', 'broken'] as const)('does not author a %s login recipe during passive freshness checks, but an explicit check can', async (recipeState) => {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script: () => ({ answer: '' }) });
  const runner = async () => outcome('passed');
  rt = makeRuntime(dir, {}, { backend, roadmapChecks: {
    launch: () => ({ startForCheck: async () => ({ state: 'running' as const, environmentId: 'login-check', url: 'http://app.invalid', dbCopy: true, env: {} }), release: async () => undefined }),
    runners: { browser: runner, api: runner, test: runner, command: runner }, prepareTests: async () => undefined,
  } });
  const repo = await makeRepo(dir), project = await rt.projects.register({ repoPath: repo }, 'test');
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Notes', committed: true }, 'test');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'Notes save', 'test');
  const head = await gitText(repo, ['rev-parse', 'HEAD']);
  rt.roadmapEvidence.saveChecks(project.id, [{ criterionId: criterion.id, kind: 'browser', login: true, steps: [{ goto: '/' }, { click: 'Save' }, { expectText: 'Saved' }] }], 'agent', null, { criterionVersions: { [criterion.id]: criterion.version }, commit: head });
  rt.roadmapEvidence.confirm(project.id, part.id, rt.roadmap.plan(project.id).version, 'test');
  if (recipeState === 'broken') rt.roadmapEvidence.saveLoginRecipe(project.id, { createCommand: [process.execPath, '-e', 'process.exit(1)', '{{email}}', '{{password}}'], loginSteps: [{ goto: '/login' }, { fill: 'Email', value: '{{email}}' }, { fill: 'Password', value: '{{password}}' }, { click: 'Sign in' }, { expectText: 'Home' }] }, 'test');
  await commit(repo, '// Source changed\n');
  roadmapSnapshot(rt, project.id); await rt.roadmapVerifier.idle();
  expect(backend.calls).toHaveLength(0);
  expect(rt.roadmapVerifier.status(project.id).last?.notRun.some(entry => entry.criterionId === criterion.id)).toBe(true);
  expect(roadmapSnapshot(rt, project.id).progress.criteria[criterion.id]?.state).toBe('changed');
  rt.roadmapVerifier.checkNow(project.id, [part.id], 'person'); await rt.roadmapVerifier.idle();
  expect(backend.calls.some(call => call.prompt.includes('Write how the runtime makes a test sign-in'))).toBe(true);
});
