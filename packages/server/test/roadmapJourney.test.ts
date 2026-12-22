/** The accepted Roadmap journey, using scripted agents and real Git, launch and HTTP checks. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { TaskHandoff } from '../src/handoff.ts';
import type { Capturer } from '../src/preview.ts';
import { roadmapSnapshot } from '../src/roadmap/snapshot.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
let rt: Runtime | undefined;
afterEach(async () => {
  if (rt) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    await rt.roadmapVerifier.idle();
    for (const project of rt.projects.list()) {
      for (const environment of (await rt.launch.overview(project.id)).environments) {
        await rt.launch.stopEnvironment(environment.id, 'test');
      }
    }
    rt.close();
  }
  if (dir) cleanup(dir);
  rt = undefined;
  dir = undefined;
});

const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
const SERVER = `
import { createServer } from 'node:http';
const saves = false;
let note = null;
createServer((req, res) => {
  if (req.url === '/api/notes' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      if (saves) note = JSON.parse(body).text;
      res.writeHead(201, { 'content-type': 'application/json' }).end('{}');
    });
  } else if (req.url === '/api/notes') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: note }));
  } else res.writeHead(200).end('Customer notes');
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
// The screenshot fixture supplies the handoff evidence; the behavioral assertion still uses real HTTP.
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const capture: Capturer = async (input) => input.viewports.flatMap((viewport) => input.screens.map((screen) => ({
  screen, viewport, url: new URL(screen.path, input.baseUrl).href, png: PNG, status: 200, error: null, consoleErrors: [], pageErrors: [],
})));

it.each(['artifact_only', 'docs_commit'] as const)('carries a conversation through an approved plan and task, reconciles a failed write before retry and proves only the merged code (%s)', async documentation => {
  dir = scratchDir();
  let conversationId = '';
  let messageId = '';
  let criterionId = '';
  let partId = '';
  let attempts = 0;
  const backend = new ScriptedBackend({ script: (req) => {
    if (req.prompt.includes('REUSE DECISION REQUIRED')) {
      const report = JSON.parse(req.prompt.split('\n').find(line => line.startsWith('{"available"'))!) as { complete: boolean; candidates: Array<{ id: string }> };
      return { answer: JSON.stringify({ mode: 'extend', reason: 'Extend the existing notes server.', candidates: report.candidates.map(candidate => ({ id: candidate.id, action: 'extend', reason: 'The notes server owns storing and reading notes.' })), ...(!report.complete ? { limitations: 'Only the bounded candidates were inspected.' } : {}) }) };
    }
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Checks cover storing and reading the note.', findings: [], verified: req.phase === 'implementation' ? [1] : [] }) };
    if (req.prompt.startsWith('You are drafting the Roadmap')) return { answer: fence('json', {
      goal: 'Keep customer notes', audience: 'A small office', releaseGoal: 'Store and read notes', questions: [],
      items: [
        { key: 'customers', parentKey: null, title: 'Customers', kind: 'group', origin: 'asked', sources: [] },
        { key: 'notes', parentKey: 'customers', title: 'Customer notes', kind: 'page', origin: 'asked', sources: [{ conversationId, messageId }], criteria: ['A saved note can be read back'] },
      ],
    }) };
    if (req.prompt.includes('Now write the specification')) return { answer: fence('orqestria-task-spec', {
      workflow: 'task', // This fixture exercises the fixed implementation/preview/reconciliation path.
      title: 'Store customer notes', description: 'Save notes through the API and read them back.',
      acceptance: ['A saved note can be read back'], lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }],
      acceptanceChecks: [[{ kind: 'preview' }, { kind: 'review' }]],
      roadmap: { kind: 'existing', itemIds: [partId] },
      subtasks: [], askBeforeStart: true, askBeforeMerge: true, reason: 'Review the work before merging.',
    }) };
    if (req.mode === 'workspace_write') {
      const maintenance = req.prompt.includes('ROADMAP MAINTENANCE REQUIRED') ? fence('orqestria-roadmap-changes', {
        requestId: `notes-${req.phase}-${attempts}`, expectedVersion: Number(/Observed plan version: (\d+)/.exec(req.prompt)![1]), changes: [],
        reason: 'The implementation fulfills the approved Customer notes capability and saved-note acceptance; it adds no separate capability and changes none of the agreed behavior.',
      }) : '';
      if (req.phase === 'implementation') {
        attempts += 1;
        // The implementation loses the note; the real failing write check must stop for reconciliation.
        if (attempts === 1) {
          writeFileSync(join(req.cwd, 'server.mjs'), SERVER);
          writeFileSync(join(req.cwd, 'implementation.txt'), `Attempt ${attempts}\n`);
        }
        // A human source repair invalidates earlier review evidence. Reinspection must preserve
        // that repair instead of the synthetic backend restoring the deliberate first bug.
        return { answer: `Implemented.${fence('orqestria-screens', [{ path: '/', title: 'Customer notes' }])}${fence('orqestria-checks', [{
          criterionId, kind: 'api', requests: [
            { method: 'POST', path: '/api/notes', json: { text: 'Call back Tuesday' }, expectStatus: 201 },
            { method: 'GET', path: '/api/notes', expectStatus: 200, expectJson: { text: 'Call back Tuesday' } },
          ],
        }])}${maintenance}` };
      }
      // Neither an artifact-only publication nor a prose-only checkpoint changes the executable
      // source already checked by Preview. A real source change still requires fresh verification.
      if (req.phase === 'documentation' && documentation === 'docs_commit') {
        mkdirSync(join(req.cwd, 'docs'), { recursive: true });
        writeFileSync(join(req.cwd, 'docs/notes.md'), '# Customer notes\nCustomer notes are stored and can be read.\n');
      } else if (req.phase !== 'documentation') writeFileSync(join(req.cwd, `${req.phase}.md`), `# ${req.phase}\nCustomer notes are stored and can be read.\n`);
      return { answer: `Customer notes should be stored and readable through the API.${maintenance}` };
    }
    return { answer: 'Customer notes should be stored and readable through the API.' };
  } });
  rt = makeRuntime(dir, {}, { backend, previewCapture: capture });
  const models = rt.providers.models.bind(rt.providers);
  vi.spyOn(rt.providers, 'models').mockImplementation(async provider => {
    const catalog = await models(provider);
    return { ...catalog, source: 'live', options: catalog.options?.map(option => ({ ...option, inputModalities: ['text', 'image'] })) };
  });
  const repo = await makeRepo(dir);
  writeFileSync(join(repo, 'server.mjs'), SERVER);
  await git(repo, ['add', 'server.mjs']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'notes fixture']);
  const project = await rt.projects.register({ repoPath: repo, name: 'Customer notes', settings: {
    preview: { paths: ['/'] }, launch: { url: 'http://localhost:{port}', services: [{ id: 'web', run: [process.execPath, 'server.mjs'], kind: 'web', ready: { http: '/' } }] },
  } }, 'test');
  for (const [name, role, provider] of [['Leo', 'Lead developer', 'claude-code'], ['Maya', 'Code reviewer', 'codex'], ['Nova', 'QA reviewer', 'antigravity']] as const) {
    rt.agents.create({ name, role, provider }, 'test');
  }
  rt.chat.updateHubSettings(project.id, { onTask: 'go', mergeAtEnd: true }, 'test');
  const sent = await rt.chat.send(project.id, { message: 'Please plan customer notes that can be saved and read back.' }, 'person');
  await rt.chat.idle();
  conversationId = sent.conversation.id;
  messageId = rt.chat.messages(conversationId).find((message) => message.role === 'user')!.id;
  const proposal = rt.roadmapAi.compose(project.id, {}, 'person');
  await rt.roadmapAi.idle();
  expect(rt.roadmapAi.proposal(project.id, proposal.id).status).toBe('pending');
  expect(rt.roadmap.items(project.id)).toEqual([]);
  rt.roadmap.applyCompose(project.id, proposal.id, { selection: ['customers', 'notes'], edits: {}, keepPlanTexts: false }, 'person');
  const part = rt.roadmap.items(project.id).find((item) => item.title === 'Customer notes')!;
  partId = part.id;
  criterionId = rt.roadmap.criteria(project.id)[0]!.id;
  expect(part.sources).toContainEqual({ kind: 'conversation', conversationId, messageId });
  const started = rt.chat.startRoadmapTask(project.id, part.id, {}, 'person');
  if (!('started' in started)) throw new Error('The Roadmap task did not start');
  const taskId = started.started.taskId;
  await expect.poll(() => rt!.chat.tasks.get(taskId).status, { timeout: 30_000 }).toBe('awaiting_start');
  const task = rt.chat.tasks.get(taskId);
  expect(rt.roadmap.links(project.id).map((link) => link.workItemId)).toEqual(task.workItemIds);
  rt.chat.answer(taskId, 'yes', 'person');
  await expect.poll(() => ['awaiting_merge', 'awaiting_unblock', 'failed'].includes(rt!.chat.tasks.get(taskId).status), { timeout: 90_000 }).toBe(true);
  expect(rt.chat.tasks.get(taskId).status).toBe('awaiting_unblock');
  const workItemId = task.workItemIds[0]!;
  const blockedRun = rt.orchestrator.latestRun(workItemId)!;
  expect(blockedRun).toMatchObject({ state: 'blocked', blockedDetail: { code: 'recovery_required', phase: 'preview' } });
  const blockedPreview = rt.orchestrator.attempts(blockedRun.id).find((attempt) => attempt.phase === 'preview')!;
  expect(blockedPreview.selection.recoveryRequired).toBe(true);
  expect(blockedPreview.selection.roadmapChecksInFlight).toHaveLength(1);
  const failed = rt.roadmapEvidence.verifications(project.id);
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ stage: 'branch', result: 'failed', evidence: { failedStep: 1 } });
  expect(failed[0]!.evidence.log).toContain('1. POST /api/notes: 201');
  rt.orchestrator.reconcile(project.id);
  await rt.orchestrator.waitForIdle();
  expect(attempts).toBe(1);
  expect(rt.orchestrator.attempts(blockedRun.id).filter((attempt) => attempt.phase === 'preview')).toHaveLength(1);

  // A person reconciles the actual fixture: POST answered, GET found no saved value, and all state
  // was confined to the now-stopped in-memory app. Repair and commit before explicitly allowing retry.
  const worktree = rt.worktrees.forWorkItem(workItemId)!;
  expect(readFileSync(join(worktree.path, 'server.mjs'), 'utf8')).toContain('const saves = false;');
  writeFileSync(join(worktree.path, 'server.mjs'), SERVER.replace('const saves = false;', 'const saves = true;'));
  await git(worktree.path, ['add', 'server.mjs']);
  await git(worktree.path, ['-c', 'user.name=person', '-c', 'user.email=person@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Repair reconciled note persistence']);
  rt.chat.unblock(taskId, 'retry', 'person');
  await expect.poll(() => ['awaiting_merge', 'awaiting_unblock', 'failed'].includes(rt!.chat.tasks.get(taskId).status), { timeout: 90_000 }).toBe(true);
  expect(rt.chat.tasks.get(taskId).status, JSON.stringify({ task: rt.chat.tasks.get(taskId), work: task.workItemIds.map((id) => rt!.workItems.get(id)) })).toBe('awaiting_merge');
  // The source repair invalidates the earlier code review. This task explicitly requires a
  // criterion-specific code review as well as Preview; a documentation review cannot stand in.
  const reinspections = rt.orchestrator.attempts(blockedRun.id).filter(attempt => attempt.phase === 'implementation');
  expect(reinspections).toHaveLength(2);
  const reinspected = reinspections[1]!;
  expect(reinspected.selection).toMatchObject({ reopenedByEvidence: true });
  expect(reinspected.attempt).toBeLessThanOrEqual(task.settings.reviewRounds + 1);
  const artifact = rt.db.prepare('SELECT content,content_hash,commit_sha FROM artifacts WHERE id=? AND run_id=?')
    .get(reinspected.artifactId!, blockedRun.id) as { content: string; content_hash: string; commit_sha: string };
  expect(reinspected.state).toBe('complete');
  expect(artifact.commit_sha).toBe((await git(worktree.path, ['rev-parse', 'HEAD'])).stdout.trim());
  expect(artifact.content).toContain('-const saves = false;');
  expect(artifact.content).toContain('+const saves = true;');
  expect(rt.orchestrator.reviews(reinspected.id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ verdict: 'approved', artifactHash: artifact.content_hash, verified: [1] }),
  ]));
  expect(rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter(event => event.type === 'run.phase_reopened').map(event => event.payload.reason))
    .toEqual(['verification follows changed source', 'evidence missing']);
  expect(readFileSync(join(worktree.path, 'server.mjs'), 'utf8')).toContain('const saves = true;');
  // Reinspection keeps the reconciled preview's proof. It must not repeat the same POST solely
  // to produce a third receipt: every actual dispatch has exactly its own recorded check result.
  const previews = rt.orchestrator.attempts(blockedRun.id).filter(attempt => attempt.phase === 'preview');
  expect(previews).toHaveLength(2);
  const checkedRevision = previews[1]!.selection.checkedRevision as string;
  if (documentation === 'docs_commit') {
    expect(artifact.commit_sha).not.toBe(checkedRevision);
    expect((await git(worktree.path, ['diff', '--name-only', checkedRevision, artifact.commit_sha, '--'])).stdout.trim()).toBe('docs/notes.md');
  } else expect(artifact.commit_sha).toBe(checkedRevision);
  expect(rt.workItems.get(workItemId).evidence.filter(entry => entry.kind === 'preview' && !entry.invalidatedByAttempt))
    .toEqual([expect.objectContaining({ runId: blockedRun.id, ref: previews[1]!.artifactId })]);
  expect(rt.workItems.get(workItemId).acceptanceChecks).toEqual([[{ kind: 'preview' }, { kind: 'review' }]]);
  expect(rt.workItems.get(workItemId).evidence.filter(entry => entry.kind === 'review' && !entry.invalidatedByAttempt))
    .toEqual([expect.objectContaining({ runId: blockedRun.id, criterion: 0, ref: rt.orchestrator.reviews(reinspected.id)[0]!.id })]);
  const previewEvents = rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter(event => event.type === 'preview.finished');
  expect(previewEvents.map(event => event.payload.attemptId)).toEqual(previews.map(attempt => attempt.id));
  const [currentCheck] = rt.roadmapEvidence.checksOfWorkItem(project.id, workItemId);
  expect(rt.roadmapEvidence.checksOfWorkItem(project.id, workItemId)).toHaveLength(1);
  expect(previews[1]!.selection).toMatchObject({ roadmapChecksInFlight: [], roadmapCheckResults: [{ checkId: currentCheck!.id, result: 'passed', artifactId: previews[1]!.artifactId }] });
  const branchProof = rt.roadmapEvidence.verifications(project.id);
  expect(branchProof.map(v => [v.checkId, v.stage, v.result])).toEqual([
    [(blockedPreview.selection.roadmapChecksInFlight as string[])[0], 'branch', 'failed'],
    [currentCheck!.id, 'branch', 'passed'],
  ]);
  expect(branchProof[1]!.evidence.log).toEqual(['1. POST /api/notes: 201', '2. GET /api/notes: 200']);
  expect(roadmapSnapshot(rt, project.id).progress.total.percent).toBe(0);
  expect(roadmapSnapshot(rt, project.id).progress.criteria[criterionId]!.state).toBe('waiting_merge');
  expect(readFileSync(join(repo, 'server.mjs'), 'utf8')).toContain('const saves = false;');

  rt.chat.answer(taskId, 'merge_only', 'person');
  await expect.poll(() => rt!.chat.tasks.get(taskId).status, { timeout: 30_000 }).toBe('done');
  await rt.roadmapVerifier.idle();
  expect(readFileSync(join(repo, 'server.mjs'), 'utf8')).toContain('const saves = true;');
  expect(rt.roadmapEvidence.verifications(project.id).map((v) => [v.stage, v.result]), JSON.stringify({
    checks: rt.db.prepare('SELECT id,criterion_version,scope,source_run_id,source_commit,superseded_at FROM roadmap_checks').all(),
    runs: rt.db.prepare('SELECT id,state,work_item_id FROM runs').all(),
    integrations: rt.db.prepare('SELECT * FROM integrations').all(),
    status: rt.roadmapVerifier.status(project.id),
  })).toEqual([['branch', 'failed'], ['branch', 'passed'], ['default', 'passed']]);
  expect(rt.roadmapEvidence.verifications(project.id).at(-1)).toMatchObject({ checkId: currentCheck!.id, stage: 'default', result: 'passed', evidence: { commit: (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim() } });
  expect(roadmapSnapshot(rt, project.id).progress.total).toMatchObject({ percent: 100, verified: 1, count: 1, unassessed: [] });
  const handoff = rt.chat.messages(started.started.conversationId).map((m) => m.note).find((note) => note?.kind === 'handoff') as TaskHandoff;
  expect(handoff.roadmap).toEqual([{ path: 'Customers › Customer notes', criterion: 'A saved note can be read back', state: 'proven', reason: null }]);
}, 150_000);
