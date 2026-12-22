/** Recovery of retained legacy completion snapshots, using only fixture repositories and an in-memory database. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { Attempt, Run } from '../src/orchestrator.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import type { Runtime } from '../src/runtime.ts';
import type { Worktree } from '../src/worktrees.ts';
import { TryoutService } from '../src/tryout.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  vi.restoreAllMocks();
  // Keep fixture repositories for inspection; no database or task copy is deleted.
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'Fixture implementation checked.', findings: [], verified: [1] });
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const RECIPE = { url: 'http://localhost:{port}', services: [{ id: 'report', run: [process.execPath, 'report.mjs'], kind: 'web', ready: { http: '/report' } }] };

function passingPreview() {
  return vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async input => ({
    report: 'The report rendered the recorded totals.', url: 'http://localhost:43123', verdict: { kind: 'shown' }, checks: [],
    shots: input.screens.map(screen => ({ screen, viewport: 'desktop' as const,
      url: 'http://localhost:43123/report', png: PNG, status: 200, error: null, consoleErrors: [], pageErrors: [] })),
  }));
}

async function completedLegacyPreview() {
  const dir = scratchDir();
  let repairSetup = false;
  const backend = new ScriptedBackend({ script: async request => {
    if (request.role === 'reviewer') return { answer: APPROVE };
    if (request.mode === 'workspace_write') {
      writeFileSync(join(request.cwd, 'report.txt'), 'The report contains the recorded totals.\n');
      if (repairSetup) {
        mkdirSync(join(request.cwd, '.orqestria'), { recursive: true });
        writeFileSync(join(request.cwd, '.orqestria/launch.json'), JSON.stringify(RECIPE));
      }
      return { answer: 'The report is implemented.\n```orqestria-screens\n[{"path":"/report","title":"Recorded totals"}]\n```' };
    }
    return { answer: 'Fixture planning context.' };
  } });
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Reporting' }, 'test');
  for (const [name, provider] of [['Lead', 'claude-code'], ['Reviewer', 'codex'], ['Verifier', 'antigravity']] as const) {
    rt.agents.create({ name, provider, role: name === 'Lead' ? 'Implementation lead' : 'Independent reviewer' }, 'test');
  }
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Report', committed: true }, 'test');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'The report displays the recorded totals.', 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', template: 'small', title: 'Show recorded totals',
    description: 'Display the existing totals in the report.', acceptance: ['The report displays the recorded totals.'],
    acceptanceChecks: [[{ kind: 'preview' }]] }, 'test');
  rt.roadmap.link(project.id, part.id, item.id, 'test');
  // Model a persisted older completion, where the final acceptance gate admitted the
  // no-app/no-check preview. The phase runner itself still produces the original snapshot.
  const legacyGate = vi.spyOn(rt.orchestrator as unknown as { proveOrSendBack: () => boolean }, 'proveOrSendBack').mockReturnValue(true);
  await rt.orchestrator.start(item.id, 'test');
  await rt.orchestrator.waitForIdle();
  legacyGate.mockRestore();
  const run = rt.orchestrator.latestRun(item.id)!;
  expect(run.state, run.blockedReason ?? '').toBe('completed');
  const attempt = rt.orchestrator.attempts(run.id).findLast(value => value.phase === 'preview')!;
  expect(attempt).toMatchObject({ state: 'complete', artifactId: null, outcome: 'no Roadmap check that runs without the app' });
  const integration = await rt.integration.integrate(item.id, 'test');
  expect(integration.state).toBe('completed');

  const conversationId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations(id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(conversationId, project.id, item.title, 'test', stamp, stamp);
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: null, originMessageId: null,
    title: item.title, summary: '', consult: [], path: 'chat', autonomy: 'autonomous', status: 'awaiting_unblock', settings: { ...HUB_TASK_DEFAULTS } }, 'test');
  rt.chat.tasks.update(task.id, { workItemIds: [item.id], spec: { title: item.title, description: item.description, acceptance: item.acceptance,
    lead: { agent: 'Lead' }, reviewers: [{ agent: 'Reviewer' }], subtasks: [], dependsOn: [], askBeforeStart: false, askBeforeMerge: false, reason: '' },
    question: { kind: 'unblock', text: 'Missing completion proof', why: 'Missing completion proof', title: item.title, workItemId: item.id,
      speaker: 'Lead', choices: [], serious: true, machineReason: { kind: 'completion_evidence', title: item.title } } }, 'test');
  return { rt, backend, project, criterion, item: rt.workItems.get(item.id), run, attempt, integration, task: rt.chat.tasks.get(task.id), repairSetup: () => { repairSetup = true; } };
}

describe('completed verification repair', () => {
  it.each(['checked_revision', 'artifact_revision', 'model_budget_used'])('fills a never-dispatched preview on the same merged run without implementation, diagnosis or integration (%s)', async scenario => {
    const { rt, backend, project, item, run, attempt, task } = await completedLegacyPreview();
    if (scenario === 'artifact_revision') rt.db.prepare("UPDATE phase_attempts SET selection = json_remove(selection, '$.checkedRevision', '$.verificationRevision') WHERE run_id = ?").run(run.id);
    if (scenario === 'model_budget_used') rt.db.prepare("UPDATE runs SET budget = json_set(budget, '$.maxExecutions', execution_count) WHERE id = ?").run(run.id);
    const budget = rt.orchestrator.getRun(run.id).budget;
    rt.projects.update(project.id, { settings: { preview: { paths: ['/report'] }, launch: RECIPE } }, 'test');
    const preview = passingPreview();
    const calls = backend.calls.length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    await Promise.all([rt.chat.reconcileCompletion(task.id), rt.chat.reconcileCompletion(task.id)]);
    await rt.orchestrator.waitForIdle();
    await rt.chat.idle();
    await rt.chat.reconcileCompletion(task.id);
    await rt.chat.idle();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(backend.calls).toHaveLength(calls);
    expect(integrate).not.toHaveBeenCalled();
    expect(rt.orchestrator.latestRun(item.id)?.id).toBe(run.id);
    expect(rt.orchestrator.getRun(run.id).budget).toEqual(budget);
    expect(rt.orchestrator.getRun(run.id).executionCount).toBe(run.executionCount);
    expect(rt.orchestrator.attempts(run.id).find(value => value.id === attempt.id)).toMatchObject({ state: 'complete', artifactId: null });
    const repaired = rt.orchestrator.attempts(run.id).findLast(value => value.phase === 'preview')!;
    expect(repaired.id).not.toBe(attempt.id);
    expect(repaired, rt.orchestrator.getRun(run.id).blockedReason ?? repaired.outcome ?? '').toMatchObject({ state: 'complete', selection: { finalVerification: true } });
    expect(repaired.artifactId).toBeTruthy();
    expect(rt.attachments.forOwner('preview', repaired.artifactId!)).not.toHaveLength(0);
    expect(rt.workItems.get(item.id).evidence).toEqual(expect.arrayContaining(item.evidence));
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    // A later cleanup pass can retain another leaf; this removed leaf still has durable ownership proof.
    const integratedOn = (rt.chat as unknown as { integratedOn: (task: unknown, branch: string, leaves: string[]) => Promise<boolean> }).integratedOn.bind(rt.chat);
    expect(await integratedOn(rt.chat.tasks.get(task.id), 'main', [item.id])).toBe(true);
  });

  it('rejects an unrelated committed HEAD when a legacy attempt has no checkedRevision', async () => {
    const { rt, project, item, run, task } = await completedLegacyPreview();
    rt.db.prepare("UPDATE phase_attempts SET selection = json_remove(selection, '$.checkedRevision', '$.verificationRevision') WHERE run_id = ?").run(run.id);
    const worktree = rt.worktrees.forWorkItem(item.id)!;
    writeFileSync(join(worktree.path, 'unreviewed.txt'), 'not part of the accepted implementation');
    await git(worktree.path, ['add', 'unreviewed.txt']);
    await git(worktree.path, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'unreviewed change']);
    rt.projects.update(project.id, { settings: { preview: { paths: ['/report'] }, launch: RECIPE } }, 'test');
    const preview = passingPreview();
    const count = rt.orchestrator.attempts(run.id).length;
    await rt.chat.reconcileCompletion(task.id);
    await rt.orchestrator.waitForIdle();
    expect(preview).not.toHaveBeenCalled();
    expect(rt.orchestrator.attempts(run.id)).toHaveLength(count);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
  });

  it.each(['in_flight', 'unknown_outcome', 'prior_external_uncertainty'])('does not infer no-dispatch from a missing artifact with %s history', async history => {
    const { rt, project, item, run, attempt, task } = await completedLegacyPreview();
    rt.chat.tasks.update(task.id, { question: { ...task.question!, workItemId: 'wrong-legacy-leaf' } as typeof task.question }, 'test');
    if (history === 'in_flight') rt.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.roadmapChecksInFlight', json(?)) WHERE id = ?").run(JSON.stringify(['unsettled-write']), attempt.id);
    else if (history === 'unknown_outcome') rt.db.prepare("UPDATE phase_attempts SET outcome = 'legacy completion without a retained dispatch account' WHERE id = ?").run(attempt.id);
    else rt.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.recoveryRequired', json('true'), '$.interruptedExecutionIds', json(?)) WHERE run_id = ? AND phase = 'implementation'").run(JSON.stringify(['unsettled-external-execution']), run.id);
    rt.projects.update(project.id, { settings: { preview: { paths: ['/report'] }, launch: RECIPE } }, 'test');
    const preview = passingPreview();
    await rt.chat.reconcileCompletion(task.id);
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    expect(preview).not.toHaveBeenCalled();
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(rt.orchestrator.attempts(run.id).filter(value => value.phase === 'preview')).toHaveLength(1);
    const current = rt.chat.tasks.get(task.id);
    expect(current.question?.kind === 'unblock' ? current.question.workItemId : current.unblock.current?.workItemId).toBe(item.id);
  });

  it('turns a missing recipe into a real failure and bounded repair, never repeated artifactless completions', async () => {
    const { rt, run, task } = await completedLegacyPreview();
    await rt.chat.reconcileCompletion(task.id);
    await rt.orchestrator.waitForIdle();
    await rt.chat.idle();
    const attempts = rt.orchestrator.attempts(run.id).filter(value => value.phase === 'preview');
    expect(attempts.length).toBeGreaterThan(1);
    expect(attempts.slice(1).every(value => value.artifactId && value.state === 'failed')).toBe(true);
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    for (let index = 0; index < 3; index++) await rt.chat.reconcileCompletion(task.id);
    await rt.chat.idle();
    expect(rt.orchestrator.attempts(run.id).filter(value => value.phase === 'preview')).toHaveLength(attempts.length);
  });

  it('repairs the task-owned launch recipe and integrates the new accepted code before finishing', async () => {
    const { rt, backend, item, run, integration, task, repairSetup } = await completedLegacyPreview();
    repairSetup();
    const preview = passingPreview();
    const calls = backend.calls.length;
    const integrate = vi.spyOn(rt.integration, 'integrate');
    await rt.chat.reconcileCompletion(task.id);
    await rt.orchestrator.waitForIdle();
    await rt.chat.idle();
    await rt.chat.reconcileCompletion(task.id);
    await rt.chat.idle();
    expect(preview).toHaveBeenCalledTimes(1);
    const taskCopy = rt.worktrees.forWorkItem(item.id)!.path;
    const repairs = backend.calls.slice(calls).filter(call => call.phase === 'implementation' && call.role === 'lead' && call.cwd === taskCopy);
    expect(repairs).toHaveLength(1);
    expect(integrate).toHaveBeenCalledTimes(1);
    const latest = rt.db.prepare('SELECT branch_sha FROM integrations WHERE work_item_id = ? ORDER BY rowid DESC LIMIT 1').get(item.id) as { branch_sha: string };
    expect(latest.branch_sha).not.toBe(integration.branchSha);
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
  });

  it.each(['cancelled', 'changed_scope'])('rechecks commitment ownership after the asynchronous Git read (%s)', async changed => {
    const { rt, item, run, task } = await completedLegacyPreview();
    const read = rt.worktrees.status.bind(rt.worktrees);
    const status = vi.spyOn(rt.worktrees, 'status').mockImplementationOnce(async id => {
      const result = await read(id);
      if (changed === 'cancelled') rt.chat.tasks.update(task.id, { status: 'cancelled' }, 'person');
      else rt.workItems.update(item.id, { description: 'The owner changed the requested report.' }, 'person');
      return result;
    });
    const preview = passingPreview();
    await rt.chat.reconcileCompletion(task.id);
    status.mockRestore();
    await rt.orchestrator.waitForIdle();
    expect(preview).not.toHaveBeenCalled();
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(rt.orchestrator.attempts(run.id).filter(value => value.phase === 'preview')).toHaveLength(1);
    expect(rt.workItems.get(item.id).evidence).toEqual(item.evidence);
  });

  it('rejects source changed after admission, immediately before the host check dispatch', async () => {
    const { rt, project, item, run, task } = await completedLegacyPreview();
    rt.projects.update(project.id, { settings: { preview: { paths: ['/report'] }, launch: RECIPE } }, 'test');
    const preview = passingPreview();
    const host = rt.orchestrator as unknown as { prepareVerificationRevision: (run: Run, attempt: Attempt, worktree: Worktree) => Promise<{ revision: string | null; checkedCommit: string }> };
    const prepare = host.prepareVerificationRevision.bind(host);
    vi.spyOn(host, 'prepareVerificationRevision').mockImplementationOnce(async (currentRun, currentAttempt, worktree) => {
      writeFileSync(join(worktree.path, 'changed-after-admission.txt'), 'A concurrent committed source change.');
      await git(worktree.path, ['add', 'changed-after-admission.txt']);
      await git(worktree.path, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'concurrent source change']);
      return prepare(currentRun, currentAttempt, worktree);
    });
    await rt.chat.reconcileCompletion(task.id);
    await rt.orchestrator.waitForIdle();
    await rt.chat.idle();
    expect(preview).not.toHaveBeenCalled();
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(rt.workItems.get(item.id).evidence).toEqual(item.evidence);
  });

  it('keeps an explicit no-screen normal run complete when no preview evidence was required', async () => {
    const { rt, backend, project } = await completedLegacyPreview();
    rt.projects.update(project.id, { settings: { preview: { paths: ['/report'] }, launch: RECIPE } }, 'test');
    const answer = backend.run.bind(backend);
    vi.spyOn(backend, 'run').mockImplementation(async request => {
      const result = await answer(request);
      return { ...result, answer: result.answer?.replace('[{"path":"/report","title":"Recorded totals"}]', '[]') };
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', template: 'small', title: 'Keep report metadata', acceptance: ['Metadata is retained.'] }, 'test');
    const preview = passingPreview();
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state, run.blockedReason ?? '').toBe('completed');
    expect(preview).not.toHaveBeenCalled();
    expect(rt.orchestrator.attempts(run.id).filter(value => value.phase === 'implementation')).toHaveLength(1);
  });

  it('lets a normal host-check resume use its existing model budget while a later model repair remains blocked', async () => {
    const { rt, backend, item, run, task } = await completedLegacyPreview();
    rt.workItems.blockCompleted(item.id, { actor: 'test', reason: 'The host check was unavailable.' });
    rt.db.prepare("UPDATE runs SET state = 'blocked', current_phase_index = ?, budget = json_set(budget, '$.maxExecutions', execution_count), blocked_detail = ? WHERE id = ?")
      .run(run.phases.indexOf('testing'), JSON.stringify({ code: 'check_unavailable', check: 'tests', reason: 'not_started', command: 'fixture check' }), run.id);
    rt.chat.tasks.update(task.id, { status: 'running', question: null }, 'test');
    const count = rt.orchestrator.attempts(run.id).filter(value => value.phase === 'testing').length;
    const calls = backend.calls.length;
    expect(() => rt.orchestrator.resume(item.id, 'orqestria:runtime')).not.toThrow();
    await rt.orchestrator.waitForIdle();
    await rt.chat.idle();
    expect(rt.orchestrator.attempts(run.id).filter(value => value.phase === 'testing')).toHaveLength(count + 1);
    expect(backend.calls).toHaveLength(calls);
    expect(rt.orchestrator.getRun(run.id).executionCount).toBe(run.executionCount);
    expect(rt.orchestrator.getRun(run.id).budget.maxExecutions).toBe(run.executionCount);
  });

  it.each(['passed', 'not_run'] as const)('uses the retained dispatch outcome when a POST assertion changes (%s)', async outcome => {
    const { rt, project, criterion, item, run, attempt } = await completedLegacyPreview();
    const before: CheckDef = { criterionId: criterion.id, kind: 'api', requests: [{ method: 'POST', path: '/records', json: { total: 4 }, expectStatus: 201 }] };
    const after: CheckDef = { ...before, requests: [{ ...before.requests[0]!, expectStatus: 200, expectJson: { total: 4 } }] };
    const [saved] = rt.roadmapEvidence.saveChecks(project.id, [before], 'test', item.id, { runId: run.id, criterionVersions: { [criterion.id]: criterion.version } });
    const prior: Attempt = { ...attempt, artifactId: 'retained-host-report', selection: { roadmapCheckResults: [{ checkId: saved!.id, artifactId: 'retained-host-report', result: outcome }] } };
    const next: Attempt = { ...attempt, id: randomUUID(), attempt: attempt.attempt + 1, selection: { finalVerification: true } };
    // This is a focused replay-policy check, not an end-to-end dispatch test. Its check
    // definition is persisted; only the earlier host receipt/attempt list is synthesized.
    vi.spyOn(rt.orchestrator, 'attempts').mockReturnValue([prior, next]);
    const guard = rt.orchestrator as unknown as { wouldRepeatPreviewEffect: (run: Run, attempt: Attempt, definitions: CheckDef[]) => boolean };
    expect(guard.wouldRepeatPreviewEffect(run, next, [after])).toBe(outcome === 'passed');
    expect(guard.wouldRepeatPreviewEffect(run, { ...next, selection: {} }, [after])).toBe(outcome === 'passed');
  });

  it.each([
    { by: 'person', reason: undefined, binding: 'successor', reconciled: true, permitsRetry: true },
    { by: 'person', reason: undefined, binding: 'other', reconciled: true, permitsRetry: false },
    { by: 'person', reason: undefined, binding: 'missing', reconciled: true, permitsRetry: false },
    { by: 'orqestria:runtime', reason: undefined, binding: 'successor', reconciled: false, permitsRetry: false },
    { by: 'person', reason: 'local_only', binding: 'successor', reconciled: false, permitsRetry: false },
    { by: 'person', reason: 'log_reconciled', binding: 'successor', reconciled: false, permitsRetry: false },
  ])('honours only explicit human reconciliation of a preview effect ($by / $reason / $binding)', async ({ by, reason, binding, reconciled, permitsRetry }) => {
    const { rt, project, criterion, item, run, attempt } = await completedLegacyPreview();
    const definition: CheckDef = { criterionId: criterion.id, kind: 'api', requests: [{ method: 'POST', path: '/records', json: { total: 4 }, expectStatus: 201 }] };
    const [saved] = rt.roadmapEvidence.saveChecks(project.id, [definition], 'test', item.id, { runId: run.id, criterionVersions: { [criterion.id]: criterion.version } });
    const retryId = randomUUID();
    const prior: Attempt = { ...attempt, artifactId: 'retained-host-report', selection: {
      recoveryRequired: true, recoveryAccepted: { by, at: new Date().toISOString(), ...(reason ? { reason } : {}),
        ...(binding === 'missing' ? {} : { previewRetryAttemptId: binding === 'successor' ? retryId : randomUUID() }) },
      roadmapChecksInFlight: [saved!.id], roadmapCheckResults: [{ checkId: saved!.id, artifactId: 'retained-host-report', result: 'failed' }],
    } };
    const next: Attempt = { ...attempt, id: retryId, attempt: attempt.attempt + 1, selection: { retryAfterBlock: true } };
    // This policy boundary uses a real persisted check definition and retained host history.
    // roadmapJourney exercises the real human resume, dispatch, review and merge path.
    vi.spyOn(rt.orchestrator, 'attempts').mockReturnValue([prior, next]);
    const guard = rt.orchestrator as unknown as {
      getAttempt: (id: string) => Attempt;
      unresolvedPreviewChecks: (id: string) => boolean;
      wouldRepeatPreviewEffect: (run: Run, attempt: Attempt, definitions: CheckDef[]) => boolean;
    };
    vi.spyOn(guard, 'getAttempt').mockImplementation(id => [prior, next].find(value => value.id === id)!);
    expect(guard.unresolvedPreviewChecks(prior.id)).toBe(!reconciled);
    expect(guard.wouldRepeatPreviewEffect(run, next, [definition])).toBe(!permitsRetry);
  });

  it.each(['pending', 'settled', 'uncertain', 'not_sent'] as const)('keeps actual %s effects authoritative over a pre-dispatch marker', async outcome => {
    const { rt, project, criterion, item, run, attempt } = await completedLegacyPreview();
    const definition: CheckDef = { criterionId: criterion.id, kind: 'api', requests: [{ method: 'POST', path: '/records', expectStatus: 201 }] };
    const [saved] = rt.roadmapEvidence.saveChecks(project.id, [definition], 'test', item.id, { runId: run.id, criterionVersions: { [criterion.id]: criterion.version } });
    const prior: Attempt = { ...attempt, artifactId: outcome === 'settled' ? 'retained-host-report' : null, selection: {
      roadmapChecksNotDispatched: true,
      ...(outcome === 'pending' ? { roadmapChecksInFlight: [saved!.id] } : {}),
      ...(outcome === 'uncertain' ? { recoveryRequired: true } : {}),
      ...(outcome === 'settled' ? { roadmapCheckResults: [{ checkId: saved!.id, artifactId: 'retained-host-report', result: 'passed' }] } : {}),
    } };
    const next: Attempt = { ...attempt, id: randomUUID(), attempt: attempt.attempt + 1, selection: {} };
    vi.spyOn(rt.orchestrator, 'attempts').mockReturnValue([prior, next]);
    const guard = rt.orchestrator as unknown as { wouldRepeatPreviewEffect: (run: Run, attempt: Attempt, definitions: CheckDef[]) => boolean };
    expect(guard.wouldRepeatPreviewEffect(run, next, [definition])).toBe(outcome !== 'not_sent');
  });

  it.each(['pending', 'settled'] as const)('does not let an earlier human reconciliation authorize a later %s preview effect', async outcome => {
    const { rt, project, criterion, item, run, attempt } = await completedLegacyPreview();
    const definition: CheckDef = { criterionId: criterion.id, kind: 'api', requests: [{ method: 'POST', path: '/records', json: { total: 4 }, expectStatus: 201 }] };
    const [saved] = rt.roadmapEvidence.saveChecks(project.id, [definition], 'test', item.id, { runId: run.id, criterionVersions: { [criterion.id]: criterion.version } });
    const retryId = randomUUID();
    const prior: Attempt = { ...attempt, artifactId: 'reconciled-host-report', selection: {
      recoveryRequired: true, recoveryAccepted: { by: 'person', at: new Date().toISOString(), previewRetryAttemptId: retryId }, roadmapChecksInFlight: [saved!.id],
      roadmapCheckResults: [{ checkId: saved!.id, artifactId: 'reconciled-host-report', result: 'failed' }],
    } };
    const retry: Attempt = { ...attempt, id: retryId, attempt: attempt.attempt + 1, artifactId: 'new-host-report', selection: {
      retryAfterBlock: true, ...(outcome === 'pending' ? { recoveryRequired: true, roadmapChecksInFlight: [saved!.id] }
        : { roadmapChecksInFlight: [], roadmapCheckResults: [{ checkId: saved!.id, artifactId: 'new-host-report', result: 'passed' }] }),
    } };
    const third: Attempt = { ...attempt, id: randomUUID(), attempt: attempt.attempt + 2, selection: { finalVerification: true } };
    const history = [prior, retry, third];
    vi.spyOn(rt.orchestrator, 'attempts').mockReturnValue(history);
    const guard = rt.orchestrator as unknown as {
      getAttempt: (id: string) => Attempt;
      unresolvedPreviewChecks: (id: string) => boolean;
      wouldRepeatPreviewEffect: (run: Run, attempt: Attempt, definitions: CheckDef[]) => boolean;
    };
    vi.spyOn(guard, 'getAttempt').mockImplementation(id => history.find(value => value.id === id)!);
    expect(guard.unresolvedPreviewChecks(retry.id)).toBe(outcome === 'pending');
    expect(guard.wouldRepeatPreviewEffect(run, third, [definition])).toBe(true);
  });

  it.each(['missing', 'other'] as const)('keeps a reconciled pending POST without a settled receipt fenced when its successor binding is %s', async binding => {
    const { rt, project, criterion, item, run, attempt } = await completedLegacyPreview();
    const definition: CheckDef = { criterionId: criterion.id, kind: 'api', requests: [{ method: 'POST', path: '/records', expectStatus: 201 }] };
    const [saved] = rt.roadmapEvidence.saveChecks(project.id, [definition], 'test', item.id, { runId: run.id, criterionVersions: { [criterion.id]: criterion.version } });
    const prior: Attempt = { ...attempt, artifactId: 'partial-host-report', selection: {
      recoveryRequired: true, recoveryAccepted: { by: 'person', at: new Date().toISOString(), ...(binding === 'other' ? { previewRetryAttemptId: randomUUID() } : {}) },
      roadmapChecksInFlight: [saved!.id], roadmapCheckResults: [],
    } };
    const next: Attempt = { ...attempt, id: randomUUID(), attempt: attempt.attempt + 1, selection: { retryAfterBlock: true } };
    const history = [prior, next];
    vi.spyOn(rt.orchestrator, 'attempts').mockReturnValue(history);
    const guard = rt.orchestrator as unknown as {
      getAttempt: (id: string) => Attempt;
      wouldRepeatPreviewEffect: (run: Run, attempt: Attempt, definitions: CheckDef[]) => boolean;
    };
    vi.spyOn(guard, 'getAttempt').mockImplementation(id => history.find(value => value.id === id)!);
    // The real host can retain a report and an empty settled-result list after a failed POST.
    // Accepting uncertainty alone never grants an unrelated successor permission to dispatch.
    expect(guard.wouldRepeatPreviewEffect(run, next, [definition])).toBe(true);
  });

  it('follows two explicit human retry bindings across mixed settled and pending POST history without authorizing a fourth dispatch', async () => {
    const { rt, project, criterion, item, run, attempt } = await completedLegacyPreview();
    const definitions: CheckDef[] = ['/records', '/notifications'].map(path => ({
      criterionId: criterion.id, kind: 'api', requests: [{ method: 'POST', path, expectStatus: 201 }],
    }));
    const saved = rt.roadmapEvidence.saveChecks(project.id, definitions, 'test', item.id, { runId: run.id, criterionVersions: { [criterion.id]: criterion.version } });
    const retryId = randomUUID(), thirdId = randomUUID();
    const partial = (artifactId: string, previewRetryAttemptId: string) => ({
      recoveryRequired: true, recoveryAccepted: { by: 'person', at: new Date().toISOString(), previewRetryAttemptId },
      roadmapChecksInFlight: [saved[1]!.id],
      roadmapCheckResults: [{ checkId: saved[0]!.id, artifactId, result: 'passed' }],
    });
    const first: Attempt = { ...attempt, artifactId: 'first-partial-report', selection: partial('first-partial-report', retryId) };
    const second: Attempt = { ...attempt, id: retryId, attempt: attempt.attempt + 1, artifactId: 'second-partial-report', selection: {
      retryAfterBlock: true, ...partial('second-partial-report', thirdId),
    } };
    const third: Attempt = { ...attempt, id: thirdId, attempt: attempt.attempt + 2, artifactId: 'third-settled-report', selection: {
      retryAfterBlock: true, roadmapChecksInFlight: [],
      roadmapCheckResults: saved.map(check => ({ checkId: check.id, artifactId: 'third-settled-report', result: 'passed' })),
    } };
    const fourth: Attempt = { ...attempt, id: randomUUID(), attempt: attempt.attempt + 3, selection: { retryAfterBlock: true } };
    const history = [first, second, third, fourth];
    vi.spyOn(rt.orchestrator, 'attempts').mockReturnValue(history);
    const guard = rt.orchestrator as unknown as {
      getAttempt: (id: string) => Attempt;
      wouldRepeatPreviewEffect: (run: Run, attempt: Attempt, definitions: CheckDef[]) => boolean;
    };
    vi.spyOn(guard, 'getAttempt').mockImplementation(id => history.find(value => value.id === id)!);
    expect(guard.wouldRepeatPreviewEffect(run, second, definitions)).toBe(false);
    expect(guard.wouldRepeatPreviewEffect(run, third, definitions)).toBe(false);
    expect(guard.wouldRepeatPreviewEffect(run, fourth, definitions)).toBe(true);
  });
});
