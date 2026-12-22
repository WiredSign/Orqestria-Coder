import { rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM, EARLIER_DEFAULT_AVATAR, seedDefaultMember, seedDefaultTeam } from '../src/defaultTeam.ts';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { builtinAgentProfile, builtinAgentSkills, builtinAgentSlug, builtinAvatar, builtinSkillFiles, builtinSkillAssignedOnly } from '../src/catalog/builtins.ts';
import { validateBundle, type Bundle, type Kind } from '../src/catalog/bundle.ts';
import { BUILTIN_TEAM_PRESETS } from '../src/catalog/presets.ts';
import { BUILT_IN_KEYS, builtInWorkflow } from '../src/workflow/steps.ts';
import { layout } from '../src/layout.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRuntime, scratchDir } from './helpers.ts';
let dir: string, rt: Runtime;
beforeEach(() => { dir = scratchDir(); rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: layout.builtinSkillDir, skillHomeDir: join(dir, 'isolated-person') }); });
afterEach(() => { rt.close(); });

function bundleFor(kind: 'agent' | 'team' | 'skill' | 'workflow', key: string): Bundle {
  const bundle: Bundle = { format: 'orqestria.bundle', schemaVersion: 1,
    package: { id: `orqestria-${kind}-${key}`, version: '1.0.0+test', kind, root: `${kind}-${key}`, name: key, description: '', readme: '', requirements: [] },
    entities: { skills: [], agents: [], teams: [], workflows: [], projects: [] }, blobs: {} };
  const base = (kind: Kind, name: string) => ({ id: `${kind}-${name}`, origin: `orqestria-builtin-${kind}-${name}`, version: '1.0.0+test' });
  const skill = (name: string) => {
    if (bundle.entities.skills.some((s) => s.name === name)) return;
    const { files, blobs } = builtinSkillFiles(name); Object.assign(bundle.blobs, blobs);
    bundle.entities.skills.push({ ...base('skill', name), name, files, ...(builtinSkillAssignedOnly(name) ? { agentScope: 'assigned' as const } : {}) });
  };
  const agent = (key: string) => {
    const member = DEFAULT_TEAM.find((member) => builtinAgentSlug(member.name) === key)!;
    const { avatar, blobs } = builtinAvatar(member); Object.assign(bundle.blobs, blobs);
    const skills = builtinAgentSkills(member); skills.forEach((s) => skill(s.skillId.slice(6)));
    bundle.entities.agents.push({ ...base('agent', key), profile: builtinAgentProfile(member), avatar, skills });
  };
  if (kind === 'skill') skill(key);
  if (kind === 'agent') agent(key);
  if (kind === 'team') {
    const preset = BUILTIN_TEAM_PRESETS.find((preset) => preset.id === key)!;
    preset.agentNames.forEach((name) => agent(builtinAgentSlug(name)));
    bundle.entities.teams.push({ ...base('team', key), name: 'Named preset', description: '', agentIds: preset.agentNames.map((name) => `agent-${builtinAgentSlug(name)}`) });
  }
  if (kind === 'workflow') bundle.entities.workflows.push({ ...base('workflow', key), definition: { ...builtInWorkflow('small'), defaultFor: [] } });
  return validateBundle(bundle);
}
const versions = new Map(buildBuiltinCatalog().map(({ bundle }) => [bundle.package.id, bundle.package.version]));
const state = (id: string) => rt.catalog.status([{ id, version: versions.get(id)! }]).states[0]!;
const install = async (bundle: Bundle) => rt.catalog.install({ previewId: (await rt.catalog.preview({ bundle })).previewId, confirm: true }, 'test');

describe('shipped catalog recognition', () => {
  it('recognizes renamed, inactive and customized original agents; reuse preserves every local edit', async () => {
    await rt.skills.discover('test');
    const member = DEFAULT_TEAM.find((m) => m.name === 'Leo')!;
    const original = seedDefaultMember(rt, member, 'test');
    const edited = rt.agents.update(original.id, { name: 'My private name', role: 'My own role', active: false, preferredModel: 'private-model' }, 'test');
    expect(state('orqestria-agent-leo').state).toBe('installed');
    const bundle = bundleFor('agent', 'leo');
    expect((await rt.catalog.preview({ bundle })).installed).toBe(true);
    const receipt = await install(bundle);
    expect(receipt.root).toBe(original.id);
    expect(rt.agents.get(original.id)).toEqual(edited);
    expect(await install(bundle)).toEqual(receipt);
    expect(rt.agents.list()).toHaveLength(1);
  });

  it('does not count deleted historical agents or arbitrary same-name agents as the original', async () => {
    const member = DEFAULT_TEAM.find((m) => m.name === 'Leo')!;
    const original = seedDefaultMember(rt, member, 'test');
    rt.db.prepare('DELETE FROM agents WHERE id=?').run(original.id);
    expect(state('orqestria-agent-leo').state).toBe('available');
    rt.agents.create({ name: 'Leo', role: 'Unrelated', provider: 'codex' }, 'test');
    expect(state('orqestria-agent-leo').state).toBe('available');
    const receipt = await install(bundleFor('agent', 'leo'));
    expect(rt.agents.get(receipt.root).name).toBe('Leo (2)');
    expect(state('orqestria-agent-leo').state).toBe('installed');
    expect(state('orqestria-agent-leo').attention).toBeGreaterThan(0);
  });

  it('creates the named team while reusing seeded members, then restores only a removed member', async () => {
    await rt.skills.discover('test'); seedDefaultTeam(rt, 'test');
    const before = rt.agents.list();
    const bundle = bundleFor('team', 'website');
    const initial = state('orqestria-team-website');
    expect(initial.state).toBe('partial');
    expect(initial.installed).toBe(initial.total - 1);
    const first = await install(bundle);
    expect(rt.agents.list()).toHaveLength(before.length);
    expect(state('orqestria-team-website').state).toBe('installed');
    expect(await install(bundle)).toEqual(first);
    const removed = first.mappedIds.agents['agent-aria']!;
    rt.db.prepare('DELETE FROM skill_assignments WHERE agent_id=?').run(removed);
    rt.db.prepare('DELETE FROM agents WHERE id=?').run(removed);
    expect(state('orqestria-team-website').state).toBe('partial');
    const repaired = await install(bundle);
    expect(repaired.mappedIds.agents['agent-aria']).not.toBe(removed);
    expect(rt.agents.list()).toHaveLength(before.length);
    expect(rt.catalog.library().teams.find((team) => team.id === repaired.root)!.agentIds).toContain(repaired.mappedIds.agents['agent-aria']);
    expect(state('orqestria-team-website')).toMatchObject({ state: 'installed', attention: 0 });
    for (const [entityId, id] of Object.entries(first.mappedIds.agents))
      if (entityId !== 'agent-aria') expect(repaired.mappedIds.agents[entityId]).toBe(id);
  });

  it('counts blocked skills as installed with attention and never trusts or duplicates them', async () => {
    await rt.skills.discover('test');
    const id = rt.skills.builtinIdByName('code-review')!;
    rt.skills.setTrust(id, 'blocked', 'test');
    const bundle = bundleFor('skill', 'code-review');
    expect(state(bundle.package.id)).toMatchObject({ state: 'installed', installed: 1, total: 1, attention: 1 });
    const preview = await rt.catalog.preview({ bundle });
    expect(preview).toMatchObject({ installed: true, existing: { installed: 1, total: 1, attention: 1 } });
    expect((await install(bundle)).root).toBe(id);
    expect(rt.skills.get(id).trust).toBe('blocked');
    rt.db.prepare("UPDATE skills SET status='missing' WHERE id=?").run(id);
    expect(state(bundle.package.id)).toMatchObject({ state: 'available', installed: 0 });
    const replacement = await install(bundle);
    expect(replacement.root).toBe(id);
    expect(rt.skills.get(replacement.root).trust).toBe('blocked');
    expect((await install(bundle)).root).toBe(replacement.root);
  });

  it('repairs only recorded missing skill rules and preserves disabled and removed phases', async () => {
    const bundle = bundleFor('agent', 'leo');
    const first = await install(bundle);
    const rules = rt.skills.assignments({ agentId: first.root });
    const skillId = rules.find((rule) => rules.filter((other) => other.skillId === rule.skillId).length > 1)!.skillId;
    const previousRules = rules.filter((rule) => rule.skillId === skillId);
    rt.skills.assign({ skillId, agentId: first.root, phase: previousRules[0]!.phase, mode: 'disabled' }, 'test');
    rt.skills.unassign(previousRules[1]!.id, 'test');
    const expected = rt.skills.assignments({ agentId: first.root }).filter((rule) => rule.skillId === skillId)
      .map(({ phase, mode }) => ({ phase, mode })).sort((a, b) => String(a.phase).localeCompare(String(b.phase)));
    const entityId = Object.entries(first.mappedIds.skills).find(([, id]) => id === skillId)![0];
    rt.db.prepare('DELETE FROM skill_assignments WHERE skill_id=?').run(skillId);
    rt.db.prepare('DELETE FROM skills WHERE id=?').run(skillId);
    const repaired = await install(bundle);
    expect(repaired.root).toBe(first.root);
    const replacement = repaired.mappedIds.skills[entityId]!;
    expect(replacement).not.toBe(skillId);
    expect(rt.skills.assignments({ agentId: first.root }).filter((rule) => rule.skillId === replacement)
      .map(({ phase, mode }) => ({ phase, mode })).sort((a, b) => String(a.phase).localeCompare(String(b.phase)))).toEqual(expected);
    expect(rt.skills.get(replacement).trust).toBe('untrusted');
    expect((await install(bundle)).id).toBe(repaired.id);
  });

  it('recognizes the shipped legacy portrait after migration, renaming and customization', async () => {
    await rt.skills.discover('test');
    const member = DEFAULT_TEAM.find((member) => member.name === 'Ada')!;
    const original = rt.agents.create({ ...builtinAgentProfile(member), avatarUrl: EARLIER_DEFAULT_AVATAR.Ada }, 'test');
    const edited = rt.agents.update(original.id, { avatarUrl: member.avatarUrl, name: 'My Ada', role: 'Private role' }, 'test');
    expect(state('orqestria-agent-ada').state).toBe('installed');
    expect((await install(bundleFor('agent', 'ada'))).root).toBe(original.id);
    expect(rt.agents.get(original.id)).toEqual(edited);
    expect(rt.agents.list()).toHaveLength(1);
  });

  it('detects missing support assets and reports tampering without mutating trust in the read-only status', async () => {
    const bundle = bundleFor('skill', 'angular-codebase-discovery');
    const first = await install(bundle);
    rt.skills.update(first.root, { body: rt.skills.get(first.root).body + '\nMy authored customization.' }, 'test');
    rt.skills.setTrust(first.root, 'trusted', 'test', { acknowledgeExecutable: true });
    const other = rt.agents.create({ name: 'Outside package', role: 'Private role', provider: 'codex' }, 'test');
    const binding = rt.skills.assign({ skillId: first.root, agentId: other.id, phase: 'implementation', mode: 'disabled' }, 'test');
    const workflow = rt.workflows.upsert(null, { name: 'Custom references', defaultFor: [], steps: [{ type: 'implementation', skillIds: [first.root] }] }, 'test');
    const asset = bundle.entities.skills[0]!.files.find((file) => file.path !== 'SKILL.md')!;
    const path = join(dirname(rt.skills.get(first.root).originPath!), asset.path);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from('changed')]));
    expect(state(bundle.package.id)).toMatchObject({ state: 'installed', attention: 1 });
    expect(rt.db.prepare('SELECT trust FROM skills WHERE id=?').get(first.root)).toMatchObject({ trust: 'trusted' });
    rmSync(path);
    expect(state(bundle.package.id)).toMatchObject({ state: 'available', installed: 0 });
    expect((await rt.catalog.preview({ bundle })).installed).toBe(false);
    const repaired = await install(bundle);
    expect(repaired.root).toBe(first.root);
    expect(rt.skills.get(repaired.root).body).toContain('My authored customization.');
    expect(rt.skills.assignments({ agentId: other.id })).toContainEqual(binding);
    expect(rt.workflows.get(workflow.key)).toEqual(workflow);
    expect(readFileSync(join(dirname(rt.skills.get(repaired.root).originPath!), asset.path))).toEqual(original);
    expect(rt.skills.get(repaired.root).trust).toBe('untrusted');
  });

  it('preserves on-disk authored SKILL.md bytes and effective body while restoring a missing support file', async () => {
    const bundle = bundleFor('skill', 'angular-codebase-discovery');
    const first = await install(bundle);
    const skill = rt.skills.get(first.root), mainPath = skill.originPath!;
    const authored = Buffer.concat([readFileSync(mainPath), Buffer.from('\r\nOn-disk authored instructions: árvíztűrő.\r\n')]);
    writeFileSync(mainPath, authored);
    const support = bundle.entities.skills[0]!.files.find((file) => file.path !== 'SKILL.md')!;
    rmSync(join(dirname(mainPath), support.path));
    const repaired = await install(bundle);
    expect(repaired.root).toBe(first.root);
    const current = rt.skills.get(repaired.root);
    expect(Buffer.from(current.body)).toEqual(authored);
    expect(readFileSync(current.originPath!)).toEqual(authored);
    expect(readFileSync(mainPath)).toEqual(authored);
    expect(readFileSync(join(dirname(current.originPath!), support.path))).toEqual(Buffer.from(bundle.blobs[support.blob]!, 'base64'));
    expect(current).toMatchObject({ trust: 'untrusted', usable: false });
  });

  it('honors bulk skill-agent removals and restrictions during missing dependency recovery', async () => {
    const bundle = bundleFor('agent', 'leo');
    const first = await install(bundle);
    const rule = rt.skills.assignments({ agentId: first.root }).find((rule) => rule.phase === null)!;
    const another = rt.agents.create({ name: 'Other', role: 'Private', provider: 'codex' }, 'test');
    rt.skills.setAgents(rule.skillId, [another.id], 'test');
    rt.skills.setTrust(rule.skillId, 'blocked', 'test');
    const entityId = Object.entries(first.mappedIds.skills).find(([, id]) => id === rule.skillId)![0];
    const workflow = rt.workflows.upsert(null, { name: 'Surviving custom reference', defaultFor: [], steps: [{ type: 'implementation', skillIds: [rule.skillId] }] }, 'test');
    rt.db.prepare('DELETE FROM skill_assignments WHERE skill_id=?').run(rule.skillId);
    rt.db.prepare('DELETE FROM skills WHERE id=?').run(rule.skillId);
    const repaired = await install(bundle);
    const replacement = repaired.mappedIds.skills[entityId]!;
    expect(rt.skills.get(replacement)).toMatchObject({ trust: 'blocked', agentScope: 'assigned' });
    expect(rt.skills.assignments({ agentId: first.root }).filter((entry) => entry.skillId === replacement && entry.phase === null)).toEqual([]);
    expect(rt.skills.assignments({ agentId: another.id }).filter((entry) => entry.skillId === replacement && entry.phase === null)).toHaveLength(1);
    expect(rt.workflows.get(workflow.key).steps[0]!.skillIds).toEqual([replacement]);
  });

  it('recognizes and preserves customized built-in workflows', async () => {
    const workflow = rt.workflows.get('small');
    const custom = rt.workflows.save('small', { ...workflow, name: 'Private workflow name', steps: [{ type: 'implementation', instructions: 'My private instruction' }] }, workflow.version, 'test');
    const receipt = await install(bundleFor('workflow', 'small'));
    expect(receipt.root).toBe('small');
    expect(rt.workflows.get('small')).toEqual(custom);
    expect(rt.workflows.list()).toHaveLength(BUILT_IN_KEYS.length);
    const exported = await rt.catalog.export({ kind: 'workflow', id: 'small', package: { id: 'my-workflow', version: '1.0.0', name: 'Mine', description: '', readme: '', requirements: [] } });
    expect(exported.entities.workflows[0]!.origin).toMatch(/^local-/);
    await expect(rt.catalog.preview({ bundle: exported })).resolves.toMatchObject({ installed: false });
  });

  it('rejects forged builtin origins, identities, content and dependencies before any mutation', async () => {
    const variants = [bundleFor('agent', 'leo'), bundleFor('agent', 'leo'), bundleFor('skill', 'code-review'), bundleFor('workflow', 'small')];
    variants[0]!.entities.agents[0]!.profile.role = 'Arbitrary hidden substitution';
    variants[1]!.entities.agents[0]!.skills = [];
    variants[2]!.entities.skills[0]!.origin = 'orqestria-builtin-skill-another';
    variants[3]!.entities.workflows[0]!.definition.name = 'Forged';
    for (const bundle of variants) await expect(rt.catalog.preview({ bundle })).rejects.toMatchObject({ code: 'validation_error' });
    expect(rt.catalog.library().installations).toHaveLength(0);
    expect(rt.agents.list()).toHaveLength(0);
    expect(rt.catalog.status([{ id: 'private-package', version: '1.0.0' }, { id: 'orqestria-agent-leo', version: '99.0.0+future' }]).states).toEqual([]);
  });
});
