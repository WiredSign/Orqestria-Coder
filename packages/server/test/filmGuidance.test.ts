import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BUILTIN_SKILL_DIR, DYNAMIC_CHARS, loadSkillCatalog, parseSkillFile } from '../src/skills.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { builtinAgentProfile } from '../src/catalog/builtins.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { makeRuntime, scratchDir } from './helpers.ts';
const names = ['reklamfilm', 'cinematic-ad-director', 'media-studio-film'];
it('ships brief-led guidance as dynamic skills, with complete portable references', () => {
  const defaults = loadSkillCatalog(BUILTIN_SKILL_DIR).defaults;
  const rules = DEFAULT_TEAM.find(agent => agent.name === 'Pixel')!.skills;
  for (const name of names) {
    expect(defaults).toContain(name);
    expect(rules).toContainEqual({ name, mode: 'dynamic' });
    const path = join(BUILTIN_SKILL_DIR, name);
    const source = readFileSync(join(path, 'SKILL.md'), 'utf8');
    expect(source.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    expect(parseSkillFile(source).body).toContain('guidance, not a mandatory workflow');
    expect(source).not.toMatch(/AskUserQuestion|SendMessage|~\/.claude|flow_chat|flow-lock/);
    expect(readdirSync(path)).not.toContain('scripts');
    for (const match of source.matchAll(/\]\((references\/[^)]+)\)/g)) expect(readFileSync(join(path, match[1]!), 'utf8').length).toBeGreaterThan(50);
  }
});
it('provides localized catalog copy and routes only to actual media tools', () => {
  const catalog = buildBuiltinCatalog();
  for (const name of names) {
    const entry = catalog.find(({ bundle }) => bundle.package.id === `orqestria-skill-${name}`)!;
    expect(entry).toBeDefined();
    for (const locale of ['en', 'hu', 'de'] as const) expect(entry.editorial[locale].description).not.toMatch(/^skills_/);
    expect(entry.editorial.en.description).not.toBe(entry.editorial.hu.description);
  }
  const routing = readFileSync(join(BUILTIN_SKILL_DIR, 'media-studio-film/references/tools.md'), 'utf8');
  for (const tool of ['media_connections', 'media_request_connection', 'speech_generate', 'flow_open', 'flow_snapshot', 'flow_action', 'flow_handover', 'flow_download']) expect(routing).toContain(tool);
  expect(routing).toContain('music');
});

it('adds guidance to an existing default Pixel without restoring removed or disabled choices', async () => {
  const dir = scratchDir();
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: BUILTIN_SKILL_DIR, skillHomeDir: join(dir, 'home') });
  try {
    await rt.skills.discover('test');
    const pixel = rt.agents.create(builtinAgentProfile(DEFAULT_TEAM.find(agent => agent.name === 'Pixel')!), 'test');
    upgradeTeamSkillRules(rt, 'test');
    for (const name of names) {
      const skillId = rt.skills.builtinIdByName(name)!;
      expect(rt.skills.assignments({ agentId: pixel.id })).toContainEqual(expect.objectContaining({ skillId, mode: 'dynamic' }));
    }
    const removedId = rt.skills.builtinIdByName('reklamfilm')!;
    const removed = rt.skills.assignments({ agentId: pixel.id }).find(rule => rule.skillId === removedId)!;
    rt.skills.unassign(removed.id, 'person');
    const disabledId = rt.skills.builtinIdByName('media-studio-film')!;
    rt.skills.assign({ skillId: disabledId, agentId: pixel.id, mode: 'disabled' }, 'person');
    upgradeTeamSkillRules(rt, 'test');
    const rules = rt.skills.assignments({ agentId: pixel.id });
    expect(rules.some(rule => rule.skillId === removedId)).toBe(false);
    expect(rules.filter(rule => rule.skillId === disabledId)).toEqual([expect.objectContaining({ mode: 'disabled' })]);
  } finally { rt.close(); }
});
