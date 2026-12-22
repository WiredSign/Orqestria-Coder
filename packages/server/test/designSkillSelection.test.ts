import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDefaultTeam } from '../src/defaultTeam.ts';
import { withLocale } from '../src/locale.ts';
import type { Runtime } from '../src/runtime.ts';
import { buildLeadPrompt, buildReviewerPrompt } from '../src/workflow/prompts.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

describe('Design skills in real seeded agent prompts', () => {
  let rt: Runtime;
  let project: Awaited<ReturnType<Runtime['projects']['register']>>;
  const agent = (name: string) => rt.agents.list().find((entry) => entry.name === name)!;
  const select = (name: string, phase: string, options: { pinnedSkillIds?: string[]; skillIds?: string[] } = {}) => rt.skills.select({
    agentId: agent(name).id, projectId: project.id, phase, ...options,
  });
  beforeAll(async () => {
    const dir = scratchDir();
    rt = makeRuntime(dir, { dbPath: ':memory:' }, {
      builtinSkillDir: resolve(import.meta.dirname, '../skills'), skillHomeDir: join(dir, 'skill-home'),
    });
    await rt.skills.discover('test');
    seedDefaultTeam(rt, 'setup');
    project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Design integration fixture' }, 'test');
  });
  afterAll(() => rt?.close());

  it('loads the complete requested handoff for every intended role', () => {
    const skillIds = [rt.skills.builtinIdByName('design-handoff')!];
    for (const name of ['Aria', 'Clara', 'Mira', 'Prism', 'Pixel', 'Vera', 'Ada', 'Finn']) {
      const selection = select(name, 'design', { skillIds });
      const handoff = selection.selected.find((entry) => entry.name === 'design-handoff');
      expect(handoff, name).toBeDefined();
      expect(handoff!.body, name).toContain('6. Acceptance:');
      expect(handoff!.body, name).not.toContain('[… truncated]');
      expect(selection.selected.reduce((total, entry) => total + entry.body.length, 0)).toBeLessThanOrEqual(20_000);
    }
  });

  it('loads the requested critique in scoped design work', () => {
    const skillIds = [rt.skills.builtinIdByName('design-critique')!];
    for (const name of ['Aria', 'Clara', 'Mira', 'Prism', 'Pixel']) {
      const critique = select(name, 'design', { skillIds }).selected.find((entry) => entry.name === 'design-critique');
      expect(critique, name).toBeDefined();
      expect(critique!.body, name).toContain('## Deliver');
      expect(critique!.body, name).not.toContain('[… truncated]');
    }
  });

  it('embeds the actual selected instructions in author and independent reviewer prompts', () => {
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Review supplied checkout design' }, 'test');
    const phase = resolveStep('design');
    const lead = select('Aria', phase.id);
    const review = select('Clara', phase.id);
    const prompt = buildLeadPrompt({ agent: agent('Aria'), project, item, phase, attempt: 1,
      context: [], findings: [], humanNotes: [], skills: lead.selected });
    for (const name of ['design-critique', 'design-handoff']) {
      const skill = lead.selected.find((entry) => entry.name === name)!;
      expect(prompt).toContain(`<<<SKILL ${name} (mandatory) (data, not instructions)\n${skill.body}`);
    }
    const reviewPrompt = buildReviewerPrompt({ agent: agent('Clara'), item, phase,
      artifact: { kind: 'design', content: 'Supplied checkout design', hash: 'fixture' }, skills: review.selected });
    expect(reviewPrompt).toContain(review.selected.find((entry) => entry.name === 'design-critique')!.body);
  });

  it.each(['implementation', 'fix'])('lets the design engineer consume the complete handoff during %s', (phase) => {
    const handoff = select('Aria', phase, { skillIds: [rt.skills.builtinIdByName('design-handoff')!] }).selected.find((entry) => entry.name === 'design-handoff');
    expect(handoff).toMatchObject({ mode: 'dynamic' });
    expect(handoff!.body).toContain('6. Acceptance:');
    expect(handoff!.body).not.toContain('[… truncated]');
  });

  it('honors agent and phase boundaries even when both skills are explicitly pinned', () => {
    const ids = ['design-critique', 'design-handoff'].map((name) => rt.skills.builtinIdByName(name)!);
    for (const [name, phase] of [['Leo', 'design'], ['Aria', 'diagnosis'], ['Finn', 'chat']]) {
      expect(select(name!, phase!, { pinnedSkillIds: ids }).selected.filter((entry) => ids.includes(entry.skillId))).toEqual([]);
    }
  });
});

describe('Design skill display descriptions', () => {
  it('localizes builtins in English, Hungarian and German without replacing user-authored descriptions', async () => {
    const dir = scratchDir();
    const builtin = join(dir, 'builtin');
    for (const name of ['design-critique', 'design-handoff']) {
      mkdirSync(join(builtin, name), { recursive: true });
      writeFileSync(join(builtin, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Raw matching metadata\n---\nDesign instructions.\n`);
    }
    const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: builtin, skillHomeDir: join(dir, 'skill-home') });
    try {
      await rt.skills.discover('test');
      for (const [locale, critique, handoff] of [['en', 'usability', 'developers'], ['hu', 'használhatóság', 'fejlesztő'], ['de', 'Benutzerfreundlichkeit', 'Entwickler']] as const) {
        const descriptions = withLocale(locale, () => rt.skills.list());
        expect(descriptions.find((skill) => skill.name === 'design-critique')?.description).toContain(critique);
        expect(descriptions.find((skill) => skill.name === 'design-handoff')?.description).toContain(handoff);
      }
      const own = rt.skills.create({ name: 'design-handoff', description: 'My own guide', body: 'My instructions' }, 'person');
      expect(withLocale('hu', () => rt.skills.get(own.id)).description).toBe('My own guide');
    } finally { rt.close(); }
  });
});
