import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, reuseFixtureAnswer, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  // Keep every fixture repository and database for inspection and recovery.
});

describe('Dynamic owns integration conflict repair', () => {
  it.each(['ordinary', 'paused', 'gated', 'both_gates', 'separate', 'pending', 'moved', 'source_inspection'] as const)('respects the configured ownership while verifying the combined source (%s)', async mode => {
    const dir = scratchDir();
    let resolving = false;
    let resolutionWrites = 0;
    const inspectedPolicies: string[] = [];
    const backend = new ScriptedBackend({ script: req => {
      if (req.prompt.includes('REUSE DECISION REQUIRED:')) {
        expect(req.mode).toBe('read_only');
        if (resolving) inspectedPolicies.push(readFileSync(join(req.cwd, 'policy.ts'), 'utf8'));
        return { answer: reuseFixtureAnswer(req.prompt) };
      }
      if (req.role === 'reviewer') return { answer: JSON.stringify({
        verdict: 'approved', summary: 'Authenticated access and the current audit policy were checked in access.json.', findings: [], verified: [1],
      }) };
      if (req.role === 'lead' && req.mode === 'workspace_write') {
        if (resolving) resolutionWrites++;
        writeFileSync(join(req.cwd, 'access.json'), JSON.stringify({ requireLogin: true,
          ...(resolving ? { audit: true, ...(mode === 'pending' && resolutionWrites > 1 ? { retention: true } : {}) } : {}) }) + '\n');
        if (!resolving) writeFileSync(join(req.cwd, 'feature.txt'), 'Authenticated sessions retain the original feature.\n');
      }
      return { answer: 'The saved policy requires authenticated access and preserves the audit setting.' };
    } });
    const rt = makeRuntime(dir, {}, { backend, ...(mode === 'source_inspection' ? { reuseProtocol: 'script' as const } : {}) });
    runtimes.push(rt);
    const repo = await makeRepo(dir);
    if (mode === 'source_inspection') {
      writeFileSync(join(repo, 'policy.ts'), 'export const auditPolicy = false;\n');
      await git(repo, ['add', 'policy.ts']);
      await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial audit policy']);
    }
    const project = await rt.projects.register({ repoPath: repo, settings: { testCommand: ['node', '-e',
      "require('node:assert').equal(JSON.parse(require('node:fs').readFileSync('access.json','utf8')).requireLogin,true)"] } }, 'test');
    const lead = rt.agents.create({ name: 'Policy author', role: 'Developer', provider: 'claude-code' }, 'test');
    // The fixture owner explicitly retains integration decisions; the Hub must not race this caller.
    rt.projectLead.update(project.id, { agentId: lead.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'person');
    const reviewers = ['Access verifier', 'Audit verifier'].map(name => rt.agents.create({ name, role: 'Reviewer', provider: 'codex' }, 'test'));
    if (mode === 'gated' || mode === 'moved' || mode === 'both_gates' || mode === 'separate') {
      const workflow = rt.workflows.get('dynamic');
      rt.workflows.save('dynamic', { ...workflow,
        steps: workflow.steps.map(step => mode === 'both_gates' && step.type === 'dynamic' ? { ...step, gate: true } : step),
        automatic: { ...workflow.automatic, merge_resolution: {
        type: 'merge_resolution', ...(mode === 'separate' ? { reviewerCount: 2 } : { gate: true }),
        instructions: 'Preserve the audit policy while reconciling authenticated access.',
      } } }, workflow.version, 'person');
    }
    const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Require authenticated access',
      description: 'Preserve the project policy while requiring authenticated access.', acceptance: ['The policy requires authenticated access'],
      acceptanceChecks: [[{ kind: 'test' }, { kind: 'review' }]], preferredLeadAgentId: lead.id, runPolicy: { weight: 'normal' } }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: reviewers.map(agent => agent.id) } }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    if (mode === 'both_gates') {
      const original = rt.orchestrator.approvals(project.id, 'pending');
      expect(original.map(approval => approval.phase)).toEqual(['dynamic']);
      rt.orchestrator.decideApproval(original[0]!.id, 'approve', 'person');
      await rt.orchestrator.waitForIdle();
    }
    expect(rt.workItems.get(item.id).state).toBe('done');
    const wt = rt.worktrees.forWorkItem(item.id)!;

    writeFileSync(join(repo, 'access.json'), JSON.stringify({ audit: true }) + '\n');
    await git(repo, ['add', 'access.json']);
    if (mode === 'source_inspection') {
      // The pending merge changes eligible source as well as the conflicting configuration.
      writeFileSync(join(repo, 'policy.ts'), 'export const auditPolicy = true;\n');
      await git(repo, ['add', 'policy.ts']);
    }
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Enable audit policy']);
    const mainBefore = await gitText(repo, ['rev-parse', 'HEAD']);
    const conflict = await rt.integration.integrate(item.id, 'test');
    expect(conflict.state).toBe('conflict');
    if (mode === 'pending') {
      await git(repo, ['switch', '-c', 'retention-policy']);
      writeFileSync(join(repo, 'access.json'), JSON.stringify({ audit: true, retention: true }) + '\n');
      await git(repo, ['add', 'access.json']);
      await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Retain audit records']);
      await git(repo, ['switch', 'main']);
      rt.worktrees.queueMerge(wt.id, 'main', 'test');
      rt.worktrees.queueMerge(wt.id, 'retention-policy', 'test');
    }
    const callsBefore = backend.calls.length;
    resolving = true;
    const repair = await rt.orchestrator.resolveMerge(item.id, conflict.id, 'test');
    if (mode === 'paused') {
      rt.orchestrator.pause(item.id, 'person');
      await rt.orchestrator.waitForIdle();
      expect(rt.orchestrator.getRun(repair.id).state).toBe('paused');
      const pending = rt.worktrees.get(wt.id).mergeState;
      expect([...pending.pending, pending.inProgress?.ref]).toContain('main');
      rt.orchestrator.resume(item.id, 'person');
    }
    await rt.orchestrator.waitForIdle();
    let latestMain = mainBefore;
    if (mode === 'gated' || mode === 'moved' || mode === 'both_gates') {
      expect(rt.orchestrator.getRun(repair.id).state).toBe('waiting_approval');
      const approvals = rt.orchestrator.approvals(project.id, 'pending');
      expect(approvals).toHaveLength(1);
      expect.soft(approvals[0]!.phase).toBe('merge_resolution');
      expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(mainBefore);
      if (mode === 'moved') {
        writeFileSync(join(repo, 'access.json'), JSON.stringify({ audit: true, ownerDecision: 'new policy' }) + '\n');
        await git(repo, ['add', 'access.json']);
        await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Owner policy changed']);
        latestMain = await gitText(repo, ['rev-parse', 'HEAD']);
      }
      rt.orchestrator.decideApproval(approvals[0]!.id, 'approve', 'person');
      await rt.orchestrator.waitForIdle();
      expect.soft(rt.workItems.get(item.id).evidence.filter(proof => proof.runId === repair.id && proof.kind === 'person')).toHaveLength(0);
      if (mode === 'both_gates') {
        const final = rt.orchestrator.approvals(project.id, 'pending');
        expect(final.map(approval => approval.phase)).toEqual(['dynamic']);
        rt.orchestrator.decideApproval(final[0]!.id, 'approve', 'person');
        await rt.orchestrator.waitForIdle();
        expect(rt.workItems.get(item.id).evidence.some(proof => proof.runId === repair.id && proof.kind === 'person')).toBe(true);
      }
    }
    expect(rt.orchestrator.getRun(repair.id).state, rt.orchestrator.getRun(repair.id).blockedReason ?? '').toBe('completed');
    if (mode === 'source_inspection') {
      expect(inspectedPolicies).toEqual(['export const auditPolicy = true;\n']);
      expect(rt.orchestrator.attempts(repair.id).filter(attempt => attempt.phase === 'dynamic')).toHaveLength(1);
    }
    const calls = backend.calls.slice(callsBefore);
    const writers = calls.filter(call => call.role === 'lead' && call.mode === 'workspace_write');
    const reviews = calls.filter(call => call.role === 'reviewer');
    if (mode === 'gated' || mode === 'moved' || mode === 'both_gates') expect(writers[0]!.prompt).toContain('Preserve the audit policy while reconciling authenticated access.');
    const attempts = rt.orchestrator.attempts(repair.id);
    if (mode === 'pending') {
      // An unreviewed intermediate composition must not emit a completed phase milestone.
      expect.soft(attempts.filter(attempt => attempt.phase === 'dynamic').slice(0, -1).map(attempt => attempt.state)).toEqual(['revision_requested']);
    }
    const dynamic = attempts.filter(attempt => attempt.phase === 'dynamic').at(-1)!;
    const checked = attempts.filter(attempt => attempt.phase === 'testing').at(-1)!;
    const artifact = rt.db.prepare('SELECT content, commit_sha FROM artifacts WHERE id=?').get(dynamic.artifactId) as { content: string; commit_sha: string };
    const head = await gitText(wt.path, ['rev-parse', 'HEAD']);
    const observation = { fixture: dir, runId: repair.id, phases: repair.phases, writers: writers.map(call => ({ phase: call.phase, agentId: call.agent.id })),
      reviews: reviews.map(call => ({ phase: call.phase, agentId: call.agent.id })), checkedRevision: checked.selection.checkedRevision, artifactCommit: artifact.commit_sha, head };
    writeFileSync(join(dir, 'dynamic-merge-observation.json'), JSON.stringify(observation, null, 2) + '\n');
    console.info('Dynamic merge dispatch observation', JSON.stringify(observation));

    const separate = mode === 'separate' || mode === 'both_gates';
    expect.soft(writers.map(call => ({ phase: call.phase, agentId: call.agent.id }))).toEqual([
      ...(separate ? [{ phase: 'merge_resolution', agentId: lead.id }] : []),
      ...(mode === 'pending' ? [{ phase: 'dynamic', agentId: lead.id }] : []), { phase: 'dynamic', agentId: lead.id },
    ]);
    const reviewOrder = (a: { phase: string; agentId: string }, b: { phase: string; agentId: string }) => a.agentId.localeCompare(b.agentId) || a.phase.localeCompare(b.phase);
    expect.soft(reviews.map(call => ({ phase: call.phase, agentId: call.agent.id })).sort(reviewOrder))
      .toEqual(reviewers.flatMap(agent => [...(separate ? [{ phase: 'merge_resolution', agentId: agent.id }] : []), { phase: 'dynamic', agentId: agent.id }]).sort(reviewOrder));
    if (!separate) {
      expect.soft(artifact.content).not.toContain('NO_CHANGES:');
      expect.soft(artifact.content).toContain('feature.txt');
      expect.soft(artifact.content).toContain('access.json');
      expect.soft(rt.worktrees.get(wt.id).baseSha).toBe(mainBefore);
    } else expect(repair.phases[0]).toBe('merge_resolution');
    expect(artifact.commit_sha).toBe(head);
    expect(checked.selection.checkedRevision).toBe(head);
    expect(dynamic.selection.dynamicFinalReview).toMatchObject({ status: 'approved' });
    expect(dynamic.selection.preReviewTest).toMatchObject({ result: 'passed', commitSha: head });
    const expectedPolicy = { requireLogin: true, audit: true, ...(mode === 'pending' ? { retention: true } : {}) };
    expect(JSON.parse(readFileSync(join(wt.path, 'access.json'), 'utf8'))).toEqual(expectedPolicy);
    expect(rt.worktrees.get(wt.id).mergeState).toMatchObject({ inProgress: null, pending: [], merged: ['main', ...(mode === 'pending' ? ['retention-policy'] : [])] });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(latestMain);
    const integration = await rt.integration.integrate(item.id, 'test', { automatic: true });
    if (mode === 'moved') {
      expect(integration.state).toBe('conflict');
      expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(latestMain);
      return;
    }
    expect(integration.state).toBe('completed');
    expect(JSON.parse(await gitText(repo, ['show', 'main:access.json']))).toEqual(expectedPolicy);
    expect((await git(repo, ['merge-base', '--is-ancestor', head, 'main'])).exitCode).toBe(0);
  }, 30_000);
});
