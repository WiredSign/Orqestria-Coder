import { afterEach, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeRuntime, makeRepo, scratchDir } from './helpers.ts';
import { createCatalogFixture, catalogMetadata } from './catalogFixture.ts';
import type { Runtime } from '../src/runtime.ts';

const dirs: string[] = [], runtimes: Runtime[] = [];
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.close();
  // Runtime fixture directories are retained for recovery (AGENTS.md).
});
function setup() {
  const dir = scratchDir(); dirs.push(dir);
  const runtime = makeRuntime(dir); runtimes.push(runtime);
  return { runtime, dir };
}
async function teamBundle() {
  const source = setup(), fixture = await createCatalogFixture(source.runtime, source.dir);
  return source.runtime.catalog.export({ kind: 'team', id: fixture.team.id, package: catalogMetadata('team') });
}

it('adds an installed team and its skills to the selected existing project without replacing its current team', async () => {
  const bundle = await teamBundle(), target = setup();
  const existing = await createCatalogFixture(target.runtime, target.dir);
  target.runtime.catalog.assignTeam(existing.team.id, existing.project.id, 'test');
  const settings = target.runtime.projects.get(existing.project.id).settings;
  const preview = await target.runtime.catalog.preview({ bundle });
  const receipt = await target.runtime.catalog.install({ previewId: preview.previewId, confirm: true, projectId: existing.project.id }, 'test');
  const installedAgents = Object.values(receipt.mappedIds.agents);
  const installedSkill = Object.values(receipt.mappedIds.skills)[0]!;
  expect(target.runtime.skills.activeSkillIds(existing.project.id).has(installedSkill)).toBe(true);
  expect(target.runtime.skills.activeSkillIds(existing.project.id).has(existing.skill.id)).toBe(true);
  expect(target.runtime.agents.listForProject(existing.project.id).map(agent => agent.id)).toEqual(expect.arrayContaining([...existing.agents.map(agent => agent.id), ...installedAgents]));
  expect(target.runtime.projects.get(existing.project.id).settings).toEqual(settings);
  expect(target.runtime.skills.get(installedSkill).trust).toBe('untrusted');
  expect(target.runtime.catalog.library().installations).toHaveLength(1);
});

it('reuses an installed receipt when adding it to another project and preserves skill trust and other project state', async () => {
  const bundle = await teamBundle(), target = setup();
  const first = await target.runtime.projects.register({ repoPath: await makeRepo(target.dir, 'first') }, 'test');
  const second = await target.runtime.projects.register({ repoPath: await makeRepo(target.dir, 'second') }, 'test');
  const preview = await target.runtime.catalog.preview({ bundle });
  const receipt = await target.runtime.catalog.install({ previewId: preview.previewId, confirm: true, projectId: first.id }, 'test');
  const agentId = Object.values(receipt.mappedIds.agents)[0]!, skillId = Object.values(receipt.mappedIds.skills)[0]!;
  // Installed into the first project, the new agent does not join the second by itself.
  expect(target.runtime.agents.listForProject(second.id).some(agent => agent.id === agentId)).toBe(false);
  target.runtime.agents.deactivateInProject(second.id, agentId, 'test');
  target.runtime.skills.setTrust(skillId, 'blocked', 'test');
  expect(target.runtime.skills.activeSkillIds(second.id).has(skillId)).toBe(false);
  const firstSettings = target.runtime.projects.get(first.id).settings;
  const repeated = await target.runtime.catalog.install({ previewId: preview.previewId, confirm: true, projectId: second.id }, 'test');
  expect(repeated).toEqual(receipt);
  expect(target.runtime.agents.listForProject(second.id).some(agent => agent.id === agentId)).toBe(true);
  expect(target.runtime.skills.activeSkillIds(second.id).has(skillId)).toBe(true);
  expect(target.runtime.skills.activeSkillIds(first.id).has(skillId)).toBe(true);
  expect(target.runtime.projects.get(first.id).settings).toEqual(firstSettings);
  expect(target.runtime.skills.get(skillId).trust).toBe('blocked');
  expect(target.runtime.catalog.library().installations).toEqual([receipt]);
});

it('rejects an unknown selected project before installing any package content', async () => {
  const bundle = await teamBundle(), target = setup();
  const preview = await target.runtime.catalog.preview({ bundle });
  await expect(target.runtime.catalog.install({ previewId: preview.previewId, confirm: true, projectId: 'missing' }, 'test')).rejects.toThrow();
  expect(target.runtime.agents.list()).toEqual([]);
  expect(target.runtime.skills.list()).toEqual([]);
  expect(target.runtime.catalog.library().installations).toEqual([]);
});

it('reports a committed project activation as successful when an event subscriber throws', async () => {
  const bundle = await teamBundle(), target = setup();
  const project = await target.runtime.projects.register({ repoPath: await makeRepo(target.dir) }, 'test');
  const preview = await target.runtime.catalog.preview({ bundle });
  const receipt = await target.runtime.catalog.install({ previewId: preview.previewId, confirm: true }, 'test');
  const unsubscribe = target.runtime.events.subscribe(() => { throw new Error('subscriber failed after commit'); });
  try {
    await expect(target.runtime.catalog.install({ previewId: preview.previewId, confirm: true, projectId: project.id }, 'test')).resolves.toEqual(receipt);
    expect(target.runtime.skills.activeSkillIds(project.id).has(Object.values(receipt.mappedIds.skills)[0]!)).toBe(true);
    expect(target.runtime.catalog.library().installations).toEqual([receipt]);
  } finally { unsubscribe(); }
});

it('rejects ambiguous existing-project and new-project destinations before creating a project folder', async () => {
  const source = setup(), fixture = await createCatalogFixture(source.runtime, source.dir), target = setup();
  const destination = await target.runtime.projects.register({ repoPath: await makeRepo(target.dir) }, 'test');
  const project = { name: 'ambiguous', parentPath: target.dir };
  const bundle = await source.runtime.catalog.export({ kind: 'project', id: fixture.project.id, package: catalogMetadata('project') });
  const preview = await target.runtime.catalog.preview({ bundle });
  await expect(target.runtime.catalog.install({ previewId: preview.previewId, confirm: true, projectId: destination.id, project }, 'test')).rejects.toThrow();
  expect(existsSync(join(target.dir, project.name))).toBe(false);
  const team = await source.runtime.catalog.export({ kind: 'team', id: fixture.team.id, package: catalogMetadata('team') });
  const teamPreview = await target.runtime.catalog.preview({ bundle: team });
  await expect(target.runtime.catalog.install({ previewId: teamPreview.previewId, confirm: true, projectId: destination.id, project }, 'test')).rejects.toThrow();
  expect(target.runtime.catalog.library().installations).toEqual([]);
});

it('assigns the designated team leader only to projects without an owner, including receipt reuse', async () => {
  const bundle = await teamBundle(), target = setup();
  const team = bundle.entities.teams.find(t => t.id === bundle.package.root)!;
  const leader = team.agentIds[1]!;
  Object.assign(team, {leadAgentId: leader});
  const first = await target.runtime.projects.register({repoPath: await makeRepo(target.dir, 'lead-first')}, 'test');
  const second = await target.runtime.projects.register({repoPath: await makeRepo(target.dir, 'lead-second')}, 'test');
  const preview = await target.runtime.catalog.preview({bundle});
  const receipt = await target.runtime.catalog.install({previewId:preview.previewId, confirm:true, projectId:first.id}, 'test');
  expect(target.runtime.projectLead.get(first.id).policy.agentId).toBe(receipt.mappedIds.agents[leader]);
  const exported = await target.runtime.catalog.export({kind:'team',id:receipt.root,package:catalogMetadata('team')});
  expect(exported.entities.teams[0]!.leadAgentId).toBe(exported.entities.agents.find(agent => agent.profile.name === bundle.entities.agents.find(agent => agent.id === leader)!.profile.name)!.id);
  const other = Object.values(receipt.mappedIds.agents).find(id => id !== receipt.mappedIds.agents[leader])!;
  target.runtime.projectLead.update(first.id, {agentId:other,autonomy:'approval',instructions:'Keep this mandate',expectedRevision:1}, 'test');
  await target.runtime.catalog.install({previewId:preview.previewId,confirm:true,projectId:first.id}, 'test');
  expect(target.runtime.projectLead.get(first.id).policy).toMatchObject({agentId:other,autonomy:'approval',instructions:'Keep this mandate',revision:2});
  await target.runtime.catalog.install({previewId:preview.previewId,confirm:true,projectId:second.id}, 'test');
  expect(target.runtime.projectLead.get(second.id).policy.agentId).toBe(receipt.mappedIds.agents[leader]);
});

it('does not invent a leader for a team with no designation', async () => {
  const bundle=await teamBundle(), target=setup();
  const project=await target.runtime.projects.register({repoPath:await makeRepo(target.dir)},'test');
  const preview=await target.runtime.catalog.preview({bundle});
  await target.runtime.catalog.install({previewId:preview.previewId,confirm:true,projectId:project.id},'test');
  expect(target.runtime.projectLead.get(project.id).configured).toBe(false);
});
