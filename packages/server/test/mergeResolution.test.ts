import { readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const rt of runtimes.splice(0)) {
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  // Keep the scratch databases and repositories for recovery and inspection.
});

async function fixture() {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: req => {
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Both policies retained', findings: [] }) };
    if (req.phase === 'merge_resolution') {
      const path = join(req.cwd, 'policy.txt');
      const text = readFileSync(path, 'utf8');
      writeFileSync(path, text.replace(/^<{7}[^\n]*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7}[^\n]*\n?/gm, '$1$2'));
    }
    return { answer: 'Resolved the security policy conflict and retained both changes.' };
  } });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  for (const [name, provider] of [['Lead', 'claude-code'], ['Review', 'codex'], ['QA', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Lead' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  }
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Reconcile security policies', source: 'chat' }, 'test');
  const wt = await rt.worktrees.create(item.id, { actor: 'test' });
  const commit = async (cwd: string, text: string) => {
    writeFileSync(join(cwd, 'policy.txt'), text);
    await git(cwd, ['add', 'policy.txt']);
    await git(cwd, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Security policy']);
  };
  await commit(wt.path, 'task policy\n');
  await commit(repo, 'main policy\n');
  rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
  const conflict = await rt.integration.integrate(item.id, 'test');
  expect(conflict.state).toBe('conflict');
  const before = await gitText(repo, ['rev-parse', 'HEAD']);
  const server = createHttpServer(rt, { token: 'merge-resolution-test' });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const resolve = (workItemId = item.id, integrationId = conflict.id) => fetch(`${base}/api/work-items/${workItemId}/resolve-merge`, {
    method: 'POST', headers: { Authorization: 'Bearer merge-resolution-test', 'Content-Type': 'application/json' }, body: JSON.stringify({ integrationId }),
  });
  return { rt, project, item, wt, repo, conflict, before, backend, resolve };
}

describe('agent merge resolution', () => {
  it('resolves and reviews only the merge, retains both sides, and deduplicates concurrent and repeated clicks', async () => {
    const { rt, item, wt, repo, before, backend, resolve } = await fixture();
    const responses = await Promise.all([resolve(), resolve()]);
    expect(responses.map(response => response.status)).toEqual([201, 201]);
    const [first, repeated] = await Promise.all(responses.map(response => response.json())) as Array<{ id: string; phases: string[] }>;
    expect(repeated!.id).toBe(first!.id);
    expect(first!.phases).toEqual(['merge_resolution', 'testing']);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(first!.id).state).toBe('completed');
    expect(readFileSync(join(wt.path, 'policy.txt'), 'utf8')).toContain('task policy');
    expect(readFileSync(join(wt.path, 'policy.txt'), 'utf8')).toContain('main policy');
    expect(backend.calls.some(call => call.phase === 'merge_resolution' && call.role === 'reviewer')).toBe(true);
    expect(backend.calls.some(call => call.phase === 'implementation')).toBe(false);
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(before);
    expect(await (await resolve()).json()).toMatchObject({ id: first!.id });
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs WHERE work_item_id = ?').get(item.id)).toEqual({ n: 1 });
    expect((await rt.integration.integrate(item.id, 'test')).state).toBe('completed');
  });

  it('rejects another task or a superseded conflict without starting or reopening work', async () => {
    const { rt, project, item, wt, resolve } = await fixture();
    const other = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Database migration' }, 'test');
    expect((await resolve(other.id)).status).toBe(409);
    await rt.integration.integrate(item.id, 'test');
    expect((await resolve()).status).toBe(409);
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    expect(rt.worktrees.get(wt.id).mergeState.pending).toEqual([]);
  });

  it.each(['dirty', 'paused'] as const)('preserves the task when resolution is refused because it is %s', async reason => {
    const { rt, item, project, wt, resolve } = await fixture();
    if (reason === 'dirty') writeFileSync(join(wt.path, 'policy.txt'), 'unsaved owner work\n');
    else rt.orchestrator.pauseProject(project.id, 'test');
    expect((await resolve()).status).toBe(409);
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    expect(rt.worktrees.get(wt.id).mergeState.pending).toEqual([]);
    if (reason === 'dirty') expect(readFileSync(join(wt.path, 'policy.txt'), 'utf8')).toBe('unsaved owner work\n');
  });
});
