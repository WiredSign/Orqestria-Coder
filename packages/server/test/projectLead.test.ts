import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { PROJECT_LEAD_MANDATE } from '../src/projectLeadContext.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectId: string;
let orion: string;
let other: string;
const input = (agentId: string | null, expectedRevision = 0) => ({ agentId, autonomy: 'autonomous' as const, instructions: 'Complete the agreed roadmap and prove the handoff.', expectedRevision });

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  orion = rt.agents.create({ name: 'Orion', role: 'Architect', persona: { primaryObjective: 'Orion' }, provider: 'codex' }, 't').id;
  other = rt.agents.create({ name: 'Maya', role: 'Reviewer', persona: { primaryObjective: 'Maya' }, provider: 'codex' }, 't').id;
});

afterEach(() => { rt.close(); cleanup(dir); });

describe('project lead policy', () => {
  it('only suggests Orion for an unconfigured project and makes no read-side writes or model calls', () => {
    const before = rt.events.lastId();
    const settings = rt.projects.get(projectId).settings;
    const run = vi.spyOn(rt.db, 'prepare');
    const result = rt.projectLead.get(projectId);
    expect(result).toMatchObject({ configured: false, available: false, defaultAgentId: orion, policy: { agentId: null, autonomy: 'autonomous', revision: 0 } });
    expect(result.defaultInstructions.length).toBeGreaterThan(50);
    expect(run.mock.calls.every(([sql]) => !/^(INSERT|UPDATE|DELETE)/.test(sql.trim()))).toBe(true);
    expect(rt.events.lastId()).toBe(before);
    expect(rt.projects.get(projectId).settings).toEqual(settings);
  });

  it('persists one owner, changes and disables it with a revision fence and one event per change', () => {
    expect(rt.projectLead.update(projectId, input(orion), 't')).toMatchObject({ configured: true, available: true, policy: { agentId: orion, revision: 1 } });
    expect(() => rt.projectLead.update(projectId, input(other), 'stale')).toThrow(expect.objectContaining({ code: 'version_conflict' }));
    expect(rt.projectLead.update(projectId, input(other, 1), 't').policy).toMatchObject({ agentId: other, revision: 2 });
    expect(rt.projectLead.update(projectId, input(null, 2), 't')).toMatchObject({ available: false, policy: { agentId: null, revision: 3 } });
    const events = rt.events.readAfter({ projectId }).filter((e) => e.type === 'project.lead_changed');
    expect(events).toHaveLength(3);
    expect(events[1]?.payload).toMatchObject({ previousRevision: 1, revision: 2, previous: { agentId: orion }, policy: { agentId: other } });
    rt.close();
    rt = makeRuntime(dir);
    expect(rt.projectLead.get(projectId)).toMatchObject({ configured: true, available: false, policy: { agentId: null, revision: 3 } });
  });

  it('does not write or emit on an unchanged save', () => {
    rt.projectLead.update(projectId, input(orion), 't');
    const before = rt.events.lastId();
    expect(rt.projectLead.update(projectId, input(orion, 1), 't').policy.revision).toBe(1);
    expect(rt.events.lastId()).toBe(before);
  });

  it('stores allowances beside the mandate without a revision bump, and one event per change', () => {
    rt.projectLead.update(projectId, input(orion), 't');
    const before = rt.events.lastId();
    const state = rt.projectLead.update(projectId, { ...input(orion, 1), allowances: ['lead_swap_in_team', 'worktree_cleanup'] }, 't');
    expect(state.policy).toMatchObject({ revision: 1, allowances: ['lead_swap_in_team', 'worktree_cleanup'] });
    const events = rt.events.readAfter({ after: before, projectId });
    expect(events.map((e) => e.type)).toEqual(['project.lead_allowances_changed']);
    expect(events[0]!.payload).toMatchObject({ previous: [], allowances: ['lead_swap_in_team', 'worktree_cleanup'], revision: 1 });
    expect(rt.projectLead.update(projectId, { ...input(orion, 1), allowances: ['worktree_cleanup', 'lead_swap_in_team'] }, 't').policy.revision).toBe(1);
    expect(rt.events.lastId()).toBe(events[0]!.id);
    expect(rt.projectLead.update(projectId, { ...input(other, 1), allowances: ['worktree_cleanup'] }, 't').policy).toMatchObject({ agentId: other, revision: 2, allowances: ['worktree_cleanup'] });
  });

  it('reads a policy saved before allowances existed as having none, and rejects unknown ids', () => {
    rt.projectLead.update(projectId, input(orion), 't');
    const settings = rt.projects.get(projectId).settings as { projectLead: Record<string, unknown> };
    delete settings.projectLead.allowances;
    rt.db.prepare('UPDATE projects SET settings = ? WHERE id = ?').run(JSON.stringify(settings), projectId);
    expect(rt.projectLead.get(projectId).policy.allowances).toEqual([]);
    const before = rt.events.lastId();
    expect(rt.projectLead.update(projectId, { ...input(orion, 1), allowances: [] }, 't').policy.revision).toBe(1);
    expect(rt.events.lastId()).toBe(before);
    expect(() => rt.projectLead.update(projectId, { ...input(orion, 1), allowances: ['pay_anything' as never] }, 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    expect(() => rt.projectLead.update(projectId, { ...input(orion, 1), allowances: ['worktree_cleanup', 'worktree_cleanup'] }, 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
  });

  it('rejects missing, globally inactive and project-inactive owners without activating them', () => {
    expect(() => rt.projectLead.update(projectId, input('missing'), 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    rt.agents.deactivateInProject(projectId, orion, 't');
    expect(() => rt.projectLead.update(projectId, input(orion), 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    rt.agents.update(other, { active: false }, 't');
    expect(() => rt.projectLead.update(projectId, input(other), 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    expect(rt.projectLead.get(projectId).configured).toBe(false);
    expect(rt.agents.inactiveInProject(projectId).has(orion)).toBe(true);
  });

  it('revokes a disabled owner atomically and does not resurrect it on reactivation', () => {
    rt.projectLead.update(projectId, input(orion), 't');
    rt.agents.deactivateInProject(projectId, orion, 't');
    expect(rt.projectLead.get(projectId)).toMatchObject({ available: false, policy: { agentId: null, revision: 2 } });
    rt.agents.activateInProject(projectId, [orion], 't');
    expect(rt.projectLead.get(projectId).policy.agentId).toBeNull();
    rt.projectLead.update(projectId, input(orion, 2), 't');
    rt.agents.update(orion, { active: false }, 't');
    expect(rt.projectLead.get(projectId)).toMatchObject({ available: false, defaultAgentId: null, policy: { agentId: null, revision: 4 } });
    rt.agents.update(orion, { active: true }, 't');
    expect(rt.projectLead.get(projectId).policy.agentId).toBeNull();
  });

  it('revokes an owner turned off through generic team settings and preserves other projects', async () => {
    const second = await rt.projects.register({ repoPath: await makeRepo(dir, 'second') }, 't');
    rt.projectLead.update(projectId, input(orion), 't');
    rt.projectLead.update(second.id, input(other), 't');
    rt.projects.update(projectId, { settings: { inactiveAgentIds: [orion] } }, 't');
    expect(rt.projectLead.get(projectId).policy).toMatchObject({ agentId: null, revision: 2 });
    expect(rt.projectLead.get(second.id).policy).toMatchObject({ agentId: other, revision: 1 });
  });

  it('preserves policy through ordinary settings updates and refuses raw policy replacement', async () => {
    rt.projectLead.update(projectId, input(orion), 't');
    rt.projects.update(projectId, { settings: { keep: 42 } }, 't');
    expect(rt.projectLead.get(projectId).policy.agentId).toBe(orion);
    expect(rt.projects.get(projectId).settings.keep).toBe(42);
    const same = rt.projects.get(projectId).settings;
    expect(() => rt.projects.update(projectId, { settings: { ...same, another: true } }, 't')).not.toThrow();
    expect(() => rt.projects.update(projectId, { settings: { projectLead: { agentId: other } } }, 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    await expect(rt.projects.register({ repoPath: await makeRepo(dir, 'another'), settings: { projectLead: input(orion) } }, 't')).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('validates policy values even for direct service calls', () => {
    expect(() => rt.projectLead.update(projectId, { ...input(orion), instructions: 'x'.repeat(16_001) }, 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    expect(() => rt.projectLead.update(projectId, { ...input(orion), expectedRevision: -1 }, 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
    expect(() => rt.projectLead.update(projectId, { ...input(orion), autonomy: 'invalid' as never }, 't')).toThrow(expect.objectContaining({ code: 'validation_error' }));
  });

  it('reminds any project lead about design consistency, UX principles, anti-slop quality, clean code, differential parity harnesses, showcase READMEs and specialist delegation', () => {
    expect(PROJECT_LEAD_MANDATE).toContain('design consistency, UX principles, anti-slop quality');
    expect(PROJECT_LEAD_MANDATE).toContain('clean, idiomatic engineering');
    expect(PROJECT_LEAD_MANDATE).toContain('differential');
    expect(PROJECT_LEAD_MANDATE).toContain('showcase README');
    expect(PROJECT_LEAD_MANDATE).toContain('specialists');
    expect(m.srv_project_lead_default_instructions({}, { locale: 'en' })).toContain('design consistency, UX principles, avoiding AI slop, and clean, idiomatic code');
    expect(m.srv_project_lead_default_instructions({}, { locale: 'en' })).toContain('differential');
    expect(m.srv_project_lead_default_instructions({}, { locale: 'hu' })).toContain('designkonzisztenciára, a UX-elvek betartására, az AI-slop kerülésére és a letisztult, elegáns programozási megoldásokra');
    expect(m.srv_project_lead_default_instructions({}, { locale: 'hu' })).toContain('differenciális');
    expect(m.srv_project_lead_default_instructions({}, { locale: 'de' })).toContain('Designkonsistenz, UX-Prinzipien, das Vermeiden von KI-Slop sowie saubere, elegante Programmierlösungen');
    expect(m.srv_project_lead_default_instructions({}, { locale: 'de' })).toContain('differenzielle');
  });
});
