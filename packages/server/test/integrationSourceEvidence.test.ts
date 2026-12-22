import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const active: Runtime[] = [];
afterEach(async () => { for (const rt of active.splice(0)) { await rt.chat.idle(); rt.close(); } });
const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm'];

async function fixture(mode: 'audit' | 'enforce' = 'enforce') {
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: req => {
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Checked the export.', findings: [], verified: [1] }) };
    if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'export.txt'), 'Verified audit totals\n');
    return { answer: 'Export implemented.' };
  } }) });
  active.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, settings: { integrationVerification: mode } }, 'test');
  for (const [name, provider] of [['Builder', 'claude-code'], ['Checker', 'codex'], ['Verifier', 'antigravity']] as const)
    rt.agents.create({ name, provider, role: name === 'Builder' ? 'Implementation lead' : 'Independent reviewer' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Export audit totals', acceptance: ['Export includes audit totals'] }, 'test');
  await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.latestRun(item.id)?.state).toBe('completed');
  rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, testCommand: [process.execPath, '-e', 'require("node:assert/strict").ok(require("node:fs").readFileSync("export.txt","utf8").includes("audit totals"))'] } }, 'test');
  return { rt, dir, repo, project, item, path: rt.worktrees.forWorkItem(item.id)!.path };
}

describe('normal integration source evidence', () => {
  it('binds an unchanged reviewed source to its actual integration test and review receipts', async () => {
    const { rt, item } = await fixture();
    const result = await rt.integration.integrate(item.id, 'test');
    expect(result.state).toBe('completed');
    expect(result.details.verification).toMatchObject({ version: 1, sourceCommit: result.branchSha });
    expect((result.details.verification as { reviewIds: string[] }).reviewIds.length).toBeGreaterThan(0);
    expect(result.details.checkEventId).toBeTypeOf('number');
  });

  it.each(['source', 'documentation'] as const)('does not inherit review after a later %s commit, even with a passing broad test', async kind => {
    const { rt, item, path, repo } = await fixture();
    const before = await gitText(repo, ['rev-parse', 'main']);
    writeFileSync(join(path, kind === 'source' ? 'unreviewed.js' : 'handoff.md'), 'Later, unreviewed content\n');
    await git(path, ['add', '.']); await git(path, [...commit, 'Later change']);
    await expect(rt.integration.integrate(item.id, 'test')).rejects.toMatchObject({ code: 'conflict', details: { reason: 'integration_source_unverified' } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(before);
  });

  it('records an audit finding without changing the existing default delivery behavior', async () => {
    const { rt, item, path, project } = await fixture('audit');
    writeFileSync(join(path, 'extra.txt'), 'Unreviewed'); await git(path, ['add', '.']); await git(path, [...commit, 'Later change']);
    expect((await rt.integration.integrate(item.id, 'test')).state).toBe('completed');
    expect(rt.events.matching(project.id, 'integration.source_audited', 'workItemId', item.id).some(e => e.payload.reason === 'source_changed')).toBe(true);
  });

  it('accepts a later source only after a new authorized review and actual test', async () => {
    const { rt, item, path } = await fixture();
    writeFileSync(join(path, 'added.txt'), 'A later requirement-preserving implementation');
    await git(path, ['add', '.']); await git(path, [...commit, 'Later source']);
    await expect(rt.integration.integrate(item.id, 'test')).rejects.toMatchObject({ details: { reason: 'integration_source_unverified' } });
    rt.workItems.reopen(item.id, { actor: 'person', reason: 'Review the later source before delivery' });
    await rt.orchestrator.start(item.id, 'person'); await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('completed');
    expect((await rt.integration.integrate(item.id, 'test')).state).toBe('completed');
  });

  it('checks the actual composition after target branch movement', async () => {
    const { rt, repo, item, project } = await fixture();
    writeFileSync(join(repo, 'parallel.txt'), 'Another accepted change');
    await git(repo, ['add', '.']); await git(repo, [...commit, 'Target movement']);
    const target = await gitText(repo, ['rev-parse', 'main']);
    const result = await rt.integration.integrate(item.id, 'test');
    expect(result).toMatchObject({ state: 'completed', baseSha: target });
    const check = rt.events.matching(project.id, 'integration.check_requested', 'workItemId', item.id).at(-1)!;
    expect(check.payload).toMatchObject({ baseSha: target, branchSha: result.branchSha, mergeSha: result.mergeSha });
  });

  it('uses durable review evidence after runtime restart', async () => {
    const { rt, dir, item } = await fixture();
    active.splice(active.indexOf(rt), 1); rt.close();
    const restarted = makeRuntime(dir); active.push(restarted);
    const result = await restarted.integration.integrate(item.id, 'test');
    expect(result.state).toBe('completed');
    expect(result.details.verification).toMatchObject({ sourceCommit: result.branchSha });
  });

  it('holds a legacy completed run without source evidence instead of borrowing an older run review', async () => {
    const { rt, item, project } = await fixture();
    const stamp = new Date(Date.now() + 1000).toISOString();
    rt.db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,budget,execution_count,created_at,updated_at) VALUES (?,?,?,'small','[]','completed','{}',0,?,?)")
      .run(randomUUID(), project.id, item.id, stamp, stamp);
    await expect(rt.integration.integrate(item.id, 'test')).rejects.toMatchObject({ details: { reason: 'integration_source_unverified', verification: { reason: 'missing_evidence' } } });
  });

  it('retains a completed review when its optional reviewer later becomes unavailable', async () => {
    const { rt, item, project } = await fixture();
    for (const agent of rt.agents.list()) if (agent.name !== 'Builder') rt.agents.deactivateInProject(project.id, agent.id, 'person');
    expect((await rt.integration.integrate(item.id, 'test')).state).toBe('completed');
  });

  it('refuses source movement during the actual check before promoting the target', async () => {
    const { rt, item, path, repo } = await fixture();
    const before = await gitText(repo, ['rev-parse', 'main']);
    const service = rt.integration as unknown as { runProgram: (...args: unknown[]) => Promise<unknown> };
    const original = service.runProgram;
    vi.spyOn(service, 'runProgram').mockImplementation(async (...args) => {
      const result = await original(...args);
      writeFileSync(join(path, 'concurrent.txt'), 'Source changed while verification ran');
      await git(path, ['add', '.']); await git(path, [...commit, 'Concurrent source movement']);
      return result;
    });
    await expect(rt.integration.integrate(item.id, 'test')).rejects.toMatchObject({ details: { reason: 'integration_verification_stale' } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(before);
  });

  it('uses the existing verified continuation under enforcement without replaying the settled test', async () => {
    const { rt, item } = await fixture();
    const promotion = vi.spyOn(rt.integration as unknown as { advanceTarget: () => Promise<{ ok: false; reason: string }> }, 'advanceTarget')
      .mockResolvedValueOnce({ ok: false, reason: 'Temporary checkout hold' });
    const receipt = await rt.integration.integrate(item.id, 'test');
    promotion.mockRestore();
    expect(receipt.state).toBe('checkout_dirty');
    const programs = vi.spyOn(rt.integration as unknown as { runProgram: (...args: unknown[]) => Promise<unknown> }, 'runProgram');
    const result = await rt.integration.resumeVerified(item.id, receipt.id, 'test', { targetBranch: 'main', current: () => true });
    expect(result?.state).toBe('completed');
    expect(programs).not.toHaveBeenCalled();
    expect(result?.details.checkEventId).toBe(receipt.details.checkEventId);
  });

  it('does not promote a legacy passing claim with no durable test dispatch proof under enforcement', async () => {
    const { rt, item, project, repo, path } = await fixture();
    const base = await gitText(repo, ['rev-parse', 'main']), branch = await gitText(path, ['rev-parse', 'HEAD']);
    const id = randomUUID();
    rt.db.prepare('INSERT INTO integrations(id,project_id,work_item_id,state,target_branch,base_sha,branch_sha,merge_sha,details,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, project.id, item.id, 'checkout_dirty', 'main', base, branch, branch,
        JSON.stringify({ tests: { result: 'passed', command: rt.projects.get(project.id).settings.testCommand, scope: 'all', fallback: true } }), new Date().toISOString());
    await expect(rt.integration.resumeVerified(item.id, id, 'test', { targetBranch: 'main', current: () => true }))
      .rejects.toMatchObject({ details: { reason: 'integration_verification_stale' } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
  });
});
