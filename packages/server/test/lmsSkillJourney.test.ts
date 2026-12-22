import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { validateBundle } from '../src/catalog/bundle.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const REQUEST = 'Építs nekem egy komplett online oktatási rendszert tananyagokkal, vizsgákkal, fizetéssel és tanúsítványokkal';
const REQUIRED = ['lms-domain-modeling', 'testing-discipline', 'learning-content-production', 'lms-commerce-enrolment', 'learning-progress-assessment'];
const runtimes: Runtime[] = [];
// Retain fixture data and repositories for inspection/recovery. No database deletion is authorized.
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });

async function installed() {
  const dir = scratchDir();
  // Scripted responses prove the runtime's prompt/selection path only, not generated LMS quality.
  const backend = new ScriptedBackend({ script: async (request) => {
    if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'fixture review', findings: [] }) };
    if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, `${request.phase}.txt`), 'Runtime integration fixture only.\n');
    return { answer: `# ${request.phase}\n\nRuntime integration fixture only.` };
  } });
  const rt = makeRuntime(dir, {}, { backend, builtinSkillDir: null, skillHomeDir: join(dir, 'skill-home') });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const entry = buildBuiltinCatalog().find(({ bundle }) => bundle.package.id === 'orqestria-agent-liora')!;
  const bundle = validateBundle(JSON.parse(JSON.stringify(entry.bundle)));
  const preview = await rt.catalog.preview({ bundle });
  const receipt = await rt.catalog.install({ previewId: preview.previewId, confirm: true }, 'test');
  const ids = Object.values(receipt.mappedIds.skills);
  rt.skills.activate(project.id, ids, 'test');
  const skillIds = ids.filter(id => REQUIRED.slice(2).includes(rt.skills.get(id).name));
  const choose = () => rt.skills.select({ agentId: receipt.root, projectId: project.id, phase: 'implementation', skillIds });
  return { rt, backend, bundle, project, receipt, ids, skillIds, choose };
}

describe('Hungarian LMS skill delivery from exported catalog to execution', () => {
  it('requires trust after import, then loads the complete task-specific bundle without truncation', async () => {
    const { rt, bundle, receipt, ids, skillIds, choose } = await installed();
    expect(bundle.entities.skills).toHaveLength(9);
    expect(ids.every((id) => rt.skills.get(id).trust === 'untrusted')).toBe(true);
    expect(choose().selected).toEqual([]);
    for (const id of ids) rt.skills.setTrust(id, 'trusted', 'test');

    const selection = choose();
    expect(selection.selected.map((skill) => skill.name).sort()).toEqual([...REQUIRED].sort());
    expect(selection.selected.filter((skill) => skill.mode === 'dynamic')).toHaveLength(3);
    expect(selection.selected.reduce((sum, skill) => sum + skill.body.length, 0)).toBeLessThanOrEqual(20_000);
    for (const skill of selection.selected) {
      expect(skill.body).not.toContain('[… truncated]');
      expect(skill.body).toContain(rt.skills.get(skill.skillId).body);
    }

    const exported = validateBundle(await rt.catalog.export({ kind: 'agent', id: receipt.root, package: {
      id: 'liora-journey-roundtrip', version: '1.0.0', name: 'Liora journey', description: 'Local verification', readme: '', requirements: [],
    } }));
    expect(exported.entities.skills.map((skill) => skill.name).sort()).toEqual(bundle.entities.skills.map((skill) => skill.name).sort());
    expect(exported.blobs).toEqual(bundle.blobs);
  }, 30_000);

  it('records and passes the selected bodies to a real orchestrator execution', async () => {
    const { rt, backend, project, receipt, ids, skillIds } = await installed();
    for (const id of ids) rt.skills.setTrust(id, 'trusted', 'test');
    const reviewer = rt.agents.create({ name: 'Journey reviewer', role: 'Code reviewer', provider: 'codex' }, 'test');
    const workflow = rt.workflows.get('small');
    const input = { ...workflow, steps: workflow.steps.map((step) => ({
      ...step, lead: receipt.root,
      ...(step.type === 'testing' ? {} : { reviewerCount: 1, reviewerIds: [reviewer.id] }),
    })) };
    expect(rt.workflows.check(input, 'small').problems).toEqual([]);
    rt.workflows.save('small', input, workflow.version, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: REQUEST, runPolicy: { skillIds },
      acceptance: ['A tanuló vásárlás után leckét végez, vizsgázik és tanúsítványt kap.'],
    }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(run.state).toBe('completed');
    const attempt = rt.orchestrator.attempts(run.id).find((candidate) => candidate.phase === 'implementation')!;
    expect(attempt.leadAgentId).toBe(receipt.root);
    const summaries = attempt.selection.skills as Record<string, { selected: Array<{ skillId: string; name: string; contentHash: string }> }>;
    const selected = summaries[receipt.root]!.selected;
    expect(selected.map((skill) => skill.name).sort()).toEqual([...REQUIRED].sort());
    const request = backend.calls.find((call) => call.phase === 'implementation' && call.role === 'lead')!;
    for (const skill of selected) {
      const stored = rt.skills.get(skill.skillId);
      expect(skill.contentHash).toBe(stored.contentHash);
      expect(request.prompt).toContain(stored.body);
    }
    // The small workflow keeps documentation inside implementation (no separate step).
    expect(rt.orchestrator.attempts(run.id).map((candidate) => candidate.phase)).toEqual(['implementation', 'testing']);
  }, 30_000);
});
