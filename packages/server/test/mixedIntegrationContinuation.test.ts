/** Real Git recovery for independent completed changes; retain every fixture. */
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Runtime[] = [];
afterEach(async () => {
  for (const rt of fixtures.splice(0)) { await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); }
  vi.restoreAllMocks();
});
const COMMIT = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm'];

describe('mixed integration continuation', () => {
  it('recovers a retained export and a second conflict against main without a human retry', async () => {
    const dir = scratchDir();
    const writes = new Map<string, { path: string; content: string }>();
    let repairing = false, conflictItemId = '';
    const backend = new ScriptedBackend({ script: request => {
      if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'The archive policy is verified.', findings: [], verified: [1] }) };
      if (request.mode === 'workspace_write') {
        const id = basename(request.cwd), change = writes.get(id);
        if (change) writeFileSync(join(request.cwd, change.path), repairing && id === conflictItemId
          ? JSON.stringify({ enabled: true, audit: true, retention: true }) + '\n' : change.content);
      }
      return { answer: 'LEAD-SELF-SUMMARY: The archive policy and export preserve all existing requirements.' };
    } });
    const rt = makeRuntime(dir, { dbPath: ':memory:', supervisionIntervalMs: 25 }, { backend });
    fixtures.push(rt);
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'policy.json'), JSON.stringify({ enabled: true }) + '\n');
    writeFileSync(join(repo, '.gitignore'), 'index.sqlite\n');
    await git(repo, ['add', 'policy.json', '.gitignore']); await git(repo, [...COMMIT, 'Initial archive policy']);
    const project = await rt.projects.register({ repoPath: repo, name: 'Policy archive' }, 'test');
    const lead = rt.agents.create({ name: 'Policy author', role: 'Implementation lead', provider: 'claude-code' }, 'test');
    const reviewer = rt.agents.create({ name: 'Policy verifier', role: 'Independent reviewer', provider: 'codex' }, 'test');
    const verifier = rt.agents.create({ name: 'Archive verifier', role: 'Independent reviewer', provider: 'antigravity' }, 'test');
    const items = [];
    for (const [title, path, content] of [
      ['Export archive', 'export.txt', 'Verified archive export.\n'],
      ['Audit policy', 'policy.json', JSON.stringify({ enabled: true, audit: true }) + '\n'],
      ['Retention policy', 'policy.json', JSON.stringify({ enabled: true, retention: true }) + '\n'],
    ] as const) {
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title, description: title,
        acceptance: ['The archive policy remains enabled.'] }, 'test');
      writes.set(item.id, { path, content });
      rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id, verifier.id] } }, 'test');
      await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle();
      expect(rt.orchestrator.latestRun(item.id)?.state, rt.orchestrator.latestRun(item.id)?.blockedReason ?? '').toBe('completed');
      items.push(item);
    }
    const archive = items[0]!, audit = items[1]!, retention = items[2]!;
    conflictItemId = audit.id;
    const command = [process.execPath, '-e', 'const fs=require("node:fs");require("node:assert/strict").equal(JSON.parse(fs.readFileSync("policy.json","utf8")).enabled,true);fs.writeFileSync("index.sqlite",Buffer.from("SQLite format 3\\0retained policy fixture"))'];
    rt.projects.update(project.id, { settings: { testCommand: command } }, 'test');
    const promotion = vi.spyOn(rt.integration as unknown as { advanceTarget: () => Promise<{ ok: false; reason: string }> }, 'advanceTarget')
      .mockResolvedValueOnce({ ok: false, reason: 'fixture promotion unavailable' });
    const append = rt.events.append.bind(rt.events);
    const legacyEvents = vi.spyOn(rt.events, 'append').mockImplementation(input =>
      ['integration.started', 'integration.check_requested', 'integration.check_finished'].includes(input.type)
        ? { ...input, id: -1, createdAt: new Date().toISOString() } as ReturnType<typeof append> : append(input));
    const receipt = await rt.integration.integrate(archive.id, 'test', { automatic: true });
    legacyEvents.mockRestore(); promotion.mockRestore();
    expect(receipt).toMatchObject({ state: 'checkout_dirty', details: { tests: { result: 'passed' } } });
    const retained = join(rt.config.worktreeRoot, project.id, `_integration-${archive.id}`);
    await git(repo, ['worktree', 'move', receipt.details.preservedWorkspace as string, retained]);
    rt.db.prepare('UPDATE integrations SET state = ?, details = ? WHERE id = ?').run('tests_failed',
      JSON.stringify({ tests: receipt.details.tests, command, reason: 'integration_database_retained', path: retained }), receipt.id);
    const originalData = readFileSync(join(retained, 'index.sqlite'));
    const landed = await rt.integration.integrate(retention.id, 'test', { automatic: true });
    expect(landed.state).toBe('completed');
    const conflict = await rt.integration.integrate(audit.id, 'test', { automatic: true });
    expect(conflict.state).toBe('conflict');
    const auditWorktree = rt.worktrees.forWorkItem(audit.id)!;
    rt.db.prepare('UPDATE worktrees SET merge_state = ? WHERE id = ?').run(JSON.stringify({ pending: [], inProgress: null, merged: ['main'] }), auditWorktree.id);
    const conversationId = randomUUID(), at = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations(id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)')
      .run(conversationId, project.id, 'Complete archive policy', 'test', at, at);
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: null, originMessageId: null,
      title: 'Complete archive policy', summary: '', consult: [], path: 'chat', autonomy: 'autonomous', status: 'failed', settings: { ...HUB_TASK_DEFAULTS } }, 'test');
    rt.chat.tasks.update(task.id, { workItemIds: items.map(item => item.id), spec: { title: task.title, description: task.title, acceptance: ['The archive policy remains enabled.'],
      lead: { agent: lead.name }, reviewers: [{ agent: reviewer.name }], subtasks: items.map(item => ({ title: item.title, description: item.description,
        acceptance: item.acceptance, lead: { agent: lead.name }, reviewers: [{ agent: reviewer.name }], dependsOn: [] })), dependsOn: [], askBeforeStart: false, askBeforeMerge: false, reason: '' },
      failure: { kind: 'merge_failed', branch: 'main', problems: [{ title: archive.title, error: 'Existing retained workspace.' }, { title: audit.title, state: 'conflict' }] } }, 'test');
    expect(rt.chat.tasks.get(task.id).updatedAt >= conflict.createdAt).toBe(true);
    const programs = vi.spyOn(rt.integration as unknown as { runProgram: (...args: unknown[]) => Promise<unknown> }, 'runProgram');
    const calls = backend.calls.length;
    repairing = true;
    rt.chat.recover(); await rt.chat.supervise();
    for (let round = 0; round < 40 && rt.chat.tasks.get(task.id).status !== 'done'; round++) {
      await rt.chat.idle(); await rt.orchestrator.waitForIdle(); await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(rt.chat.tasks.get(task.id), JSON.stringify({ task: rt.chat.tasks.get(task.id), integrations: items.map(item => rt.integration.list(item.id)) })).toMatchObject({ status: 'done' });
    expect(JSON.parse(await gitText(repo, ['show', 'main:policy.json']))).toEqual({ enabled: true, audit: true, retention: true });
    expect(await gitText(repo, ['show', 'main:export.txt'])).toBe('Verified archive export.');
    expect(readFileSync(join(retained, 'index.sqlite'))).toEqual(originalData);
    expect(rt.integration.list(archive.id).find(value => value.state === 'completed')).toMatchObject({ baseSha: landed.mergeSha, details: { tests: { result: 'passed' } } });
    expect(programs.mock.calls.filter(args => String((args[2] as { cwd?: string })?.cwd).includes(`_integration-${archive.id}`))).toHaveLength(1);
    expect(rt.events.matching(project.id, 'run.started', 'workItemId', audit.id).filter(event => event.payload.resolvesIntegrationId)).toHaveLength(1);
    expect(backend.calls.length).toBeGreaterThan(calls);
    const finalPrograms = programs.mock.calls.length, finalCalls = backend.calls.length;
    await rt.chat.supervise(); await rt.chat.idle(); await rt.orchestrator.waitForIdle();
    expect(programs).toHaveBeenCalledTimes(finalPrograms); expect(backend.calls).toHaveLength(finalCalls);
  });
});
