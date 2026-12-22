import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { m } from '@orqestria/i18n';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { boardSnapshot } from '../src/board.ts';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.standaloneCompletion?.waitForIdle();
    rt.close();
  }
});

async function fixture(dirty = false, settings: Record<string, unknown> = {}) {
  const dir = scratchDir();
  const repo = await makeRepo(dir);
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: req => {
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'checked', findings: [] }) };
    if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'feature.txt'), 'delivered\n');
    // The dirty case: the task changes the very file the person has unsaved edits in.
    if (req.mode === 'workspace_write' && dirty) writeFileSync(join(req.cwd, 'README.md'), 'delivered readme\n');
    return { answer: 'done' };
  } }) });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: repo, settings }, 'test');
  for (const [name, provider] of [['Lead', 'claude-code'], ['Review', 'codex'], ['QA', 'antigravity']] as const) rt.agents.create({ name, role: name === 'Lead' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Deliver standalone change' }, 'test');
  const before = await gitText(repo, ['rev-parse', 'HEAD']);
  if (dirty) writeFileSync(join(repo, 'README.md'), 'unsaved owner text\n');
  rt.standaloneCompletion?.start();
  return { rt, project, item, repo, before };
}

async function finish(rt: Runtime, id: string) {
  await rt.orchestrator.start(id, 'test');
  await rt.orchestrator.waitForIdle();
  await rt.standaloneCompletion?.waitForIdle();
}

describe('standalone Board completion', () => {
  it('integrates completed standalone work into the default branch exactly once', async () => {
    const { rt, project, item, repo } = await fixture();
    await finish(rt, item.id);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(true);
    expect(rt.integration.list(item.id).map(x => x.state)).toEqual(['completed']);
    expect(boardSnapshot(rt, project.id).cards.find(x => x.id === item.id)).toMatchObject({ state: 'done', integrated: true, live: false });
    const run = rt.orchestrator.latestRun(item.id)!;
    rt.events.append({ projectId: project.id, type: 'run.completed', payload: { runId: run.id, workItemId: item.id }, actor: 'test' });
    await rt.standaloneCompletion?.waitForIdle();
    expect(rt.integration.list(item.id)).toHaveLength(1);
  });

  it('holds the branch while Review is enabled and merges after approval', async () => {
    const { rt, project, item, repo } = await fixture(false, { boardOptions: { reviewColumn: true } });
    await finish(rt, item.id);
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('waiting_approval');
    expect(rt.integration.list(item.id)).toEqual([]);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(false);
    rt.orchestrator.decideApproval(rt.orchestrator.approvals(project.id, 'pending')[0]!.id, 'approve', 'test');
    await rt.orchestrator.waitForIdle();
    await rt.standaloneCompletion.waitForIdle();
    expect(rt.integration.list(item.id).map(result => result.state)).toEqual(['completed']);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(true);
  });

  it('preserves a dirty checkout and task branch with a visible integration blocker', async () => {
    const { rt, project, item, repo, before } = await fixture(true);
    await finish(rt, item.id);
    expect(rt.workItems.get(item.id).state).toBe('blocked');
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(before);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('unsaved owner text\n');
    expect(existsSync(rt.worktrees.forWorkItem(item.id)!.path)).toBe(true);
    expect(boardSnapshot(rt, project.id).cards.find(x => x.id === item.id)?.blockedReason).toBeTruthy();
    expect(rt.integration.list(item.id).map(x => x.state)).toEqual(['checkout_dirty']);
  });

  it('leaves Chat-owned descendants to their Chat merge policy', async () => {
    const { rt, project, repo, item } = await fixture();
    rt.workItems.transition(item.id, 'cancelled', { actor: 'test' });
    const parent = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Chat parent', source: 'chat' }, 'test');
    const child = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Child', parentId: parent.id, source: 'agent' }, 'test');
    await finish(rt, child.id);
    expect(rt.workItems.get(child.id).state).toBe('done');
    expect(rt.integration.list(child.id)).toEqual([]);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(false);
  });

  it('keeps conflicting work and its evidence instead of replaying the merge', async () => {
    const { rt, project, item, repo } = await fixture();
    rt.standaloneCompletion.stop();
    await finish(rt, item.id);
    const evidence = rt.workItems.get(item.id).evidence;
    writeFileSync(join(repo, 'feature.txt'), 'another change\n');
    await git(repo, ['add', 'feature.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'concurrent change']);
    const before = await gitText(repo, ['rev-parse', 'HEAD']);
    rt.standaloneCompletion.start();
    rt.standaloneCompletion.start();
    const run = rt.orchestrator.latestRun(item.id)!;
    const replay = () => rt.events.append({ projectId: project.id, type: 'run.completed', payload: { workItemId: item.id, runId: run.id }, actor: 'test' });
    replay();
    await rt.standaloneCompletion.waitForIdle();
    expect(rt.workItems.get(item.id)).toMatchObject({ state: 'blocked', evidence });
    expect(rt.integration.list(item.id).map(x => x.state)).toEqual(['conflict']);
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(before);
    expect(existsSync(rt.worktrees.forWorkItem(item.id)!.path)).toBe(true);
    replay();
    await rt.standaloneCompletion.waitForIdle();
    expect(rt.integration.list(item.id)).toHaveLength(1);
  });

  it('leaves combined work that no check verified to the person instead of merging it', async () => {
    const { rt, project, item, repo } = await fixture();
    rt.standaloneCompletion.stop();
    await finish(rt, item.id);
    writeFileSync(join(repo, 'service.js'), 'export const newer = true;\n');
    await git(repo, ['add', 'service.js']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'newer main work']);
    const before = await gitText(repo, ['rev-parse', 'HEAD']);
    rt.standaloneCompletion.start();
    rt.events.append({ projectId: project.id, type: 'run.completed', payload: { workItemId: item.id, runId: rt.orchestrator.latestRun(item.id)!.id }, actor: 'test' });
    await rt.standaloneCompletion.waitForIdle();
    expect(rt.integration.list(item.id)).toEqual([]);
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(before);
    expect(rt.workItems.get(item.id).state).toBe('blocked');
    expect(boardSnapshot(rt, project.id).cards.find(x => x.id === item.id)?.blockedReason).toBe(m.execution_policy_integration_unverified({ target: 'main' }));
  });

  it('does not integrate when the combined regression test fails', async () => {
    const { rt, item, repo, before } = await fixture(false, {
      testCommand: [process.execPath, '-e', "process.exit(process.cwd().includes('_integration') ? 1 : 0)"],
    });
    await finish(rt, item.id);
    expect(rt.integration.list(item.id).map(x => x.state)).toEqual(['tests_failed']);
    expect(rt.workItems.get(item.id).state).toBe('blocked');
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(before);
    expect(existsSync(rt.worktrees.forWorkItem(item.id)!.path)).toBe(true);
  });

  it('exposes an interrupted integration on restart without retrying it', async () => {
    const { rt, project, item } = await fixture();
    rt.standaloneCompletion.stop();
    await finish(rt, item.id);
    const run = rt.orchestrator.latestRun(item.id)!;
    rt.events.append({ projectId: project.id, type: 'standalone.integration_started',
      payload: { workItemId: item.id, runId: run.id }, actor: 'test', idempotencyKey: `standalone-integration:${run.id}` });
    rt.standaloneCompletion.start();
    await rt.standaloneCompletion.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('blocked');
    expect(rt.integration.list(item.id)).toEqual([]);
    expect(boardSnapshot(rt, project.id).cards.find(x => x.id === item.id)?.blockedReason).toBeTruthy();
  });

  it('honors Chat ownership and mergeAtEnd false even for a user-sourced Board item', async () => {
    const { rt, project, item, repo } = await fixture();
    rt.chat.stop();
    const conversationId = randomUUID();
    const stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(conversationId, project.id, 'Conversation', 'test', stamp, stamp);
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: null,
      originMessageId: null, title: 'Owned work', summary: '', consult: [], path: 'board', autonomy: 'approval', status: 'running',
      settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false } }, 'test');
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
    await finish(rt, item.id);
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(rt.integration.list(item.id)).toEqual([]);
    expect(existsSync(join(repo, 'feature.txt'))).toBe(false);
  });

});
