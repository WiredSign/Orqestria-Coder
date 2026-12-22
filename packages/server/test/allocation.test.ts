import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { seedDefaultTeam } from '../src/defaultTeam.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { roleKinds } from '../src/roleKinds.ts';
import { PHASES, REVIEWER_ROLES, roleScore } from '../src/workflow/templates.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const SHIPPED = new URL('../skills', import.meta.url).pathname;

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
  return { answer: 'done' };
};

async function setup(script: ScriptFn = writer) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend, skillHomeDir: join(dir, 'skill-home'), cooldownMs: 60_000 });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  // Shipped roles: they carry role kinds (roleKinds.ts), which Auto allocation ranks by.
  const team = {
    leo: rt.agents.create({ name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code' }, 't'),
    maya: rt.agents.create({ name: 'Maya', role: 'Reviewer, analyst, architect', provider: 'codex' }, 't'),
    nova: rt.agents.create({ name: 'Nova', role: 'Tester, reviewer, researcher', provider: 'antigravity' }, 't'),
    cleo: rt.agents.create({ name: 'Cleo', role: 'Technical writer, writer, analyst', provider: 'codex' }, 't'),
  };
  return { rt, backend, project, team };
}

/** Restores parts of the small workflow its seed dropped (38cc757b), for tests about two reviewers or the documentation step. */
function editSmall(rt: Runtime, change: { reviewers?: number; documentation?: boolean }) {
  const small = rt.workflows.get('small');
  const steps = small.steps.map((step) => (step.type === 'implementation' && change.reviewers ? { ...step, reviewerCount: change.reviewers } : step));
  rt.workflows.save('small', { ...small, steps: change.documentation ? [...steps, { type: 'documentation' }] : steps }, small.version, 't');
}

function implementation(rt: Runtime, workItemId: string) {
  const run = rt.orchestrator.latestRun(workItemId)!;
  return rt.orchestrator.attempts(run.id).find((a) => a.phase === 'implementation')!;
}

describe('Allocation modes (MASTER-PRD: Auto default, Preferred AI, Manual)', () => {
  it('auto picks by the rules: role match for the lead, other providers for reviewers', async () => {
    const { rt, project, team } = await setup();
    editSmall(rt, { reviewers: 2 });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'auto' }, 'u');
    expect(item.allocationMode).toBe('auto');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const a = implementation(rt, item.id);
    expect(a.leadAgentId).toBe(team.leo.id);
    expect(a.reviewerAgentIds).not.toContain(team.leo.id);
    expect(a.selection).toMatchObject({ allocation: 'auto' });
    // Cleo writes, so of the two codex agents Maya the reviewer reviews.
    expect([...a.reviewerAgentIds].sort()).toEqual([team.maya.id, team.nova.id].sort());
  });

  it('the default team: Leo builds, Atlas reviews first from another CLI and leads a diagnosis', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), skillHomeDir: join(dir, 'skill-home') });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const team = Object.fromEntries(seedDefaultTeam(rt, 't').map((a) => [a.name, a.id]));
    editSmall(rt, { reviewers: 2 });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'build it' }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const built = implementation(rt, item.id);
    expect(built.leadAgentId).toBe(team.Leo);
    // Claude Code leads, so the reviewers come from Antigravity and Codex: Atlas first, then Nova, the best reviewer on Codex.
    expect(built.reviewerAgentIds).toEqual([team.Atlas, team.Nova]);
    const bug = rt.workItems.create({ projectId: project.id, type: 'bug', title: 'it breaks', description: 'Saving fails', acceptance: ['saving works'] }, 'u');
    await rt.orchestrator.start(bug.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(bug.id)!;
    expect(rt.orchestrator.attempts(run.id).find((a) => a.phase === 'diagnosis')?.leadAgentId).toBe(team.Atlas);
  });

  it.each([
    ['Build a community application', undefined, 'Leo'],
    ['Improve provider engine retry handling', undefined, 'Leo'],
    ['Implement a Unity gameplay controller', undefined, 'Leo'],
    ['Implement a Unity gameplay controller', 'unity-gameplay-systems', 'Jett'],
    ['Improve the Unity shader VFX', 'unity-shader-vfx', 'Lumi'],
    ['Implementiere die Unity NPC Navigation', 'unity-npc-behavior', 'Soren'],
    ['Implement Unity multiplayer', 'unity-multiplayer-networking', 'Niko'],
    ['Implement Unity audio', 'unity-audio-mixers-music', 'Riff'],
  ])('auto staffs %s with requested skill %s', async (title, skill, expectedLead) => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const team = Object.fromEntries(seedDefaultTeam(rt, 't').map(a => [a.name, a.id]));
    editSmall(rt, { documentation: true });
    const skillIds = skill ? [rt.skills.builtinIdByName(skill)!] : [];
    rt.skills.activate(project.id, skillIds, 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title, runPolicy: { skillIds } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const attempts = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id);
    expect(implementation(rt, item.id).leadAgentId).toBe(team[expectedLead]);
    expect(attempts.find(a => a.phase === 'documentation')?.leadAgentId).toBe(team.Cleo);
  });

  // Each language gets its own durable runtime and the normal per-case timeout.
  // Translated words without explicit skill IDs keep the same general lead.
  it.each([
    'Valósítsd meg a Unity-játékmenetet',
    'Implementiere die Unity-Spielmechaniken',
    'Implementa la jugabilidad de Unity',
  ])('treats a translated specialty word alike in every language: %s', async title => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }), skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
    runtimes.push(rt);
    await rt.skills.discover('t');
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const names = new Map(seedDefaultTeam(rt, 't').map(agent => [agent.id, agent.name]));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(names.get(implementation(rt, item.id).leadAgentId!)).toBe('Leo');
  });

  it('uses authorized skill IDs to staff different languages and ignores legacy prose', async () => {
    const { rt, project, team } = await setup();
    const specialist = rt.agents.create({ name: 'Zed', role: 'Data specialist', roleKinds: ['developer'], provider: 'antigravity' }, 'test');
    const skill = rt.skills.create({ name: 'Schema migration', description: 'Schema migration rollback', body: 'Back up affected data.', projectId: project.id, agentIds: [specialist.id] }, 'test');
    const run = async (title: string, runPolicy: NonNullable<Parameters<typeof rt.workItems.create>[0]['runPolicy']>) => {
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title, runPolicy }, 'u');
      await rt.orchestrator.start(item.id, 'u');
      await rt.orchestrator.waitForIdle();
      return implementation(rt, item.id).leadAgentId;
    };
    expect(await run('Tervezd meg az átállást', { skillIds: [skill.id] })).toBe(specialist.id);
    expect(await run('Plan the transition', { skillIds: [skill.id] })).toBe(specialist.id);
    expect(await run('Schema migration rollback', { skillKeywords: ['schema', 'migration', 'rollback'] })).toBe(team.leo.id);
    expect(await run('Schema migration rollback', { skillIds: ['unknown'] })).toBe(team.leo.id);
    rt.skills.assign({ skillId: skill.id, mode: 'disabled', phase: 'implementation', projectId: project.id }, 'test');
    expect(await run('Schema migration rollback', { skillIds: [skill.id] })).toBe(team.leo.id);
  });

  it.each(['manual', 'preferred'] as const)('keeps the %s lead even when another agent matches the specialty', async (mode) => {
    const { rt, project, team } = await setup();
    const specialist = rt.agents.create({ name: 'Jett', roleKinds: ['developer'], role: 'Gameplay programmer, Unity developer', provider: 'antigravity' }, 't');
    const skill = rt.skills.create({ name: 'gameplay', description: '', body: 'Use the input system.', projectId: project.id, agentIds: [specialist.id] }, 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Unity gameplay controller', runPolicy: { skillIds: [skill.id] } }, 'u');
    rt.workItems.update(item.id, { allocation: { mode, leadAgentId: team.leo.id } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(implementation(rt, item.id).leadAgentId).toBe(team.leo.id);
  });

  it('falls back to the general developer when the matching specialist is unavailable', async () => {
    const { rt, project, team } = await setup();
    const specialist = rt.agents.create({ name: 'Jett', roleKinds: ['developer'], role: 'Gameplay programmer, Unity developer', provider: 'antigravity', active: false }, 't');
    const skill = rt.skills.create({ name: 'gameplay', description: '', body: 'Use the input system.', projectId: project.id, agentIds: [specialist.id] }, 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Unity gameplay controller', runPolicy: { skillIds: [skill.id] } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(implementation(rt, item.id).leadAgentId).toBe(team.leo.id);
  });

  it('respects project-specific specialist switches and restores matching after reactivation', async () => {
    const { rt, project, team } = await setup();
    const specialist = rt.agents.create({ name: 'Zed', role: 'Gameplay programmer, Unity developer', provider: 'antigravity', roleKinds: ['developer'] }, 't');
    const gameplay = rt.skills.create({ name: 'unity-gameplay', description: 'Unity gameplay controllers and input', body: 'Use the input system.', projectId: project.id }, 't');
    rt.skills.assign({ skillId: gameplay.id, agentId: specialist.id, mode: 'dynamic' }, 't');
    rt.agents.deactivateInProject(project.id, specialist.id, 'u');
    const disabled = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Unity gameplay controller', runPolicy: { skillIds: [gameplay.id] } }, 'u');
    await rt.orchestrator.start(disabled.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(implementation(rt, disabled.id).leadAgentId).toBe(team.leo.id);
    expect(rt.agents.get(specialist.id).active).toBe(true);

    rt.agents.activateInProject(project.id, [specialist.id], 'u');
    const enabled = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Unity gameplay controller', runPolicy: { skillIds: [gameplay.id] } }, 'u');
    await rt.orchestrator.start(enabled.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(implementation(rt, enabled.id).leadAgentId).toBe(specialist.id);
  });

  it('security fixes go to the project security agents first, the team when none can lead', async () => {
    const { rt, project, team } = await setup();
    const sid = rt.agents.create({ name: 'Sid', role: 'Security reviewer', provider: 'codex' }, 't');
    // Nobody is a security agent by the words of a role, in any language: only the Security page chooses them.
    for (const role of ['AppSec engineer', 'Dependency and vulnerability analyst', 'Biztonsági szakértő']) rt.agents.create({ name: role, role, provider: 'codex' }, 't');
    expect(rt.agents.securityAgents(project.id)).toEqual([]);
    rt.agents.setSecurityAgents(project.id, [sid.id], 'u');
    expect(rt.agents.securityAgents(project.id)).toEqual([sid.id]);

    // A chosen agent is turned on in the project; a removed one stays on there.
    rt.agents.deactivateInProject(project.id, team.cleo.id, 'u');
    expect(rt.agents.setSecurityAgents(project.id, [sid.id, team.cleo.id], 'u')).toEqual([sid.id, team.cleo.id]);
    expect(rt.agents.inactiveInProject(project.id).has(team.cleo.id)).toBe(false);

    const fix = rt.workItems.create({ projectId: project.id, type: 'bug', title: 'Upgrade lodash', source: 'security' }, 'u');
    await rt.orchestrator.start(fix.id, 'u');
    await rt.orchestrator.waitForIdle();
    const leads = (id: string) => rt.orchestrator.attempts(rt.orchestrator.latestRun(id)!.id).map((a) => a.leadAgentId).filter(Boolean);
    expect(leads(fix.id).length).toBeGreaterThan(0);
    for (const lead of leads(fix.id)) expect([sid.id, team.cleo.id]).toContain(lead);

    // The same work from a person goes by the rules; with no security agent a fix does too.
    const plain = rt.workItems.create({ projectId: project.id, type: 'bug', title: 'Upgrade lodash' }, 'u');
    await rt.orchestrator.start(plain.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(leads(plain.id)).toContain(team.leo.id);
    expect(rt.agents.setSecurityAgents(project.id, [], 'u')).toEqual([]);
    const unowned = rt.workItems.create({ projectId: project.id, type: 'bug', title: 'Upgrade express', source: 'security' }, 'u');
    await rt.orchestrator.start(unowned.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(leads(unowned.id)).toContain(team.leo.id);
  });

  // Role kinds are the agent's own structured field: a person's agent, in any language, carries what it does.
  it('lets a person\'s agent with the developer kind lead the code over one with the reviewer kind, whatever their roles say', async () => {
    const { rt, project, team } = await setup();
    rt.agents.update(team.leo.id, { active: false }, 'u');
    rt.agents.create({ name: 'Ada', role: 'Kódellenőr', provider: 'antigravity', roleKinds: ['reviewer'] }, 't');
    const developer = rt.agents.create({ name: 'Zed', role: 'Programadora backend', provider: 'antigravity', roleKinds: ['developer'] }, 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Build it' }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(implementation(rt, item.id).leadAgentId).toBe(developer.id);
  });

  it('never lets a brief\'s words match a role a person wrote: without a skill the fallback decides', async () => {
    const { rt, project, team } = await setup();
    rt.agents.update(team.leo.id, { active: false }, 'u');
    const ada = rt.agents.create({ name: 'Ada', role: 'Frontend developer', provider: 'antigravity', roleKinds: ['developer'] }, 't');
    rt.agents.create({ name: 'Zed', role: 'Backend developer', provider: 'antigravity', roleKinds: ['developer'] }, 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'We need a backend developer' }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(implementation(rt, item.id).leadAgentId).toBe(ada.id);
  });

  it('role kinds rank a lead: designers below an architect; a role a person wrote has none, in any language', () => {
    const design = PHASES.design.preferredRoles;
    expect(roleScore(design, ['architect'])).toBeGreaterThan(roleScore(design, ['designer']));
    expect(roleScore(design, ['frontend', 'developer'])).toBeGreaterThan(0);
    expect(roleScore(design, ['engineer'])).toBe(0);
    expect(roleScore(PHASES.diagnosis.preferredRoles, ['developer'])).toBeGreaterThan(roleScore(PHASES.diagnosis.preferredRoles, ['tester']));
    expect(roleScore(PHASES.investigation.preferredRoles, ['researcher'])).toBeGreaterThan(0);
    expect(roleScore(REVIEWER_ROLES, ['reviewer'])).toBeGreaterThan(roleScore(REVIEWER_ROLES, ['tester']));
    expect(roleScore(REVIEWER_ROLES, ['writer'])).toBe(0);
    expect(roleKinds('Debugger, tester, reviewer')).toEqual(['debugger', 'tester', 'reviewer']);
    // The general developers, who take generic work a task's words do not give to a specialist, are marked in the data.
    expect(roleKinds('Backend developer, developer')).toContain('generalist');
    expect(roleKinds('Laravel developer, backend developer, reviewer')).not.toContain('generalist');
    for (const role of ['Backend developer', 'Backend fejlesztő', 'Backend-Entwickler', 'Desarrollador backend', 'Technical writer']) expect(roleKinds(role), role).toEqual([]);
  });

  it('preferred uses the chosen lead when available and falls back to the rules when not', async () => {
    const { rt, project, team } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'pref' }, 'u');
    rt.workItems.update(item.id, { allocation: { mode: 'preferred', leadAgentId: team.cleo.id } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(implementation(rt, item.id)).toMatchObject({ leadAgentId: team.cleo.id, selection: expect.objectContaining({ lead: expect.objectContaining({ reason: 'preferred lead for this work item' }) }) });

    const second = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'pref 2' }, 'u');
    rt.workItems.update(second.id, { allocation: { mode: 'preferred', leadAgentId: team.cleo.id } }, 'u');
    rt.agents.update(team.cleo.id, { active: false }, 'u');
    await rt.orchestrator.start(second.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(implementation(rt, second.id).leadAgentId).toBe(team.leo.id);
  });

  // A preferred lead is the person's (or the hub's) choice for the whole item: no role word moves a step of it elsewhere.
  it('keeps the preferred lead on the documentation step too', async () => {
    const { rt, project, team } = await setup();
    editSmall(rt, { documentation: true });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'pref docs', preferredLeadAgentId: team.leo.id }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const attempts = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id);
    expect(attempts.find((a) => a.phase === 'implementation')!.leadAgentId).toBe(team.leo.id);
    expect(attempts.find((a) => a.phase === 'documentation')).toMatchObject({
      leadAgentId: team.leo.id,
      selection: expect.objectContaining({ lead: expect.objectContaining({ reason: 'preferred lead for this work item' }) }),
    });
  });

  it('manual fixes the lead and the reviewers, and never substitutes another lead', async () => {
    const { rt, project, team } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'manual' }, 'u');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: team.cleo.id, reviewerAgentIds: [team.nova.id] } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const a = implementation(rt, item.id);
    expect(a.leadAgentId).toBe(team.cleo.id);
    expect(a.reviewerAgentIds).toEqual([team.nova.id]);
    expect((a.selection.reviewers as Array<{ reason: string }>)[0]!.reason).toBe('reviewer chosen for this work item');
    expect(rt.workItems.get(item.id).state).toBe('done');

    const blocked = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'manual, lead away' }, 'u');
    rt.workItems.update(blocked.id, { allocation: { mode: 'manual', leadAgentId: team.cleo.id } }, 'u');
    rt.agents.update(team.cleo.id, { active: false }, 'u');
    await rt.orchestrator.start(blocked.id, 'u');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(blocked.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toContain('The lead chosen for this work item (Cleo) is not available');
  });

  it('a rate-limited manual lead waits for its provider instead of handing over', async () => {
    const script: ScriptFn = async (req) => (req.agent.name === 'Cleo' && req.role === 'lead' ? { ok: false, errorClass: 'rate_limited' } : writer(req));
    const { rt, project, team, backend } = await setup(script);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'manual rl' }, 'u');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: team.cleo.id } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.blockedReason).toMatch(/^Waiting for providers — codex/);
    expect(backend.calls.filter((c) => c.role === 'lead').map((c) => c.agent.name)).toEqual(['Cleo', 'Cleo', 'Cleo']);
  });

  it('validates edits: a reviewer is never the lead, manual needs a lead, versions are checked', async () => {
    const { rt, project, team } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Edit me' }, 'u');
    expect(() => rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: team.leo.id, reviewerAgentIds: [team.leo.id] } }, 'u')).toThrow(/cannot also be the lead/);
    expect(() => rt.workItems.update(item.id, { allocation: { mode: 'manual' } }, 'u')).toThrow(/Choose the lead/);
    const updated = rt.workItems.update(item.id, { title: 'Edited', description: 'New text', acceptance: ['works'], priority: 'high', approvalPhases: ['design'], expectedVersion: 1 }, 'u');
    expect(updated).toMatchObject({ title: 'Edited', description: 'New text', acceptance: ['works'], priority: 'high', approvalPhases: ['design'], version: 2 });
    expect(() => rt.workItems.update(item.id, { title: 'Stale', expectedVersion: 1 }, 'u')).toThrow(/changed meanwhile/);
    expect(rt.workItems.update(item.id, { allocation: { mode: 'auto', leadAgentId: team.leo.id } }, 'u')).toMatchObject({ allocationMode: 'auto', preferredLeadAgentId: null, manualReviewerIds: [] });
    expect(rt.workItems.createdBy(item.id)).toBe('u');
    expect(rt.events.readAfter({ after: 0, limit: 1000 }).filter((e) => e.type === 'work_item.updated')).toHaveLength(2);
  });
});
