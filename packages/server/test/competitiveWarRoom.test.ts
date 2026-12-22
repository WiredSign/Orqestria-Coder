import { describe, expect, it } from 'vitest';
import { buildCompetitiveWarRoomCatalog } from '../src/catalog/competitiveWarRoom.ts';
import { validateBundle } from '../src/catalog/bundle.ts';
import { BUILT_IN_KEYS, builtInWorkflow, validateWorkflow } from '../src/workflow/steps.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { makeRuntime, makeRepo, scratchDir } from './helpers.ts';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

describe('Competitive War Room pack', () => {
  it('contains six distinct GPT agents, nine skills and an approval-gated research workflow', () => {
    const entries = buildCompetitiveWarRoomCatalog();
    expect(entries).toHaveLength(1);
    const { bundle, editorial } = entries[0]!;
    expect(validateBundle(bundle)).toEqual(bundle);
    expect(bundle.entities.agents.map(a => a.profile.name)).toEqual(['Conrad','Helena','Edmund','Isolde','Victor','Ingrid']);
    expect(bundle.entities.skills).toHaveLength(9);
    expect(bundle.entities.workflows).toHaveLength(1);
    expect(bundle.entities.workflows[0]!.definition.defaultFor).toEqual([]);
    for (const step of bundle.entities.workflows[0]!.definition.steps) expect(step.gate).toBe(true);
    for (const a of bundle.entities.agents) {
      expect(DEFAULT_TEAM.some(old => old.name.toLowerCase() === a.profile.name.toLowerCase())).toBe(false);
      expect(a.profile.provider).toBe('codex');
      expect(a.profile.preferredModel).toBe('astra');
      expect(a.profile.fallbackEngines).toEqual([]);
    }
    for (const locale of ['en','hu','de'] as const) expect(editorial[locale].readme).toContain('Conrad');
    const wf = bundle.entities.workflows[0]!;
    expect(validateWorkflow(wf.definition, 'ci-test', {
      agents: bundle.entities.agents.map(a => ({id:a.id,name:a.profile.name,provider:a.profile.provider,active:true})),
      skills: bundle.entities.skills.map(s => ({id:s.id,usable:true})), knownModels:{}, otherWorkflows:BUILT_IN_KEYS.map(key => ({key,...builtInWorkflow(key)})), projectsWithoutTests:[], projectsWithoutAffected:[],
    }).problems).toEqual([]);
    expect(wf.definition.steps.map(s => s.lead)).toEqual(['agent-ci-watch','agent-ci-challenge','agent-ci-sentinel']);
    expect(buildCompetitiveWarRoomCatalog()).toEqual(entries);
  });
  it('imports all resources, reuses repeat imports and binds one explicit owner without touching other projects', async () => {
    const dir = scratchDir(), rt = makeRuntime(dir); // Retain DB fixtures.
    try {
      const bundle = buildCompetitiveWarRoomCatalog()[0]!.bundle;
      const install = async () => { const p = await rt.catalog.preview({ bundle }); return rt.catalog.install({previewId:p.previewId,confirm:true},'test'); };
      const first = await install(), second = await install();
      expect(second.mappedIds).toEqual(first.mappedIds);
      for (const s of bundle.entities.skills) {
        const installed = rt.skills.get(first.mappedIds.skills[s.id]!);
        expect(installed.trust).toBe('untrusted');
        for (const f of s.files) expect(readFileSync(join(dirname(installed.originPath!), f.path))).toEqual(Buffer.from(bundle.blobs[f.blob]!, 'base64'));
      }
      const project = await rt.projects.register({repoPath:await makeRepo(dir,'venture')},'test');
      const other = await rt.projects.register({repoPath:await makeRepo(dir,'other')},'test');
      expect(rt.projectLead.get(project.id).policy.agentId).toBeNull();
      const owner = first.mappedIds.agents['agent-ci-sentinel']!;
      rt.projectLead.update(project.id,{agentId:owner,autonomy:'approval',instructions:'Business owner; technical owner remains on delivery tasks.',expectedRevision:0},'test');
      expect(rt.projectLead.get(project.id).policy.agentId).toBe(owner);
      expect(rt.projectLead.get(other.id).policy.agentId).toBeNull();
      expect(() => rt.projectLead.update(project.id,{agentId:owner,autonomy:'approval',instructions:'stale',expectedRevision:0},'test')).toThrow();
      const workflow = rt.workflows.get(first.mappedIds.workflows['workflow-ci-research']!);
      expect(workflow.steps[2]!.lead).toBe(owner);
      expect(workflow.steps.every(s => s.gate)).toBe(true);
    } finally { rt.close(); }
  });
});
