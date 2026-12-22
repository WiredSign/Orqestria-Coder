import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BUSINESS_FOUNDATIONS_AGENTS, BUSINESS_FOUNDATIONS_PHASES, BUSINESS_FOUNDATIONS_POINTER, BUSINESS_FOUNDATIONS_SKILL, STARTER_FOUNDATIONS_AGENTS } from '../src/businessFoundations.ts';
import { DEFAULT_TEAM, seedDefaultTeam } from '../src/defaultTeam.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { TOTAL_CHARS } from '../src/skills.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { buildLeadPrompt } from '../src/workflow/prompts.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const SHIPPED = resolve(dirname(fileURLToPath(import.meta.url)), '../skills');
const paths: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) { await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); }
  for (const path of paths.splice(0)) cleanup(path);
});

async function setup(seed = true, scan = true) {
  const dir = scratchDir(); paths.push(dir);
  const backend = new ScriptedBackend({ script: (request) => ({ answer: request.role === 'reviewer'
    ? JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) : '# Foundation comparison\n\nCompare the business workflow.' }) });
  const rt = makeRuntime(dir, {}, { backend, builtinSkillDir: SHIPPED, skillHomeDir: join(dir, 'skill-home') });
  runtimes.push(rt);
  if (scan) await rt.skills.discover('test');
  if (seed) seedDefaultTeam(rt, 'setup');
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Foundation fixture' }, 'test');
  const agent = (name: string) => rt.agents.list().find((value) => value.name === name)!;
  const skillId = () => rt.skills.builtinIdByName(BUSINESS_FOUNDATIONS_SKILL)!;
  const select = (agentId: string, phase = 'chat', pinnedSkillIds: string[] = []) => rt.skills.select({ agentId, phase, projectId: project.id,
    pinnedSkillIds });
  return { rt, backend, project, agent, skillId, select };
}

/** A default member as an earlier version made it: its name and portrait, which is its built-in identity; the rest is the person's. */
const shipped = (name: string) => ({ name, avatarUrl: DEFAULT_TEAM.find((member) => member.name === name)!.avatarUrl });

function expectGuide(prompt: string) {
  for (const locale of ['en', 'hu', 'de']) expect(prompt).toContain(`https://orqestria.com/${locale}/catalog/collections`);
  expect(prompt).toContain('not a safety audit');
  expect(prompt).toContain('license');
  expect(prompt).toContain('migration');
  expect(prompt).toContain('catalog_repository_search');
  expect(prompt).toContain('catalog_repository_get');
  expect(prompt).toContain('generator');
}

describe('Business project foundations in the actual agent context', () => {
  it('ships the dated 65-repository reference with resolvable public routes and official evidence', () => {
    const reference = JSON.parse(readFileSync(join(SHIPPED, BUSINESS_FOUNDATIONS_SKILL, 'references/repositories.json'), 'utf8')) as {
      researchedAt: string; scope: string; categories: Record<string, Record<string, string>>;
      repositories: Array<{ id: string; repoUrl: string; categories: string[]; catalogUrls: Record<string, string>; sources: string[]; limitations: string }>;
    };
    expect(reference.researchedAt).toBe('2026-10-25');
    expect(reference.scope).toContain('no deployment, security audit or legal opinion');
    expect(reference.repositories).toHaveLength(65);
    expect(new Set(reference.repositories.map((repo) => repo.id)).size).toBe(65);
    expect(Object.keys(reference.categories)).toHaveLength(16);
    for (const repo of reference.repositories) {
      expect(repo.repoUrl).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+$/);
      expect(repo.sources).toContain(repo.repoUrl);
      expect(repo.limitations.length).toBeGreaterThan(20);
      for (const locale of ['en', 'hu', 'de']) {
        expect(repo.catalogUrls[locale]).toBe(`https://orqestria.com/${locale}/catalog/repositories/${repo.id}`);
        for (const category of repo.categories) expect(reference.categories[category]?.[locale]).toBe(`https://orqestria.com/${locale}/catalog/collections/${category}`);
      }
    }
  });

  it('gives the complete bounded guide to all business and application planners in chat and decision phases, without leaking it to other agents', async () => {
    const { rt, project, agent, skillId, select } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Choose a business software foundation' }, 'test');
    expect(rt.skills.get(skillId())).toMatchObject({ usable: true, agentScope: 'assigned' });
    expect(BUSINESS_FOUNDATIONS_AGENTS).toHaveLength(27);
    for (const name of BUSINESS_FOUNDATIONS_AGENTS) {
      const member = agent(name);
      for (const phase of BUSINESS_FOUNDATIONS_PHASES) {
        const selection = select(member.id, phase);
        const guide = selection.selected.find((skill) => skill.skillId === skillId());
        expect(guide, `${name} in ${phase}`).toBeDefined();
        expectGuide(guide!.body);
        expect(guide!.body).toContain('Support files root:');
        expect(guide!.body).toContain('business-project-foundations');
        expect(guide!.body).toContain('never fabricate a completed test or audit');
        expect(guide!.body.length).toBeLessThan(4_500);
        expect(selection.selected.reduce((total, skill) => total + skill.body.length, 0)).toBeLessThanOrEqual(TOTAL_CHARS);
        if (phase !== 'chat') expectGuide(buildLeadPrompt({ agent: member, project, item, phase: resolveStep(phase), attempt: 1,
          context: [], findings: [], humanNotes: [], skills: selection.selected }));
      }
    }
    expect(select(agent('Aria').id, 'chat', [skillId()]).selected.some((skill) => skill.skillId === skillId())).toBe(false);
    expect(select(agent('Orion').id, 'implementation').selected.some((skill) => skill.skillId === skillId())).toBe(false);
  });

  it('keeps explicit pins first and counts truncation notices inside the total budget', async () => {
    const { rt, project, agent, skillId, select } = await setup();
    const pins = [1, 2, 3].map((number) => rt.skills.create({ name: `Personal foundation ${number}`, description: 'Personal context',
      body: 'Person-authored context. '.repeat(600), projectId: project.id }, 'person').id);
    const selected = select(agent('Orion').id, 'chat', pins).selected;
    expect(selected.slice(0, 3).map((skill) => skill.skillId)).toEqual(pins);
    expect(selected.find((skill) => skill.skillId === skillId())).toMatchObject({ body: '', truncated: true });
    expect(selected.slice(0, 3).every((skill) => skill.body.endsWith('[… truncated]'))).toBe(true);
    expect(selected.reduce((total, skill) => total + skill.body.length, 0)).toBe(TOTAL_CHARS);
  });

  it('includes the guide in real chat and workflow execution requests after the existing-team upgrade, without changing profiles', async () => {
    const { rt, backend, project, agent } = await setup(false);
    const before = BUSINESS_FOUNDATIONS_AGENTS.map((name) => rt.agents.create({ ...shipped(name), role: 'Business analyst, architect and planner', provider: 'claude-code',
      persona: { expertise: `My ${name} expertise`, mustNotDo: 'Do not replace my business decisions' } }, 'person'));
    rt.skills.runOnce('team.defaultSkillRulesUpgraded', () => undefined);
    rt.skills.runOnce('team.unitySpecialistSkills20261024', () => undefined);
    expect(upgradeTeamSkillRules(rt, 'system')).toHaveLength(BUSINESS_FOUNDATIONS_AGENTS.length);
    expect(before.map((member) => rt.agents.get(member.id))).toEqual(before);
    for (const name of BUSINESS_FOUNDATIONS_AGENTS) {
      await rt.chat.send(project.id, { agentId: agent(name).id, message: 'Help choose a foundation for our business software' }, 'test');
      await rt.chat.idle();
      expectGuide(backend.calls.at(-1)!.prompt);
    }
    rt.agents.create({ name: 'Reviewer A', role: 'Analyst and reviewer', provider: 'codex' }, 'test');
    rt.agents.create({ name: 'Reviewer B', role: 'Analyst and reviewer', provider: 'antigravity' }, 'test');
    const workflow = rt.workflows.create({ fromKey: 'task' }, 'test');
    rt.workflows.save(workflow.key, { ...workflow, steps: [{ type: 'specification' }] }, workflow.version, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Choose a foundation', description: 'Compare extending a CRM with a custom build for our service company, with customer records and quotation workflows.', acceptance: ['Explain fit, migration and operating costs'], template: workflow.key, preferredLeadAgentId: agent('Orion').id }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const call = backend.calls.find((request) => request.phase === 'specification' && request.role === 'lead');
    expect(call, rt.orchestrator.latestRun(item.id)?.blockedReason ?? undefined).toBeDefined();
    expectGuide(call!.prompt);
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
  // 27 real chat turns plus a Git-backed workflow: bounded for the shared two-worker CI runner.
  }, 60_000);

  it('preserves disabled, removed, phase-customized and renamed existing agents', async () => {
    const { rt, skillId, select } = await setup(false);
    const create = (name: string) => rt.agents.create({ ...shipped(name), role: 'Planner', provider: 'claude-code' }, 'test');
    const disabled = create('Axel'), removed = create('Focus'), customized = create('Radar'), renamed = create('Inno');
    rt.skills.assign({ skillId: skillId(), agentId: disabled.id, mode: 'disabled' }, 'person');
    const rule = rt.skills.assign({ skillId: skillId(), agentId: removed.id, mode: 'mandatory' }, 'person');
    rt.skills.unassign(rule.id, 'person');
    const custom = rt.skills.assign({ skillId: skillId(), agentId: customized.id, mode: 'dynamic', phase: 'investigation' }, 'person');
    rt.agents.update(renamed.id, { name: 'My innovation planner' }, 'person');
    upgradeTeamSkillRules(rt, 'system');
    expect(rt.skills.assignments({ agentId: disabled.id })).toEqual([expect.objectContaining({ mode: 'disabled' })]);
    expect(select(disabled.id, 'chat', [skillId()]).selected.some((skill) => skill.skillId === skillId())).toBe(false);
    expect(rt.skills.assignments({ agentId: removed.id })).toEqual([]);
    expect(rt.skills.assignments({ agentId: customized.id })).toEqual([custom]);
    expect(rt.skills.assignments({ agentId: renamed.id })).toEqual([]);
  });

  it('upgrades application specialists after the earlier migration while preserving every explicit skill choice', async () => {
    const { rt, skillId, select } = await setup(false);
    for (const key of ['team.defaultSkillRulesUpgraded', 'team.unitySpecialistSkills20261024', 'team.businessProjectFoundations20261025']) {
      rt.skills.runOnce(key, () => undefined);
    }
    const create = (name: string) => rt.agents.create({ ...shipped(name), role: 'My existing platform role', provider: 'codex' }, 'person');
    const disabled = create('Finn'), removed = create('Dex'), customized = create('Lara'), renamed = create('Leo'), added = create('Otto');
    rt.skills.assign({ skillId: skillId(), agentId: disabled.id, mode: 'disabled' }, 'person');
    const prior = rt.skills.assign({ skillId: skillId(), agentId: removed.id, mode: 'mandatory' }, 'person');
    rt.skills.unassign(prior.id, 'person');
    const custom = rt.skills.assign({ skillId: skillId(), agentId: customized.id, mode: 'dynamic', phase: 'investigation' }, 'person');
    rt.agents.update(renamed.id, { name: 'My backend engineer' }, 'person');
    const before = rt.agents.list();
    expect(STARTER_FOUNDATIONS_AGENTS).toEqual(expect.arrayContaining(['Finn', 'Mira', 'Dex', 'Lara', 'Elara', 'Vera', 'Otto']));
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([{ agent: 'Otto', skill: BUSINESS_FOUNDATIONS_SKILL, change: 'added' }]);
    expect(rt.agents.list()).toEqual(before);
    expect(rt.skills.assignments({ agentId: disabled.id })).toEqual([expect.objectContaining({ mode: 'disabled' })]);
    expect(rt.skills.assignments({ agentId: removed.id })).toEqual([]);
    expect(rt.skills.assignments({ agentId: customized.id })).toEqual([custom]);
    expect(rt.skills.assignments({ agentId: renamed.id })).toEqual([]);
    for (const phase of BUSINESS_FOUNDATIONS_PHASES) {
      expectGuide(select(added.id, phase).selected.find((skill) => skill.skillId === skillId())!.body);
    }
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
  });

  // A name is no identity: a person's own Quinn, Orion or Leo is theirs, whatever the default team calls its members.
  it('gives the mandatory guide only to default members by their built-in identity, never to a person\'s agent of the same name', async () => {
    const { rt, skillId } = await setup(false);
    // The upgrade of 2026-10-19 (a team from before portraits) is done here; this is about the later ones.
    rt.skills.runOnce('team.defaultSkillRulesUpgraded', () => undefined);
    const own = ['Quinn', 'Orion', 'Leo'].map((name) => rt.agents.create({ name, role: 'Rechtsanwältin für Arbeitsrecht', provider: 'claude-code' }, 'person'));
    const member = rt.agents.create({ ...shipped('Axel'), role: 'CRM ERP developer, backend developer, analyst', provider: 'codex' }, 'setup');
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([{ agent: 'Axel', skill: BUSINESS_FOUNDATIONS_SKILL, change: 'added' }]);
    for (const agent of own) expect(rt.skills.assignments({ agentId: agent.id }).filter((rule) => rule.skillId === skillId()), agent.name).toEqual([]);
    expect(rt.skills.assignments({ agentId: member.id }).filter((rule) => rule.skillId === skillId())).not.toEqual([]);
  });

  it('preserves an explicitly selected allowed-agent list, including agents the person omitted', async () => {
    const { rt, skillId } = await setup(false);
    const orion = rt.agents.create({ ...shipped('Orion'), role: 'Planner', provider: 'claude-code' }, 'test');
    const axel = rt.agents.create({ ...shipped('Axel'), role: 'Planner', provider: 'claude-code' }, 'test');
    rt.skills.setAgents(skillId(), [orion.id], 'person');
    const before = rt.skills.assignments({ skillId: skillId() });
    upgradeTeamSkillRules(rt, 'system');
    expect(rt.skills.assignments({ skillId: skillId() })).toEqual(before);
    expect(rt.skills.assignments({ agentId: axel.id }).filter((rule) => rule.skillId === skillId())).toEqual([]);
  });

  it('waits for discovery and respects project-off, blocked trust and global disabled choices through rescans', async () => {
    const { rt, project, skillId, select } = await setup(false, false);
    const orion = rt.agents.create({ ...shipped('Orion'), role: 'Planner', provider: 'claude-code' }, 'test');
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    await rt.skills.discover('test');
    rt.skills.deactivate(project.id, skillId(), 'person');
    rt.skills.setActive(skillId(), false, 'person');
    upgradeTeamSkillRules(rt, 'system');
    await rt.skills.discover('test');
    expect(rt.skills.get(skillId()).trust).toBe('blocked');
    expect(select(orion.id).selected.some((skill) => skill.skillId === skillId())).toBe(false);
    rt.skills.setTrust(skillId(), 'trusted', 'person');
    expect(select(orion.id).selected.some((skill) => skill.skillId === skillId())).toBe(false);
    rt.skills.activate(project.id, [skillId()], 'person');
    rt.skills.assign({ skillId: skillId(), mode: 'disabled' }, 'person');
    expect(select(orion.id, 'chat', [skillId()]).selected.some((skill) => skill.skillId === skillId())).toBe(false);
  });

  it('adds a bounded Cortex pointer to real requests, honoring project-off, disabled and trust choices', async () => {
    const { rt, backend, project, skillId } = await setup();
    const prompt = async () => {
      await rt.chat.send(project.id, { message: 'Plan a business application' }, 'test');
      await rt.chat.idle();
      return backend.calls.at(-1)!.prompt;
    };
    expect(BUSINESS_FOUNDATIONS_POINTER.length).toBeLessThan(1_500);
    expectGuide(await prompt());
    rt.skills.deactivate(project.id, skillId(), 'person');
    expect(await prompt()).not.toContain(BUSINESS_FOUNDATIONS_POINTER);
    rt.skills.activate(project.id, [skillId()], 'person');
    rt.skills.assign({ skillId: skillId(), mode: 'disabled', phase: 'chat' }, 'person');
    expect(await prompt()).not.toContain(BUSINESS_FOUNDATIONS_POINTER);
    for (const rule of rt.skills.assignments({ skillId: skillId() }).filter((rule) => rule.agentId === null)) rt.skills.unassign(rule.id, 'person');
    rt.skills.setActive(skillId(), false, 'person');
    expect(await prompt()).not.toContain(BUSINESS_FOUNDATIONS_POINTER);
  });
});
