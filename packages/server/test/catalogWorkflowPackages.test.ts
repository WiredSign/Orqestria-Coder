import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportWorkflowCatalog } from '../../../scripts/exportWorkflowCatalog.ts';
import { describe, expect, it } from 'vitest';
import { buildWorkflowCatalog } from '../src/catalog/workflowPackages.ts';
import { curatedJson } from '../src/catalog/curated.ts';
import { validateBundle } from '../src/catalog/bundle.ts';
import { builtinAgentProfile, builtinAgentSkills, builtinAgentSlug, verifiedBuiltinEntities } from '../src/catalog/builtins.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { BUILT_IN_KEYS, builtInWorkflow, resolveStep, validateWorkflow } from '../src/workflow/steps.ts';
import { PHASES } from '../src/workflow/templates.ts';

describe('configured public workflow packages', () => {
  it('ships all five workflows with appropriate leads, independent reviewers, exact portraits and complete skill dependencies', () => {
    const packages = buildWorkflowCatalog();
    expect(packages).toHaveLength(5);
    const expectedLeads: Record<string, string> = { planning: 'Orion', specification: 'Focus', design: 'Orion', implementation_plan: 'Orion', implementation: 'Leo', documentation: 'Cleo', diagnosis: 'Atlas', fix_plan: 'Orion', fix: 'Leo', investigation: 'Radar', decision: 'Orion' };
    for (const { bundle, editorial } of packages) {
      expect(validateBundle(bundle)).toEqual(bundle);
      expect(bundle.entities.agents.length).toBeGreaterThan(1);
      expect(bundle.entities.skills.length).toBeGreaterThan(2);
      const root = bundle.entities.workflows[0]!;
      const key = BUILT_IN_KEYS.find(key => bundle.package.id === `orqestria-workflow-${key}`)!;
      expect(root.definition.steps.map(step => step.type)).toEqual(builtInWorkflow(key).steps.map(step => step.type));
      expect(root.definition.defaultFor).toEqual([]);
      // A configured import must not masquerade as the app's automatic built-in workflow.
      expect(verifiedBuiltinEntities(bundle).has(root.id)).toBe(false);
      const members = new Set<string>();
      for (const step of root.definition.steps) {
        if (PHASES[step.type].mode === 'none') {
          expect(step.lead).toBeUndefined();
          expect(step.reviewerIds).toBeUndefined();
          continue;
        }
        const lead = bundle.entities.agents.find(a => a.id === step.lead)!;
        expect(lead.profile.name).toBe(expectedLeads[step.type]);
        members.add(lead.id);
        expect(step.skillIds!.length).toBeGreaterThan(0);
        for (const id of step.skillIds!) expect(bundle.entities.skills.some(s => s.id === id)).toBe(true);
        expect(step.reviewerIds).toHaveLength(resolveStep(step.type, step).reviewers);
        for (const id of step.reviewerIds!) {
          const reviewer = bundle.entities.agents.find(a => a.id === id)!;
          expect(reviewer.profile.provider).not.toBe(lead.profile.provider);
          members.add(id);
        }
      }
      expect(new Set(bundle.entities.agents.map(a => a.id))).toEqual(members);
      for (const agent of bundle.entities.agents) {
        const source = DEFAULT_TEAM.find(a => `agent-${builtinAgentSlug(a.name)}` === agent.id)!;
        expect(agent.profile).toEqual(builtinAgentProfile(source));
        expect(agent.skills).toEqual(builtinAgentSkills(source));
        expect(bundle.blobs[agent.avatar.blob]).toBeTruthy();
        for (const assignment of agent.skills) expect(bundle.entities.skills.some(s => s.id === assignment.skillId)).toBe(true);
      }
      for (const locale of ['en', 'hu', 'de'] as const) {
        expect(editorial[locale].readme).toContain('Orqestria');
        for (const agent of bundle.entities.agents) expect(editorial[locale].readme).toContain(agent.profile.name);
      }
      const validation = validateWorkflow(root.definition, `configured-${key}`, {
        agents: bundle.entities.agents.map(a => ({ id: a.id, name: a.profile.name, provider: a.profile.provider, active: true })),
        skills: bundle.entities.skills.map(s => ({ id: s.id, usable: true })), knownModels: {}, otherWorkflows: BUILT_IN_KEYS.map(key => ({ key, ...builtInWorkflow(key) })), projectsWithoutTests: [], projectsWithoutAffected: [],
      });
      expect(validation.problems).toEqual([]);
    }
  }, 30_000);

  it('exports exact companion profiles for every workflow member', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-export-'));
    try {
      const manifest = exportWorkflowCatalog(directory);
      const bundles = manifest.packages.map(entry => validateBundle(JSON.parse(readFileSync(join(directory, entry.file), 'utf8'))));
      const workflows = bundles.filter(bundle => bundle.package.kind === 'workflow');
      expect(workflows).toHaveLength(5);
      for (const workflow of workflows) for (const member of workflow.entities.agents) {
        const profile = bundles.find(bundle => bundle.package.kind === 'agent' && bundle.package.root === member.id);
        expect(profile?.entities.agents.find(agent => agent.id === member.id)).toEqual(member);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 30_000);

  it('is reproducible and leaves automatic built-in defaults unchanged', () => {
    const before = BUILT_IN_KEYS.map(builtInWorkflow);
    expect(curatedJson(buildWorkflowCatalog())).toBe(curatedJson(buildWorkflowCatalog()));
    expect(BUILT_IN_KEYS.map(builtInWorkflow)).toEqual(before);
  }, 30_000);
});
