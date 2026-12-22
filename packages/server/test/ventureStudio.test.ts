import { describe, expect, it } from 'vitest';
import { buildVentureStudioCatalog } from '../src/catalog/ventureStudio.ts';
import { validateBundle } from '../src/catalog/bundle.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { makeRuntime, makeRepo, scratchDir } from './helpers.ts';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

describe('Startup Venture Studio pack', () => {
  it('contains six distinct GPT agents, ten skills and an approval-gated research workflow', () => {
    const entries = buildVentureStudioCatalog();
    expect(entries).toHaveLength(1);
    const { bundle, editorial } = entries[0]!;
    expect(validateBundle(bundle)).toEqual(bundle);
    expect(bundle.entities.agents.map(a => a.profile.name)).toEqual(['Lucian','Amelie','Quentin','Beatrice','Rafael','Daphne']);
    expect(bundle.entities.skills).toHaveLength(10);
    expect(bundle.entities.workflows).toHaveLength(1);
    expect(bundle.entities.workflows[0]!.definition.defaultFor).toEqual([]);
    for (const step of bundle.entities.workflows[0]!.definition.steps) expect(step.gate).toBe(true);
    for (const a of bundle.entities.agents) {
      expect(DEFAULT_TEAM.some(old => old.name.toLowerCase() === a.profile.name.toLowerCase())).toBe(false);
      expect(a.profile.provider).toBe('codex');
      expect(a.profile.preferredModel).toBe('astra');
      expect(a.profile.fallbackEngines).toEqual([]);
    }
    for (const locale of ['en','hu','de'] as const) expect(editorial[locale].readme).toContain('Lucian');
    expect(buildVentureStudioCatalog()).toEqual(entries);
  });
  it('imports all resources, reuses repeat imports and binds one explicit owner without touching other projects', async () => {
    const dir = scratchDir(), rt = makeRuntime(dir); // Retain DB fixtures.
    try {
      const bundle = buildVentureStudioCatalog()[0]!.bundle;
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
      const owner = first.mappedIds.agents['agent-studio-venture']!;
      rt.projectLead.update(project.id,{agentId:owner,autonomy:'approval',instructions:'Business owner; technical owner remains on delivery tasks.',expectedRevision:0},'test');
      expect(rt.projectLead.get(project.id).policy.agentId).toBe(owner);
      expect(rt.projectLead.get(other.id).policy.agentId).toBeNull();
      expect(() => rt.projectLead.update(project.id,{agentId:owner,autonomy:'approval',instructions:'stale',expectedRevision:0},'test')).toThrow();
      const workflow = rt.workflows.get(first.mappedIds.workflows['workflow-studio-research']!);
      expect(workflow.steps[1]!.lead).toBe(owner);
      expect(workflow.steps.every(s => s.gate)).toBe(true);
    } finally { rt.close(); }
  });
});
