/** Real Git completion recovery. All work and preserved data belong to retained test fixtures. */
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { DomainError } from '../src/errors.ts';
import { verbatim } from '@orqestria/i18n';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Runtime[] = [];
afterEach(async () => {
  for (const rt of fixtures.splice(0)) { await rt.chat.idle(); rt.close(); }
  vi.restoreAllMocks();
  // No fixture/database cleanup: preserve the data and Git state for inspection.
});

const COMMIT = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm'];
const DATA = 'SQLite format 3\0preserved document index';

async function completedWork() {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: request => {
    if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Verified the document export.', findings: [], verified: [1] }) };
    if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, 'export.txt'), 'The document export includes audit totals.\n');
    return { answer: 'LEAD-SELF-SUMMARY: The document export includes audit totals.' };
  } });
  const rt = makeRuntime(dir, { dbPath: ':memory:', supervisionIntervalMs: 25 }, { backend });
  fixtures.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'Document archive' }, 'test');
  for (const [name, provider] of [['Lead', 'claude-code'], ['Reviewer', 'codex'], ['Verifier', 'antigravity']] as const) {
    rt.agents.create({ name, provider, role: name === 'Lead' ? 'Implementation lead' : 'Independent reviewer' }, 'test');
  }
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Document export',
    description: 'Export the existing audit totals.', acceptance: ['The export includes audit totals.'] }, 'test');
  await rt.orchestrator.start(item.id, 'test');
  await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.latestRun(item.id)?.state, rt.orchestrator.latestRun(item.id)?.blockedReason ?? '').toBe('completed');
  return { rt, backend, project, repo, item };
}

async function failedCompletion(kind: 'retained' | 'checkout' = 'retained') {
  const { rt, backend, project, repo, item } = await completedWork();
  const command = [process.execPath, '-e', kind === 'retained'
    ? 'require("node:fs").writeFileSync("index.sqlite", Buffer.from("SQLite format 3\\0preserved document index"))'
    : 'require("node:assert/strict").ok(true)'];
  rt.projects.update(project.id, { settings: { testCommand: command } }, 'test');
  // A real passing host check, followed by a local promotion failure. No project
  // program may run again when the supervisor finishes this verified outcome.
  const promotion = vi.spyOn(rt.integration as unknown as { advanceTarget: () => Promise<{ ok: false; reason: string }> }, 'advanceTarget')
    .mockResolvedValueOnce({ ok: false, reason: 'fixture checkout was temporarily unavailable' });
  // A legacy producer had terminal receipts but no attempt/dispatch journal.
  const append = rt.events.append.bind(rt.events);
  const legacyEvents = kind === 'retained' ? vi.spyOn(rt.events, 'append').mockImplementation(input =>
    ['integration.started', 'integration.check_requested', 'integration.check_finished'].includes(input.type)
      ? { ...input, id: -1, createdAt: new Date().toISOString() } as ReturnType<typeof append> : append(input)) : null;
  const receipt = await rt.integration.integrate(item.id, 'test', { automatic: true });
  legacyEvents?.mockRestore();
  promotion.mockRestore();
  expect(receipt).toMatchObject({ state: 'checkout_dirty', details: { tests: { result: 'passed', command } } });
  if (kind !== 'retained') {
    expect(rt.events.matching(project.id, 'integration.check_finished', 'workItemId', item.id).at(-1)?.payload)
      .toMatchObject({ result: 'passed', exitCode: 0, timedOut: false, cancelled: false,
        browserTestRoute: { kind: 'browser_test_route', projectDesktopAppsAllowed: false, requiredSuiteSubstituted: false } });
  }

  let retained: string | null = null;
  if (kind === 'retained') {
    // The old host recorded a settled passing check before retaining its workspace
    // and throwing. Preserve that exact old terminal shape, with real Git objects.
    retained = join(rt.config.worktreeRoot, project.id, `_integration-${item.id}`);
    await git(repo, ['worktree', 'move', receipt.details.preservedWorkspace as string, retained]);
    rt.db.prepare('UPDATE integrations SET state = ?, details = ? WHERE id = ?').run('tests_failed',
      JSON.stringify({ tests: receipt.details.tests, command, reason: 'integration_database_retained', path: retained }), receipt.id);
  }
  const task = failedTask(rt, project.id, item);
  const programs = vi.spyOn(rt.integration as unknown as { runProgram: (...args: unknown[]) => Promise<unknown> }, 'runProgram')
    .mockRejectedValue(new Error('A verified completion must not replay a project program'));
  return { rt, backend, project, repo, item, receipt, retained, task, programs, command };
}

function failedTask(rt: Runtime, projectId: string, item: { id: string; title: string; description: string; acceptance: string[] }) {
  const conversationId = randomUUID(), at = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations(id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(conversationId, projectId, item.title, 'test', at, at);
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId, speakerAgentId: null, originMessageId: null,
    title: item.title, summary: '', consult: [], path: 'chat', autonomy: 'autonomous', status: 'failed', settings: { ...HUB_TASK_DEFAULTS } }, 'test');
  rt.chat.tasks.update(task.id, { workItemIds: [item.id], spec: { title: item.title, description: item.description, acceptance: item.acceptance,
    lead: { agent: 'Lead' }, reviewers: [{ agent: 'Reviewer' }], subtasks: [], dependsOn: [], askBeforeStart: false, askBeforeMerge: false, reason: '' },
    failure: { kind: 'merge_failed', branch: 'main', problems: [{ title: item.title, error: 'The host could not finish promotion.' }] } }, 'test');
  return task;
}

async function heartbeat(rt: Runtime) {
  rt.chat.recover();
  await rt.chat.supervise();
  await new Promise(resolve => setTimeout(resolve, 180));
  await rt.chat.idle();
}

describe('verified integration continuation', () => {
  it.each(['retained', 'checkout'] as const)('finishes a persisted %s failure through startup and real heartbeat without replaying its check', async kind => {
    const { rt, backend, project, repo, item, receipt, retained, task, programs } = await failedCompletion(kind);
    const calls = backend.calls.length;
    const projects = (rt.chat as unknown as { projectsNeedingSupervision: () => Set<string> }).projectsNeedingSupervision();
    expect.soft(projects.has(project.id)).toBe(true);
    await heartbeat(rt);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(receipt.mergeSha);
    expect(programs).not.toHaveBeenCalled();
    expect(backend.calls).toHaveLength(calls);
    if (retained) expect(readFileSync(join(retained, 'index.sqlite'), 'utf8')).toBe(DATA);
    const count = rt.integration.list(item.id).length;
    await heartbeat(rt);
    expect(rt.integration.list(item.id)).toHaveLength(count);
    expect(programs).not.toHaveBeenCalled();
  });

  it.each(['missing', 'unrelated', 'timed_out', 'cancelled', 'failed_check', 'missing_command', 'branch_changed', 'check_changed', 'paused', 'manual', 'acceptance_changed'] as const)
    ('does not promote or dispatch through a %s boundary', async boundary => {
      const { rt, project, repo, item, receipt, task, programs, command } = await failedCompletion();
      const base = await gitText(repo, ['rev-parse', 'main']);
      if (boundary === 'missing') {
        const unrelated = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Unrelated work' }, 'test');
        rt.db.prepare('UPDATE integrations SET work_item_id = ? WHERE id = ?').run(unrelated.id, receipt.id);
      } else if (boundary === 'unrelated') rt.db.prepare('UPDATE integrations SET branch_sha = ? WHERE id = ?').run(base, receipt.id);
      else if (boundary === 'timed_out' || boundary === 'cancelled') rt.db.prepare('UPDATE integrations SET details = json_set(details, ?, json(?)) WHERE id = ?')
        .run(boundary === 'timed_out' ? '$.timedOut' : '$.cancelled', 'true', receipt.id);
      else if (boundary === 'failed_check') rt.db.prepare("UPDATE integrations SET details = json_set(details, '$.tests.result', 'failed') WHERE id = ?").run(receipt.id);
      else if (boundary === 'missing_command') rt.db.prepare("UPDATE integrations SET details = json_remove(details, '$.tests.command') WHERE id = ?").run(receipt.id);
      else if (boundary === 'branch_changed') {
        const path = rt.worktrees.forWorkItem(item.id)!.path;
        writeFileSync(join(path, 'unreviewed.txt'), 'Unreviewed source');
        await git(path, ['add', 'unreviewed.txt']); await git(path, [...COMMIT, 'Unreviewed source']);
      } else if (boundary === 'check_changed') rt.projects.update(project.id, { settings: { testCommand: [...command.slice(0, 2), 'process.exit(0)'] } }, 'test');
      else if (boundary === 'paused') rt.projects.setPause(project.id, { workItemIds: [], at: new Date().toISOString() }, 'person');
      else if (boundary === 'manual') rt.chat.tasks.update(task.id, { autonomy: 'approval' }, 'person');
      else rt.db.prepare("UPDATE work_items SET acceptance = ? WHERE id = ?").run(JSON.stringify(['A different requirement.']), item.id);
      await heartbeat(rt);
      expect(rt.chat.tasks.get(task.id).status).toBe('failed');
      expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
      expect(programs).not.toHaveBeenCalled();
      expect(rt.events.matching(project.id, 'integration.promotion_requested', 'workItemId', item.id)).toHaveLength(0);
    });

  // Orqestria Finance 2026-12-16: a gate refused the merge before anything ran, then let the work through after a
  // fix; the autonomous task stayed failed because it had no receipt to continue from.
  it('merges work whose last merge a gate refused before anything ran, once the gate lets it through', async () => {
    const { rt, project, repo, item } = await completedWork();
    const task = failedTask(rt, project.id, item);
    rt.chat.tasks.update(task.id, { failure: { kind: 'merge_failed', branch: 'main',
      problems: [{ title: item.title, error: 'Required final verification is missing from: Maya.', workItemId: item.id, refused: true }] } }, 'test');
    const base = await gitText(repo, ['rev-parse', 'main']);
    await heartbeat(rt);
    await heartbeat(rt);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(await gitText(repo, ['rev-parse', 'main'])).not.toBe(base);
  });

  it('marks a merge a gate refused before any receipt, and only that one, as refused', async () => {
    const { rt, project, item } = await completedWork();
    const task = failedTask(rt, project.id, item);
    rt.chat.tasks.update(task.id, { status: 'running', failure: null }, 'test');
    vi.spyOn(rt.workItems, 'requireNamedReviews').mockImplementationOnce(() => { throw new DomainError('conflict', verbatim('Required final verification is missing from: Maya.')); });
    await (rt.chat as unknown as { merge: (id: string, actor: string, automatic: boolean) => Promise<void> }).merge(task.id, 'test', true);
    const failure = rt.chat.tasks.get(task.id).failure;
    expect(failure).toMatchObject({ kind: 'merge_failed', problems: [{ workItemId: item.id, refused: true }] });
  });

  it('leaves a failed merge alone when it is not known that nothing ran', async () => {
    const { rt, project, repo, item } = await completedWork();
    const task = failedTask(rt, project.id, item);
    const base = await gitText(repo, ['rev-parse', 'main']);
    await heartbeat(rt);
    expect(rt.chat.tasks.get(task.id).status).toBe('failed');
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
  });

  it.each(['retained', 'checkout'] as const)('checks the new composition once when the target changed after a settled %s result', async kind => {
    const { rt, project, repo, item, receipt, task, programs } = await failedCompletion(kind);
    writeFileSync(join(repo, 'other.txt'), 'An independently integrated feature.\n');
    await git(repo, ['add', 'other.txt']); await git(repo, [...COMMIT, 'Other accepted feature']);
    const newBase = await gitText(repo, ['rev-parse', 'main']);
    programs.mockRestore();
    const checks = vi.spyOn(rt.integration as unknown as { runProgram: (...args: unknown[]) => Promise<unknown> }, 'runProgram');
    await heartbeat(rt);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(checks).toHaveBeenCalledTimes(1);
    const last = rt.integration.list(item.id).at(-1)!;
    expect(last).toMatchObject({ state: 'completed', baseSha: newBase, branchSha: receipt.branchSha, details: { tests: { result: 'passed' } } });
    expect(last.mergeSha).not.toBe(receipt.mergeSha);
    expect(await gitText(repo, ['show', 'main:other.txt'])).toContain('independently integrated');
    await heartbeat(rt);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(rt.events.matching(project.id, 'integration.continuation_requested', 'integrationId', receipt.id)).toHaveLength(1);
  });

  it('reconciles a claimed promotion whose Git mutation succeeded before its result was stored', async () => {
    const { rt, repo, item, receipt, task, programs } = await failedCompletion();
    const service = rt.integration as unknown as { record: (...args: unknown[]) => unknown };
    const record = service.record.bind(service);
    let interrupted = false;
    const storage = vi.spyOn(service, 'record').mockImplementation((...args) => {
      if (args[2] === 'completed' && !interrupted) { interrupted = true; throw new Error('Fixture result-store interruption after Git promotion'); }
      return record(...args);
    });
    await heartbeat(rt);
    storage.mockRestore();
    await heartbeat(rt);
    expect(interrupted).toBe(true);
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(receipt.mergeSha);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(rt.integration.list(item.id).at(-1)).toMatchObject({ state: 'completed', mergeSha: receipt.mergeSha,
      details: { resumesIntegrationId: receipt.id, tests: { result: 'passed' } } });
    expect(programs).not.toHaveBeenCalled();
  });

  it('fences the same automatic check from the ordinary merge path too', async () => {
    const { rt, repo, item, task, programs } = await failedCompletion('checkout');
    await expect(rt.integration.integrate(item.id, 'orchestrator', { automatic: true })).rejects.toMatchObject({
      code: 'conflict', details: { reason: 'integration_check_already_requested' },
    });
    expect(programs).not.toHaveBeenCalled();
    // A refused duplicate is not an unknown dispatch. A genuinely changed target
    // still gets its own checked composition, under the original settled receipt.
    writeFileSync(join(repo, 'new-target.txt'), 'A later accepted change.');
    await git(repo, ['add', 'new-target.txt']); await git(repo, [...COMMIT, 'Later target']);
    programs.mockRestore();
    const checks = vi.spyOn(rt.integration as unknown as { runProgram: (...args: unknown[]) => Promise<unknown> }, 'runProgram');
    await heartbeat(rt);
    expect(rt.chat.tasks.get(task.id).status).toBe('done');
    expect(checks).toHaveBeenCalledTimes(1);
  });

  it('does not replay an uncertain new-composition check when another leaf later advances the target', async () => {
    const { rt, repo, item, task, programs } = await failedCompletion('checkout');
    writeFileSync(join(repo, 'other.txt'), 'First accepted target change.');
    await git(repo, ['add', 'other.txt']); await git(repo, [...COMMIT, 'New combination']);
    programs.mockResolvedValueOnce({ exitCode: null, timedOut: true, cancelled: false, stdout: '', stderr: 'Fixture timeout', durationMs: 1 });
    await heartbeat(rt);
    expect(rt.chat.tasks.get(task.id).status).toBe('failed');
    expect(programs).toHaveBeenCalledTimes(1);
    writeFileSync(join(repo, 'other.txt'), 'A sibling advanced the target again.');
    await git(repo, ['add', 'other.txt']); await git(repo, [...COMMIT, 'Sibling completion']);
    await expect(rt.integration.integrate(item.id, 'orchestrator', { automatic: true })).rejects.toMatchObject({
      code: 'conflict', details: { reason: 'integration_check_already_requested' },
    });
    expect(programs).toHaveBeenCalledTimes(1);
  });

  it('honors a pause arriving after the promotion was claimed but before the final Git mutation', async () => {
    const { rt, project, repo, item, receipt, task, programs } = await failedCompletion();
    const service = rt.integration as unknown as { advanceTarget: (...args: unknown[]) => Promise<unknown> };
    const advance = service.advanceTarget.bind(service);
    vi.spyOn(service, 'advanceTarget').mockImplementation(async (...args) => {
      rt.projects.setPause(project.id, { workItemIds: [], at: new Date().toISOString() }, 'person');
      return advance(...args);
    });
    await heartbeat(rt);
    expect(rt.chat.tasks.get(task.id).status).toBe('failed');
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(receipt.baseSha);
    expect(programs).not.toHaveBeenCalled();
    expect(rt.events.matching(project.id, 'integration.promotion_requested', 'workItemId', item.id)).toHaveLength(1);
  });

  it('honors a late pause on the ordinary automatic merge after a sibling repair', async () => {
    const { rt, project, repo, task, programs } = await failedCompletion('checkout');
    writeFileSync(join(repo, 'sibling.txt'), 'An accepted sibling repair.');
    await git(repo, ['add', 'sibling.txt']); await git(repo, [...COMMIT, 'Sibling repair']);
    const base = await gitText(repo, ['rev-parse', 'main']);
    programs.mockRestore();
    const service = rt.integration as unknown as { advanceTarget: (...args: unknown[]) => Promise<unknown> };
    const advance = service.advanceTarget.bind(service);
    vi.spyOn(service, 'advanceTarget').mockImplementation(async (...args) => {
      rt.projects.setPause(project.id, { workItemIds: [], at: new Date().toISOString() }, 'person');
      return advance(...args);
    });
    rt.chat.tasks.update(task.id, { status: 'running' }, 'test');
    await (rt.chat as unknown as { merge: (id: string, actor: string, automatic: boolean) => Promise<void> }).merge(task.id, 'orchestrator', true);
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
    expect(rt.chat.tasks.get(task.id).status).not.toBe('done');
  });

  it('does not turn uncertain package preparation into a settled passing integration check', async () => {
    const { rt, repo, item, programs } = await failedCompletion('checkout');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\nindex.sqlite\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'isolated-archive-fixture', private: true }));
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: 'isolated-archive-fixture', lockfileVersion: 3, packages: {} }));
    await git(repo, ['add', '.gitignore', 'package.json', 'package-lock.json']); await git(repo, [...COMMIT, 'Add package contract']);
    programs.mockImplementation(async binary => binary === 'npm'
      ? { exitCode: null, timedOut: true, cancelled: false, stdout: '', stderr: 'Fixture install timeout', durationMs: 1 }
      : { exitCode: 0, timedOut: false, cancelled: false, stdout: '', stderr: '', durationMs: 1 });
    await expect(rt.integration.integrate(item.id, 'orchestrator', { automatic: true })).rejects.toMatchObject({
      code: 'conflict', details: { reason: 'integration_preparation_uncertain' },
    });
    expect(programs).toHaveBeenCalledTimes(1);
    expect(programs.mock.calls[0]?.[0]).toBe('npm');
    expect(rt.events.matching(rt.workItems.get(item.id).projectId, 'integration.check_finished', 'workItemId', item.id)).toHaveLength(1);
  });
});
