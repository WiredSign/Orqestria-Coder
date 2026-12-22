/**
 * The coverage check on a real worktree before the lead's change set is accepted, and the part's
 * sources kept current when the change merges.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { now } from '../src/db.ts';
import { DomainError } from '../src/errors.ts';
import { git, gitText } from '../src/git.ts';
import { RoadmapMaintenance } from '../src/roadmap/maintenance.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
import { completedRoadmapIntegration } from './roadmapFixtures.ts';

let dir: string, repo: string, rt: Runtime, service: RoadmapMaintenance, base: string, partId: string;
let scope: { projectId: string; workItemId: string; runId: string; attemptId: string; agentId: string };

beforeEach(async () => {
  dir = scratchDir(); rt = makeRuntime(dir); repo = await makeRepo(dir);
  writeFileSync(join(repo, 'orders.ts'), 'export const orders = [];\n');
  await git(repo, ['add', 'orders.ts']); await git(repo, ['commit', '-m', 'Orders']);
  const project = await rt.projects.register({ repoPath: repo }, 't');
  const work = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Subscriptions', description: 'Monthly coffee subscriptions' }, 't');
  const runId = randomUUID(), attemptId = randomUUID();
  const author = rt.agents.create({ name: 'Author', role: 'Lead developer', provider: 'codex' }, 't');
  rt.db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,created_at,updated_at) VALUES(?,?,?,'task','[\"implementation\"]','active',?,?)").run(runId, project.id, work.id, now(), now());
  rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,lead_agent_id,created_at,updated_at) VALUES(?,?,'implementation',1,'executing',?,?,?)").run(attemptId, runId, author.id, now(), now());
  scope = { projectId: project.id, workItemId: work.id, runId, attemptId, agentId: author.id };
  partId = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Orders', committed: true, sources: [{ kind: 'code', path: 'orders.ts' }] }, 't').id;
  rt.roadmap.link(project.id, partId, work.id, 't');
  base = await gitText(repo, ['rev-parse', 'HEAD']);
  service = new RoadmapMaintenance({ db: rt.db, events: rt.events, roadmap: rt.roadmap, projects: rt.projects });
});
afterEach(() => { rt?.close(); if (dir) cleanup(dir); });

const version = () => rt.roadmap.plan(scope.projectId).version;
async function gaps(): Promise<string> {
  try { await service.checkCoverage(scope, { path: repo, baseSha: base }); return ''; } catch (error) {
    if (error instanceof DomainError) return error.message;
    throw error;
  }
}

it('refuses a change set that leaves a new file and a new route without a part', async () => {
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'subscriptions.ts'), "router.get('/subscriptions', list);\n");
  writeFileSync(join(repo, 'orders.ts'), "export const orders = [];\nrouter.post('/orders/:id/ship', ship);\n");
  service.stage(scope, { requestId: 'none', expectedVersion: version(), changes: [], reason: 'Nothing to change' });
  const message = await gaps();
  expect(message).toContain('src/subscriptions.ts');
  expect(message).toContain('/subscriptions');
  expect(message).not.toContain('/orders');

  service.stage(scope, { requestId: 'full', expectedVersion: version(), changes: [
    { op: 'add', key: 'subs', title: 'Subscriptions', description: 'Monthly coffee', kind: 'capability', parentId: null, criteria: ['A customer subscribes monthly'], sourcePaths: ['src/subscriptions.ts'] },
    { op: 'update', itemId: partId, criteria: ['An order is shipped'], sourcePaths: ['orders.ts'] },
  ] });
  expect(await gaps()).toBe('');
});

it('asks for the part of a deleted source to change, and passes a reasoned exemption', async () => {
  rmSync(join(repo, 'orders.ts'));
  writeFileSync(join(repo, 'helpers.ts'), 'export const round = (n: number) => Math.round(n);\n');
  service.stage(scope, { requestId: 'none', expectedVersion: version(), changes: [], reason: 'Cleanup' });
  const message = await gaps();
  expect(message).toContain('orders.ts');
  expect(message).toContain('Orders');
  expect(message).toContain('helpers.ts');

  service.stage(scope, { requestId: 'archive', expectedVersion: version(), changes: [{ op: 'archive', itemId: partId, reason: 'Orders moved to the shop', sourcePaths: ['orders.ts'] }], exempt: [{ path: 'helpers.ts', reason: 'A rounding helper with no behaviour of its own' }] });
  expect(await gaps()).toBe('');
});

/** Commits the worktree, seals the staged set beside the change and merges it, as an accepted review does. */
async function mergeStaged(message: string): Promise<string> {
  await git(repo, ['add', '-A']); await git(repo, ['commit', '-m', message]);
  const head = await gitText(repo, ['rev-parse', 'HEAD']);
  const artifactId = randomUUID();
  rt.db.prepare("INSERT INTO artifacts(id,project_id,run_id,phase,kind,content,content_hash,commit_sha,created_at) VALUES(?,?,?,'implementation','change','diff',?,?,?)").run(artifactId, scope.projectId, scope.runId, createHash('sha256').update(`${head}\ndiff`).digest('hex'), head, now());
  rt.db.prepare('UPDATE phase_attempts SET artifact_id=? WHERE id=?').run(artifactId, scope.attemptId);
  service.seal(scope.attemptId, artifactId, head);
  rt.db.prepare("UPDATE runs SET state='completed' WHERE id=?").run(scope.runId);
  rt.db.prepare("UPDATE phase_attempts SET state='complete' WHERE id=?").run(scope.attemptId);
  const integration = completedRoadmapIntegration(rt, scope.projectId, scope.workItemId, head);
  rt.db.prepare('UPDATE integrations SET base_sha=? WHERE id=?').run(base, integration.id);
  await service.afterMerge({ ...integration, baseSha: base });
  return head;
}

it('keeps the part sources current when the change merges', async () => {
  rmSync(join(repo, 'orders.ts'));
  writeFileSync(join(repo, 'shop.ts'), 'export const orders = [];\n');
  service.stage(scope, { requestId: 'move', expectedVersion: version(), changes: [{ op: 'update', itemId: partId, description: 'Orders live in the shop', sourcePaths: ['orders.ts', 'shop.ts'] }] });
  const head = await mergeStaged('Orders in the shop');
  expect(service.status(scope.workItemId, scope.runId)?.result).toMatchObject({ commit: head });
  expect(rt.roadmap.item(scope.projectId, partId).sources).toEqual([{ kind: 'code', path: 'shop.ts' }]);
});

it('lets a folder claim cover a starter kit, and keeps the folder as the part source when the change merges', async () => {
  mkdirSync(join(repo, 'app', 'Models'), { recursive: true });
  for (let i = 0; i < 300; i++) writeFileSync(join(repo, 'app', 'Models', `Model${i}.php`), `<?php class Model${i} {}\n`);
  writeFileSync(join(repo, '.env.example'), 'APP_NAME=Laravel\nAPP_KEY=\nLOG_LEVEL=debug\nDB_HOST=127.0.0.1\n');
  service.stage(scope, { requestId: 'starter', expectedVersion: version(), changes: [{ op: 'update', itemId: partId, description: 'Orders run on the shop framework', sourcePaths: ['app/'] }] });
  expect(await gaps()).toBe('');
  await mergeStaged('Install the framework');
  expect(service.status(scope.workItemId, scope.runId)?.state).toBe('applied');
  expect(rt.roadmap.item(scope.projectId, partId).sources).toEqual([{ kind: 'code', path: 'orders.ts' }, { kind: 'code', path: 'app/' }]);
});

it('refuses a folder claim with no changed file under it', async () => {
  mkdirSync(join(repo, 'app'));
  writeFileSync(join(repo, 'app', 'home.php'), '<?php\n');
  service.stage(scope, { requestId: 'folders', expectedVersion: version(), changes: [{ op: 'update', itemId: partId, sourcePaths: ['app/', 'lib/'] }] });
  await mergeStaged('A home page');
  expect(service.status(scope.workItemId, scope.runId)?.state).toBe('conflict');
  expect(service.status(scope.workItemId, scope.runId)?.result?.reason).toBe(m.srv_roadmap_maintenance_folder_unchanged({ path: 'lib/' }));
});
