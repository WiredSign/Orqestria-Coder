import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import type { Project } from '../src/projects.ts';
import type { HarnessSource } from '../src/learning/harnessUsage.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import { CATALOG_RUN_TOKEN_ENV } from '../src/catalog/agentMcp.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { parseReview } from '../src/workflow/reviews.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    rt.orchestrator.stop(); rt.chat.stop();
    await rt.orchestrator.waitForIdle(); await rt.chat.idle(); rt.close();
  }
  vi.restoreAllMocks();
  // Fixture databases and repositories deliberately remain on disk.
});
const recoveryPrompt = (rt: Runtime, project: Project, agent: Agent, task: ChatTask, instruction: string) =>
  (rt.chat as unknown as { recoveryPrompt(project: Project, agent: Agent, task: ChatTask, instruction: string, sources: HarnessSource[]): string }).recoveryPrompt(project, agent, task, instruction, []);
const finding = { severity: 'major', location: 'design', evidence: 'Transaction ordering is missing.', fix: 'Document the ordering.' };

async function journey(options: { denied?: boolean; approved?: boolean; deferred?: boolean; partial?: boolean; supportHint?: boolean; legacy?: boolean; pinOnly?: boolean; laterReview?: 'decision' | 'repeated' | 'rounds'; clearLaterNeeds?: boolean; pauseRevision?: boolean; readDeferred?: boolean; afterReview?: (context: { rt: Runtime; skillIds: string[]; projectId: string; leadId: string; attemptId: string }) => void } = {}) {
  const dir = scratchDir();
  let leads = 0;
  let ids: string[] = [];
  const backend = new ScriptedBackend({ script: async req => {
    if (req.role === 'lead') {
      ++leads;
      if (leads === 2 && options.readDeferred) {
        const run = rt.orchestrator.latestRun(item.id)!;
        const attempt = rt.orchestrator.attempts(run.id).at(-1)!;
        expect(attempt.selection.capabilityRemediation).toMatchObject({ delivered: skills.slice(0, 3).map(skill => ({ skillId: skill.id, contentHash: skill.contentHash })), pending: [{ skillId: skills[3]!.id, contentHash: skills[3]!.contentHash, reason: 'body_deferred' }] });
        rt.catalogAgent.listening(4317);
        const grant = rt.catalogAgent.runAccess(req.agent, project.id, project.repoPath, { mode: 'read_only', owner: { type: 'work_item', workItemId: item.id }, roadmap: { runId: run.id, attemptId: attempt.id, role: 'lead', taskFingerprint: roadmapTaskFingerprint(rt.workItems.get(item.id)) } })!;
        const ctx = rt.catalogAgent.contextFor(grant.codex.env![CATALOG_RUN_TOKEN_ENV]!)!;
        const page = await rt.catalogAgent.call(ctx, 'read_catalog_skill', { skillId: skills[3]!.id, contentHash: skills[3]!.contentHash });
        expect(page).toMatchObject({ body: 'DATABASE_CAPABILITY_BODY_3', nextOffset: null });
        grant.release();
      }
      return { answer: `Database transaction design ${leads}` };
    }
    if (leads === 2 && options.laterReview) return { answer: JSON.stringify({
      verdict: 'changes_requested', ...(options.clearLaterNeeds ? {} : { requestedSkillIds: [ids[1]], missingSkills: ['Newest rollback capability'] }),
      findings: [options.laterReview === 'repeated' ? { ...finding, repeats: 'F1' }
        : { severity: 'major', location: 'rollback-plan', evidence: 'Rollback authorization is missing.', fix: 'Record the rollback decision.',
          ...(options.laterReview === 'decision' ? { kind: 'decision', questionId: 'rollback-authority' } : {}) }],
    }) };
    return { answer: JSON.stringify(leads === 1 ? {
      verdict: options.approved ? 'approved' : 'changes_requested',
      findings: options.approved ? [] : [finding], summary: 'Check transaction ordering.',
      ...(options.legacy ? {} : { requestedSkillIds: options.laterReview ? [ids[0]] : ids }), missingSkills: ['Transaktionsreihenfolge prüfen'],
    } : { verdict: 'approved', findings: [] }) };
  } });
  const rt = makeRuntime(dir, {}, { backend }); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const lead = rt.agents.create({ name: 'Builder', role: 'Software architect', provider: 'claude-code' }, 'test');
  const reviewer = rt.agents.create({ name: 'Reviewer', role: 'Code reviewer', provider: 'codex' }, 'test');
  const workflow = rt.workflows.get('small');
  rt.workflows.save('small', { ...workflow, steps: [{ type: 'design', reviewerCount: 1, revisionRounds: options.laterReview === 'rounds' ? 1 : 3 }] }, workflow.version, 'test');
  const skills = Array.from({ length: options.deferred ? 4 : options.laterReview ? 2 : 1 }, (_, index) => rt.skills.create({ name: `transaction-method-${index}`, description: 'Data integrity', body: `DATABASE_CAPABILITY_BODY_${index}${options.partial ? 'x'.repeat(12000) + 'SOURCE_END_NOT_DELIVERED' : ''}`, ...(options.pinOnly ? {} : { projectId: project.id }) }, 'test'));
  if (options.supportHint) {
    rt.skills.update(skills[0]!.id, { body: 's'.repeat(4970) }, 'test');
    rt.db.prepare("UPDATE skills SET origin='import', origin_path=? WHERE id=?").run('/imported/method/SKILL.md', skills[0]!.id);
    skills[0] = rt.skills.get(skills[0]!.id);
  }
  ids = skills.map(skill => skill.id);
  if (options.denied) rt.skills.assign({ skillId: ids[0]!, agentId: lead.id, mode: 'disabled' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Specify transaction ordering', description: 'Document transaction isolation and ordering.', preferredLeadAgentId: lead.id }, 'test');
  if (options.pinOnly) rt.workItems.update(item.id, { pinnedSkillIds: ids }, 'test');
  rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id] } }, 'test');
  const unsubscribe = rt.events.subscribe(event => {
    if (event.type === 'review.submitted' && leads === 1) options.afterReview?.({ rt, skillIds: ids, projectId: project.id, leadId: lead.id, attemptId: String(event.payload.attemptId) });
    if (options.pauseRevision && event.type === 'phase_attempt.queued' && event.payload.attempt === 2) rt.orchestrator.pause(item.id, 'test');
  });
  await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle();
  unsubscribe();
  const run = rt.orchestrator.latestRun(item.id)!;
  return { rt, project, lead, reviewer, item, backend, skills, run, attempts: rt.orchestrator.attempts(run.id) };
}

describe('review capability remediation', () => {
  it('parses bounded unique requested IDs and retains legacy needs', () => {
    expect(parseReview(JSON.stringify({ verdict: 'changes_requested', requestedSkillIds: ['database'], missingSkills: ['security'] }))).toMatchObject({ requestedSkillIds: ['database'], missingSkills: ['security'] });
    for (const requestedSkillIds of [['same', 'same'], [''], Array.from({ length: 21 }, (_, i) => `s${i}`)]) expect(parseReview(JSON.stringify({ verdict: 'changes_requested', requestedSkillIds }))).toBeNull();
  });
  it('delivers requested source to the actual revision and persists one bound request set across recovery', async () => {
    const { rt, backend, skills, attempts, reviewer, run } = await journey();
    expect(run.state).toBe('completed');
    const leads = backend.calls.filter(call => call.role === 'lead');
    expect(leads).toHaveLength(2);
    expect(leads[0]!.prompt).not.toContain('DATABASE_CAPABILITY_BODY_0');
    expect(leads[1]!.prompt).toContain('DATABASE_CAPABILITY_BODY_0');
    expect(leads[1]!.prompt).toContain('Transaktionsreihenfolge prüfen');
    expect(attempts[0]!.selection.reviewCapabilities).toEqual([expect.objectContaining({ reviewerAgentId: reviewer.id, attemptId: attempts[0]!.id, artifactId: attempts[0]!.artifactId, requestedSkillIds: [skills[0]!.id] })]);
    expect(attempts[1]!.selection.capabilityRemediation).toMatchObject({ sourceAttemptId: attempts[0]!.id, requestedSkillIds: [skills[0]!.id], delivered: [{ skillId: skills[0]!.id, contentHash: skills[0]!.contentHash }], unavailable: [], pending: [] });
    await rt.orchestrator.recover(); await rt.orchestrator.waitForIdle();
    await rt.orchestrator.recover(); await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.attempts(run.id)).toHaveLength(2);
    expect(rt.orchestrator.attempts(run.id)[0]!.selection.reviewCapabilities).toHaveLength(1);
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(2);
  });
  it('keeps a reviewer-only skill unavailable and retains unresolved recovery evidence', async () => {
    const { rt, project, lead, item, skills, backend, attempts } = await journey({ denied: true });
    const revision = backend.calls.filter(call => call.role === 'lead')[1]!;
    expect(revision.prompt).not.toContain('DATABASE_CAPABILITY_BODY_0');
    expect(revision.prompt).toContain('list_available_skills');
    expect(attempts[1]!.selection.capabilityRemediation).toMatchObject({ delivered: [], unavailable: [{ skillId: skills[0]!.id, reason: 'scope_denied' }] });
    const task = { title: item.title, summary: '', autonomy: 'autonomous', unblock: { current: { workItemId: item.id, reason: 'review' } }, projectId: project.id, conversationId: 'test', id: 'test', spec: null } as unknown as ChatTask;
    const recovery = recoveryPrompt(rt, project, lead, task, 'Continue with permitted expertise.');
    expect(recovery).toContain('Transaktionsreihenfolge prüfen'); expect(recovery).toContain('scope_denied');
    expect(recovery).not.toContain('DATABASE_CAPABILITY_BODY_0');
  });
  it('preserves legacy prose for semantic resolution without selecting a guessed skill', async () => {
    const { backend, attempts } = await journey({ legacy: true, afterReview: ({ rt, attemptId }) => {
      rt.db.prepare("UPDATE phase_attempts SET selection = json_remove(selection, '$.reviewCapabilities') WHERE id = ?").run(attemptId);
    } });
    const prompt = backend.calls.filter(call => call.role === 'lead')[1]!.prompt;
    expect(prompt).toContain('Transaktionsreihenfolge prüfen'); expect(prompt).toContain('list_available_skills');
    expect(prompt).not.toContain('DATABASE_CAPABILITY_BODY_0');
    expect(attempts[1]!.selection.capabilityRemediation).toMatchObject({ requestedSkillIds: [], delivered: [] });
  });
  it('does not count a deferred empty body as delivered', async () => {
    const { attempts, skills, backend } = await journey({ deferred: true, readDeferred: true });
    expect(attempts[1]!.selection.capabilityRemediation).toMatchObject({ delivered: skills.map(skill => ({ skillId: skill.id, contentHash: skill.contentHash })), pending: [] });
    expect(backend.calls.filter(call => call.role === 'lead')[1]!.prompt).toContain('read_catalog_skill');
  });
  it('delivers the complete imported source and indivisible support location to remediation', async () => {
    const { attempts, skills, lead, backend } = await journey({ supportHint: true });
    expect(attempts[1]!.selection.skills).toMatchObject({ [lead.id]: { selected: [expect.objectContaining({ sourceChars: 4970, deliveredChars: 4970 })] } });
    const selected = (attempts[1]!.selection.skills as Record<string, { selected: Array<{ truncated?: boolean }> }>)[lead.id]!.selected[0]!;
    expect(selected.truncated).toBeUndefined();
    expect(backend.calls.filter(call => call.role === 'lead')[1]!.prompt).toContain('Support files root: /imported/method\nResolve relative paths here.');
    expect(backend.calls.filter(call => call.role === 'lead')[1]!.prompt).toContain('read_catalog_skill');
    expect(attempts[1]!.selection.capabilityRemediation).toMatchObject({ delivered: [{ skillId: skills[0]!.id, contentHash: skills[0]!.contentHash }], pending: [] });
  });
  it('keeps a partial body unresolved with its full-source read path', async () => {
    const { attempts, skills, backend } = await journey({ partial: true });
    expect(attempts[1]!.selection.capabilityRemediation).toMatchObject({ delivered: [], pending: [{ skillId: skills[0]!.id, contentHash: skills[0]!.contentHash, reason: 'body_incomplete' }] });
    const prompt = backend.calls.filter(call => call.role === 'lead')[1]!.prompt;
    expect(prompt).toContain('DATABASE_CAPABILITY_BODY_0');
    expect(prompt).not.toContain('SOURCE_END_NOT_DELIVERED');
    expect(prompt).toContain('read_catalog_skill');
  });

  it('keeps one applied request set when a paused revision is resumed and recovery runs twice', async () => {
    const { rt, item, backend, run, skills } = await journey({ pauseRevision: true });
    expect(run.state).toBe('paused');
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    rt.orchestrator.resume(item.id, 'test');
    rt.orchestrator.recover(); rt.orchestrator.recover();
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('completed');
    const attempts = rt.orchestrator.attempts(run.id);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.selection.reviewCapabilities).toHaveLength(1);
    expect(attempts[1]!.selection.capabilityRemediation).toMatchObject({ delivered: [{ skillId: skills[0]!.id }] });
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(2);
  });

  it('ignores requests tied to an obsolete artifact', async () => {
    const { rt, attempts, backend } = await journey({ afterReview: ({ rt, attemptId }) => {
      const row = rt.db.prepare('SELECT artifact_id FROM phase_attempts WHERE id = ?').get(attemptId) as { artifact_id: string };
      rt.db.prepare('UPDATE artifacts SET content_hash = ? WHERE id = ?').run('new-artifact-version', row.artifact_id);
    } });
    const revision = backend.calls.filter(call => call.role === 'lead')[1]!;
    expect(revision.prompt).not.toContain('DATABASE_CAPABILITY_BODY_0');
    expect(revision.prompt).not.toContain('Transaktionsreihenfolge prüfen');
    expect(rt.orchestrator.reviewCapabilityNeeds(attempts[1]!.id).requests).toEqual([]);
    expect(attempts[1]!.selection.capabilityRemediation).toBeUndefined();
  });

  it.each(['inactive', 'untrusted', 'source_changed', 'scope_denied', 'not_available'] as const)('rechecks %s after the review without expanding permission', async reason => {
    const { attempts, backend, skills } = await journey({ afterReview: ({ rt, skillIds, projectId, leadId }) => {
      const id = skillIds[0]!;
      if (reason === 'inactive') rt.skills.deactivate(projectId, id, 'test');
      if (reason === 'untrusted') rt.skills.setTrust(id, 'untrusted', 'test');
      if (reason === 'source_changed') rt.skills.update(id, { body: 'NEW_SOURCE_BODY' }, 'test');
      if (reason === 'scope_denied') rt.skills.assign({ skillId: id, agentId: leadId, phase: 'design', mode: 'disabled' }, 'test');
      if (reason === 'not_available') rt.db.prepare("UPDATE skills SET status = 'missing' WHERE id = ?").run(id);
    } });
    expect(attempts[1]!.selection.capabilityRemediation).toMatchObject({ delivered: [], unavailable: [{ skillId: skills[0]!.id, reason }] });
    expect(backend.calls.filter(call => call.role === 'lead')[1]!.prompt).not.toContain('DATABASE_CAPABILITY_BODY_0');
    expect(backend.calls.filter(call => call.role === 'lead')[1]!.prompt).not.toContain('NEW_SOURCE_BODY');
  });

  it.each(['skill', 'agent'] as const)('does not mark preparation delivered when the %s is disabled while waiting for a provider', async target => {
    const { rt, run, item, skills, backend, lead } = await journey({ pauseRevision: true });
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (...args) => {
      const release = await acquire(...args);
      if (target === 'skill') rt.skills.deactivate(item.projectId, skills[0]!.id, 'test');
      else rt.agents.update(lead.id, { active: false }, 'test');
      return release;
    });
    rt.orchestrator.resume(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    const remediation = rt.orchestrator.attempts(run.id)[1]!.selection.capabilityRemediation;
    expect(remediation).toMatchObject({ delivered: [], pending: [{ skillId: skills[0]!.id, reason: 'awaiting_dispatch' }] });
    expect((remediation as { executionId?: string }).executionId).toBeUndefined();
  });

  it('refuses a task-pin-only skill when the pin is removed during a provider wait', async () => {
    const { rt, run, item, skills, backend } = await journey({ pauseRevision: true, pinOnly: true });
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (...args) => {
      const release = await acquire(...args);
      rt.workItems.update(item.id, { pinnedSkillIds: [] }, 'test');
      return release;
    });
    rt.orchestrator.resume(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).pinnedSkillIds).toEqual([]);
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    expect(rt.orchestrator.attempts(run.id)[1]!.selection.capabilityRemediation).toMatchObject({
      delivered: [], pending: [{ skillId: skills[0]!.id, reason: 'awaiting_dispatch' }],
    });
  });

  it.each(['decision', 'repeated', 'rounds'] as const)('recovers the newest needs when the later review blocks on %s', async laterReview => {
    const { rt, project, lead, item, run, attempts, skills } = await journey({ laterReview });
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail?.code).toBe(`review_${laterReview}`);
    expect(attempts).toHaveLength(2);
    const task = { title: item.title, summary: '', autonomy: 'autonomous', unblock: { current: { workItemId: item.id, reason: 'review' } }, projectId: project.id, conversationId: 'test', id: 'test', spec: null } as unknown as ChatTask;
    const recovery = recoveryPrompt(rt, project, lead, task, 'Apply the current reviewer feedback.');
    expect(recovery).toContain('Newest rollback capability');
    const needs = rt.orchestrator.reviewCapabilityNeeds(attempts[1]!.id);
    expect(needs.requests).toEqual([expect.objectContaining({ attemptId: attempts[1]!.id, requestedSkillIds: [skills[1]!.id] })]);
    expect(needs.remediation).toBeUndefined();
  });

  it('passes the latest blocked review needs to the actual recovery successor', async () => {
    const { rt, item, run, attempts, skills, backend } = await journey({ laterReview: 'repeated' });
    expect(run.blockedDetail?.code).toBe('review_repeated');
    rt.orchestrator.resume(item.id, 'test', 'Apply the newest review and check the rollback procedure.');
    await rt.orchestrator.waitForIdle();
    const successor = rt.orchestrator.attempts(run.id)[2]!;
    expect(successor.selection.capabilitySourceAttemptId).toBe(attempts[1]!.id);
    expect(successor.selection.capabilityRemediation).toMatchObject({ sourceAttemptId: attempts[1]!.id,
      requestedSkillIds: [skills[1]!.id], delivered: [{ skillId: skills[1]!.id, contentHash: skills[1]!.contentHash }],
    });
    const prompt = backend.calls.filter(call => call.role === 'lead')[2]!.prompt;
    expect(prompt).toContain('DATABASE_CAPABILITY_BODY_1');
    expect(prompt).not.toContain('DATABASE_CAPABILITY_BODY_0');
    expect(prompt).toContain('Newest rollback capability');
  });

  it('retains inherited needs when recovery retries an unfinished revision without a newer review', async () => {
    const { rt, run, item, skills } = await journey({ pauseRevision: true });
    const acquire = rt.monitor.acquire.bind(rt.monitor);
    const waiting = vi.spyOn(rt.monitor, 'acquire').mockImplementation(async (...args) => {
      const release = await acquire(...args);
      rt.skills.deactivate(item.projectId, skills[0]!.id, 'test');
      return release;
    });
    rt.orchestrator.resume(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    waiting.mockRestore();
    rt.skills.activate(item.projectId, [skills[0]!.id], 'test');
    const before = rt.orchestrator.attempts(run.id);
    expect(before[1]!.artifactId).toBeNull();
    rt.orchestrator.resume(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const successor = rt.orchestrator.attempts(run.id)[2]!;
    expect(successor.selection.capabilitySourceAttemptId).toBe(before[0]!.id);
    expect(successor.selection.capabilityRemediation).toMatchObject({ delivered: [{ skillId: skills[0]!.id }] });
  });

  it('does not replay inherited needs after a newer applicable review names no capability', async () => {
    const { rt, run, item, attempts, backend } = await journey({ laterReview: 'repeated', clearLaterNeeds: true });
    expect(run.blockedDetail?.code).toBe('review_repeated');
    expect(rt.orchestrator.reviewCapabilityNeeds(attempts[1]!.id)).toEqual({ requests: [] });
    rt.orchestrator.resume(item.id, 'test', 'Apply the latest review.');
    await rt.orchestrator.waitForIdle();
    const successor = rt.orchestrator.attempts(run.id)[2]!;
    expect(successor.selection.capabilitySourceAttemptId).toBe(attempts[1]!.id);
    expect(successor.selection.capabilityRemediation).toBeUndefined();
    expect(backend.calls.filter(call => call.role === 'lead')[2]!.prompt).not.toContain('DATABASE_CAPABILITY_BODY_0');
  });

  it('never schedules work for an approved review request', async () => {
    const { attempts, backend, run } = await journey({ approved: true });
    expect(run.state).toBe('completed'); expect(attempts).toHaveLength(1);
    expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
    expect(attempts[0]!.selection.capabilityRemediation).toBeUndefined();
  });
});
