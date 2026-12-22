import { afterEach, expect, it, vi } from 'vitest';
import { catalogMetadata, createCatalogFixture } from './catalogFixture.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';
import { containsDatabase } from '../src/launch/workspace.ts';
import type { Runtime } from '../src/runtime.ts';

const fixtures: Array<{ dir: string; rt: Runtime }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { dir, rt } of fixtures.splice(0)) {
    rt.close();
    // In-memory fixtures need no database deletion; retain any unexpected database files.
    if (!await containsDatabase(dir)) cleanup(dir);
  }
});
function setup() {
  const dir = scratchDir();
  const rt = makeRuntime(dir, { dbPath: ':memory:' });
  fixtures.push({ dir, rt });
  return { dir, rt };
}

it('retains a reusable project template without creating a project or activating its dependencies', async () => {
  const source = setup();
  const f = await createCatalogFixture(source.rt, source.dir);
  const bundle = await source.rt.catalog.export({ kind: 'project', id: f.project.id, package: catalogMetadata('project'), agentIds: [f.agents[0]!.id], workflowIds: [f.workflow.key] });
  const { rt, dir } = setup();
  const before = { projects: rt.projects.list(), agents: rt.agents.list(), skills: rt.skills.list() };
  const preview = await rt.catalog.preview({ bundle });
  const request = { previewId: preview.previewId, confirm: true, templateOnly: true };
  const receipt = await rt.catalog.install(request, 'test');
  expect(rt.projects.list()).toEqual(before.projects);
  expect(rt.agents.list()).toEqual(before.agents);
  expect(rt.skills.list()).toEqual(before.skills);
  expect(rt.catalog.library().templates).toEqual([{ id: receipt.root, package: bundle.package }]);
  expect(await rt.catalog.install(request, 'test')).toEqual(receipt);
  const stored = await rt.catalog.preview({ templateId: receipt.root });
  const instance = await rt.catalog.install({ previewId: stored.previewId, confirm: true, project: { name: 'explicit-project', parentPath: dir } }, 'person');
  expect(rt.projects.get(instance.root).name).toBe('explicit-project');
});

it.each(['before install', 'after avatar preparation'])('refuses a revoked capability %s before committing entities', async (when) => {
  const source = setup();
  const f = await createCatalogFixture(source.rt, source.dir);
  const bundle = await source.rt.catalog.export({ kind: 'agent', id: f.agents[0]!.id, package: catalogMetadata('agent') });
  const { rt } = setup();
  const before = rt.agents.list();
  const preview = await rt.catalog.preview({ bundle });
  let revoked = when === 'before install';
  const save = rt.avatars.save.bind(rt.avatars);
  vi.spyOn(rt.avatars, 'save').mockImplementation(async (...args) => { const result = await save(...args); revoked = true; return result; });
  await expect(rt.catalog.install({ previewId: preview.previewId, confirm: true }, 'test', () => {
    if (revoked) throw new Error('revoked capability');
  })).rejects.toThrow('revoked capability');
  expect(rt.agents.list()).toEqual(before);
  expect(rt.catalog.library().installations).toEqual([]);
});
