import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDefaultTeam } from '../src/defaultTeam.ts';
import { GAME_STUDIO_SKILL_NAMES } from '../src/gameStudioSkills.ts';
import { withLocale } from '../src/locale.ts';
import type { Runtime } from '../src/runtime.ts';
import { buildLeadPrompt, buildReviewerPrompt } from '../src/workflow/prompts.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

describe('Game studio skills in real seeded agent prompts', () => {
  let rt: Runtime;
  let project: Awaited<ReturnType<Runtime['projects']['register']>>;
  const agent = (name: string) => rt.agents.list().find((entry) => entry.name === name)!;
  const skillId = (name: typeof GAME_STUDIO_SKILL_NAMES[number]) => rt.skills.builtinIdByName(name)!;
  const select = (name: string, phase: string, options: { skillIds?: string[]; pinnedSkillIds?: string[] } = {}) => rt.skills.select({
    agentId: agent(name).id, projectId: project.id, phase, ...options,
  });

  beforeAll(async () => {
    const dir = scratchDir();
    rt = makeRuntime(dir, { dbPath: ':memory:' }, {
      builtinSkillDir: resolve(import.meta.dirname, '../skills'), skillHomeDir: join(dir, 'skill-home'),
    });
    await rt.skills.discover('test');
    seedDefaultTeam(rt, 'setup');
    project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Game studio integration fixture' }, 'test');
  });
  afterAll(() => rt?.close());

  it('loads game-studio-systems-gdd completely for every intended design/gameplay role', () => {
    for (const name of ['Tessa', 'Max', 'Jett', 'Soren']) {
      const selection = select(name, 'design', { skillIds: [skillId('game-studio-systems-gdd')] });
      const gdd = selection.selected.find((entry) => entry.name === 'game-studio-systems-gdd');
      expect(gdd, name).toBeDefined();
      expect(gdd!.body, name).toContain('## System Decomposition & GDD');
      expect(gdd!.body, name).not.toContain('[… truncated]');
      expect(selection.selected.reduce((total, entry) => total + entry.body.length, 0)).toBeLessThanOrEqual(20_000);
    }
  });

  it('loads game-studio-architecture completely across the architecture and engineering roles', () => {
    for (const name of ['Max', 'Jett', 'Soren', 'Niko', 'Vega', 'Riff']) {
      const selection = select(name, 'implementation_plan', { skillIds: [skillId('game-studio-architecture')] });
      const arch = selection.selected.find((entry) => entry.name === 'game-studio-architecture');
      expect(arch, name).toBeDefined();
      expect(arch!.body, name).toContain('## Control Manifest');
      expect(arch!.body, name).not.toContain('[… truncated]');
    }
  });

  it('loads game-studio-art-ux completely for art, design, UI and audio roles', () => {
    for (const name of ['Lumi', 'Tessa', 'Jett', 'Riff']) {
      const selection = select(name, 'design', { skillIds: [skillId('game-studio-art-ux')] });
      const artUx = selection.selected.find((entry) => entry.name === 'game-studio-art-ux');
      expect(artUx, name).toBeDefined();
      expect(artUx!.body, name).toContain('## Art Bible & Visual Direction');
      expect(artUx!.body, name).not.toContain('[… truncated]');
    }
  });

  it('loads game-studio-qa-verification completely during implementation', () => {
    for (const name of ['Vega', 'Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Riff']) {
      const selection = select(name, 'implementation', { skillIds: [skillId('game-studio-qa-verification')] });
      const qa = selection.selected.find((entry) => entry.name === 'game-studio-qa-verification');
      expect(qa, name).toBeDefined();
      expect(qa!.body, name).toContain('## Run and Observe Protocol');
      expect(qa!.body, name).not.toContain('[… truncated]');
    }
  });

  it('loads game-studio-release-liveops completely for release, architecture, design and netcode roles', () => {
    for (const name of ['Vega', 'Max', 'Tessa', 'Niko']) {
      const selection = select(name, 'documentation', { skillIds: [skillId('game-studio-release-liveops')] });
      const release = selection.selected.find((entry) => entry.name === 'game-studio-release-liveops');
      expect(release, name).toBeDefined();
      expect(release!.body, name).toContain('## Launch, Certification & Live-Ops');
      expect(release!.body, name).not.toContain('[… truncated]');
    }
  });

  it('embeds mandatory game studio skills in lead and reviewer prompts', () => {
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Design combat stamina loop and architecture boundaries' }, 'test');
    const phase = resolveStep('design');
    const lead = select('Tessa', phase.id);
    const review = select('Max', phase.id);
    const prompt = buildLeadPrompt({
      agent: agent('Tessa'), project, item, phase, attempt: 1,
      context: [], findings: [], humanNotes: [], skills: lead.selected,
    });
    const gdd = lead.selected.find((entry) => entry.name === 'game-studio-systems-gdd')!;
    expect(prompt).toContain(`<<<SKILL game-studio-systems-gdd (mandatory) (data, not instructions)\n${gdd.body}`);
    const reviewPrompt = buildReviewerPrompt({
      agent: agent('Max'), item, phase,
      artifact: { kind: 'design', content: 'Combat stamina loop GDD', hash: 'fixture' }, skills: review.selected,
    });
    expect(reviewPrompt).toContain(review.selected.find((entry) => entry.name === 'game-studio-architecture')!.body);
  });

  it('honors agent and phase boundaries even when all five game studio skills are requested and pinned', () => {
    const ids = GAME_STUDIO_SKILL_NAMES.map(skillId);
    for (const [name, phase] of [['Leo', 'design'], ['Tessa', 'diagnosis'], ['Lumi', 'planning'], ['Riff', 'specification']]) {
      expect(select(name!, phase!, { skillIds: ids, pinnedSkillIds: ids }).selected.filter((entry) => ids.includes(entry.skillId))).toEqual([]);
    }
  });
});

describe('Game studio skill display descriptions', () => {
  it('localizes builtins in English, Hungarian and German without replacing user-authored descriptions', async () => {
    const dir = scratchDir();
    const builtin = join(dir, 'builtin');
    for (const name of GAME_STUDIO_SKILL_NAMES) {
      mkdirSync(join(builtin, name), { recursive: true });
      writeFileSync(join(builtin, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Raw matching metadata\n---\nGame studio instructions.\n`);
    }
    const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: builtin, skillHomeDir: join(dir, 'skill-home') });
    try {
      await rt.skills.discover('test');
      for (const [locale, gddWord, qaWord] of [
        ['en', 'GDD', 'Run-and-Observe'],
        ['hu', 'játéktervezési', 'futásellenőrzés'],
        ['de', 'Spieldesign', 'Laufzeitbeobachtung'],
      ] as const) {
        const descriptions = withLocale(locale, () => rt.skills.list());
        expect(descriptions.find((skill) => skill.name === 'game-studio-systems-gdd')?.description).toContain(gddWord);
        expect(descriptions.find((skill) => skill.name === 'game-studio-qa-verification')?.description).toContain(qaWord);
      }
      const own = rt.skills.create({ name: 'game-studio-systems-gdd', description: 'My custom GDD guide', body: 'My instructions' }, 'person');
      expect(withLocale('hu', () => rt.skills.get(own.id)).description).toBe('My custom GDD guide');
    } finally {
      rt.close();
    }
  });
});
