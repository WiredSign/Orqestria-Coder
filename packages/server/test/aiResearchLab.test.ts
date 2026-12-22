import { TEAM_IDENTITIES, withTeamMemberPackages } from '../src/catalog/teamIdentity.ts';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildAiResearchLabCatalog } from '../src/catalog/aiResearchLab.ts';
import { digest, validateBundle } from '../src/catalog/bundle.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { BUILT_IN_KEYS, builtInWorkflow, validateWorkflow } from '../src/workflow/steps.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const names = ['LAB DIRECTOR', 'RUNTIME', 'MEMORY', 'EVAL', 'ROUTING', 'SAFETY'];
const content = new URL('../catalog-content/ai-research-lab/', import.meta.url);

describe('AI Research & Engineering Lab portable pack', () => {
  it('packages six distinct specialists, one team, bounded review and reusable skill resources', () => {
    const entries = buildAiResearchLabCatalog();
    expect(entries).toHaveLength(1);
    const { bundle, editorial } = entries[0]!;
    expect(validateBundle(bundle)).toEqual(bundle);
    expect(bundle.package.id).toBe('orqestria-ai-research-engineering-lab');
    expect(bundle.entities.agents.map(a => a.profile.name)).toEqual(names.map(name => TEAM_IDENTITIES[name]!.name));
    expect(new Set(Object.values(TEAM_IDENTITIES).map(a => a.name.toLowerCase())).size).toBe(Object.keys(TEAM_IDENTITIES).length);
    expect(new Set(bundle.entities.agents.map(a => a.avatar.blob)).size).toBe(6);
    for (const [index, agent] of bundle.entities.agents.entries()) expect(agent.profile.role).toContain('(' + names[index] + ')');
    expect(bundle.entities.teams).toHaveLength(1);
    expect(bundle.entities.skills).toHaveLength(14);
    expect(bundle.entities.projects).toEqual([]);
    for (const agent of bundle.entities.agents) {
      expect(DEFAULT_TEAM.some(old => old.name.toLowerCase() === agent.profile.name.toLowerCase())).toBe(false);
      expect(agent.profile.fallbackModels).toEqual([]);
      expect(agent.profile.fallbackEngines).toEqual([]);
      expect(agent.skills.filter(s => s.mode === 'mandatory')).toHaveLength(2);
    }
    for (const other of ['opportunity-intelligence', 'startup-venture-studio', 'competitive-war-room', 'scientific-discovery']) {
      const profiles = JSON.parse(readFileSync(new URL(`../catalog-content/${other}/profiles.json`, import.meta.url), 'utf8'));
      expect(profiles.some((p: {name:string}) => names.includes(p.name))).toBe(false);
    }
    for (const locale of ['en', 'hu', 'de'] as const) {
      expect(editorial[locale].readme).toContain('LAB DIRECTOR');
      expect(editorial[locale].requirements.length).toBeGreaterThan(0);
    }
    const wf = bundle.entities.workflows[0]!;
    expect(wf.definition.defaultFor).toEqual([]);
    expect(wf.definition.steps.every(s => s.gate && s.revisionRounds === 2)).toBe(true);
    expect(validateWorkflow(wf.definition, 'lab-test', {
      agents: bundle.entities.agents.map(a => ({id:a.id, name:a.profile.name, provider:a.profile.provider, active:true})),
      skills: bundle.entities.skills.map(s => ({id:s.id, usable:true})), knownModels:{},
      otherWorkflows:BUILT_IN_KEYS.map(key => ({key,...builtInWorkflow(key)})), projectsWithoutTests:[], projectsWithoutAffected:[],
    }).problems).toEqual([]);
    expect(buildAiResearchLabCatalog()).toEqual(entries);
  });

  it('delivers all 26 research contracts with schemas, limits, evidence tests and rollback', () => {
    const contracts = JSON.parse(readFileSync(new URL('skills/lab-protocol/references/contracts.json', content), 'utf8'));
    expect(contracts).toHaveLength(26);
    expect(new Set(contracts.map((x: {id:string}) => x.id)).size).toBe(26);
    for (const contract of contracts) {
      expect(contract.id).toMatch(/^lab\./);
      expect(contract.version).toBe('1.0.0');
      expect(names).toContain(contract.owner);
      expect(contract.inputs.required.length).toBeGreaterThan(0);
      expect(contract.outputs.required.length).toBeGreaterThan(0);
      expect(contract.method.length).toBeGreaterThan(2);
      expect(contract.tests.length).toBeGreaterThan(0);
      expect(contract.allowed_tools.length).toBeGreaterThan(0);
      expect(contract.limits).toEqual(expect.objectContaining({max_review_rounds:2}));
      expect(contract.rollback.length).toBeGreaterThan(20);
    }
  });

  it('round-trips exact bytes, keeps imported scripts untrusted, deduplicates and preserves project scope', async () => {
    const dir = scratchDir(), rt = makeRuntime(dir); // Preserve database fixtures; never delete data.
    try {
      const bundle = buildAiResearchLabCatalog()[0]!.bundle;
      const project = await rt.projects.register({repoPath:await makeRepo(dir,'lab')},'test');
      const other = await rt.projects.register({repoPath:await makeRepo(dir,'other')},'test');
      const before = rt.agents.list().length;
      const preview = await rt.catalog.preview({bundle});
      expect(rt.agents.list()).toHaveLength(before);
      const first = await rt.catalog.install({previewId:preview.previewId,confirm:true,projectId:project.id},'test');
      const again = await rt.catalog.preview({bundle});
      const second = await rt.catalog.install({previewId:again.previewId,confirm:true,projectId:project.id},'test');
      expect(second.mappedIds).toEqual(first.mappedIds);
      expect(rt.agents.list()).toHaveLength(before + 6);
      for (const agent of bundle.entities.agents) {
        const installed = rt.agents.get(first.mappedIds.agents[agent.id]!);
        expect(installed.name).toBe(agent.profile.name);
        expect(installed.persona).toEqual(agent.profile.persona);
        expect(installed.provider).toBe(agent.profile.provider);
        expect(installed.preferredModel).toBe(agent.profile.preferredModel);
        expect(installed.fallbackEngines).toEqual([]);
        expect(rt.skills.assignments({agentId:installed.id}).map(s => [s.skillId, s.mode])).toEqual(
          agent.skills.map(s => [first.mappedIds.skills[s.skillId], s.mode]));
      }
      const individual = withTeamMemberPackages(buildAiResearchLabCatalog()).find(e => e.bundle.package.kind === 'agent')!.bundle;
      const singlePreview = await rt.catalog.preview({bundle:individual});
      const single = await rt.catalog.install({previewId:singlePreview.previewId,confirm:true,projectId:project.id},'test');
      expect(single.root).toBe(first.mappedIds.agents[individual.package.root]);
      expect(rt.agents.list()).toHaveLength(before + 6);
      for (const skill of bundle.entities.skills) {
        const installed = rt.skills.get(first.mappedIds.skills[skill.id]!);
        expect(installed.trust).toBe('untrusted');
        for (const f of skill.files) expect(digest(readFileSync(join(dirname(installed.originPath!), f.path)))).toBe(f.blob);
      }
      const owner = first.mappedIds.agents['agent-lab-director']!;
      // Installing the team made its designated director the owner of the project (catalog/teamLead.ts).
      expect(rt.projectLead.get(project.id).policy).toMatchObject({agentId:owner,revision:1});
      rt.projectLead.update(project.id,{agentId:owner,autonomy:'approval',instructions:'Sole Lab owner; preserve independent EVAL evidence and SAFETY blockers.',expectedRevision:1},'test');
      expect(rt.projectLead.get(project.id).policy.agentId).toBe(owner);
      expect(rt.projectLead.get(other.id).policy.agentId).toBeNull();
      expect(() => rt.projectLead.update(project.id,{agentId:owner,autonomy:'approval',instructions:'stale',expectedRevision:1},'test')).toThrow();
      const wf = rt.workflows.get(first.mappedIds.workflows['workflow-lab-research']!);
      expect(wf.steps.at(-1)!.lead).toBe(owner);
    } finally { rt.close(); }
  });
});
