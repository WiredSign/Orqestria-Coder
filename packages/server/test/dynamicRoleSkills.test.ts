import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDefaultTeam } from '../src/defaultTeam.ts';
import type { Runtime } from '../src/runtime.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

/** A Dynamic run does the work of the classic steps, so the methods a teammate's role holds for them reach it. */
describe('role methods in a Dynamic run', () => {
  let rt: Runtime;
  let project: Awaited<ReturnType<Runtime['projects']['register']>>;
  const agent = (name: string) => rt.agents.list().find((entry) => entry.name === name)!;
  const loaded = (name: string, seat?: 'lead' | 'reviewer') => {
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Fixture work' }, 'test');
    return rt.orchestrator.selectSkills(agent(name), resolveStep('dynamic'), project, item, [], seat).selected;
  };
  const full = (selected: ReturnType<typeof loaded>, skill: string) => {
    const entry = selected.find((s) => s.name === skill);
    return Boolean(entry?.body && !entry.truncated);
  };

  beforeAll(async () => {
    const dir = scratchDir();
    rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: resolve(import.meta.dirname, '../skills'), skillHomeDir: join(dir, 'skill-home') });
    await rt.skills.discover('test');
    seedDefaultTeam(rt, 'setup');
    project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Dynamic methods fixture' }, 'test');
  });
  afterAll(() => rt?.close());

  it.each([
    ['Aria', ['anti-slop', 'design-critique', 'frontend-design']],
    ['Leo', ['secure-coding', 'backend-implementation']],
    ['Lexa', ['primary-legal-source-verification', 'product-based-legal-drafting']],
  ])('gives %s its role methods in full', (name, skills) => {
    const selected = loaded(name);
    for (const skill of skills) expect(full(selected, skill), `${name} ${skill}`).toBe(true);
  });

  it('gives the builder ponytail and a reviewer ponytail-review', () => {
    const lead = loaded('Leo', 'lead').map((s) => s.name);
    const reviewer = loaded('Atlas', 'reviewer').map((s) => s.name);
    expect(lead).toContain('ponytail');
    expect(lead).not.toContain('ponytail-review');
    expect(reviewer).toContain('ponytail-review');
    expect(reviewer).not.toContain('ponytail');
  });

  it('keeps a method a person turned off for one of the steps it covers off', () => {
    const skillId = rt.skills.builtinIdByName('secure-coding')!;
    rt.skills.assign({ skillId, agentId: agent('Leo').id, phase: 'fix', mode: 'disabled' }, 'test');
    expect(loaded('Leo').map((s) => s.name)).not.toContain('secure-coding');
  });
});
