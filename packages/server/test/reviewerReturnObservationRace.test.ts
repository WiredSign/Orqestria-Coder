/** Catalog return can race the initial no-engine result, before its durable checkpoint exists. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let opened: { rt: Runtime; dir: string } | undefined;
afterEach(() => { if (opened) { opened.rt.close(); cleanup(opened.dir); opened = undefined; } });

it('retains the wait when a returned catalog overtakes the original missing-model result', async () => {
  const dir = scratchDir();
  let returned = false;
  const providers = new ProviderHealthService({ cwd: dir, probeFn: fakeProbe, listModelsFn: async (adapter, cwd) => {
    const list = { ...await fakeListModels!(adapter, cwd), source: 'live' as const };
    return adapter.id === 'codex' && !returned ? { ...list, models: [], options: [] } : list;
  } });
  const backend = new ScriptedBackend({ script: async request => {
    if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'checked', findings: [] }) };
    writeFileSync(join(request.cwd, 'report.txt'), 'The original accepted report.\n');
    return { answer: 'Report written.' };
  } });
  const rt = makeRuntime(dir, {}, { backend, providers });
  opened = { rt, dir };
  await providers.get();
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const lead = rt.agents.create({ name: 'Report writer', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus' }, 'test');
  const reviewer = rt.agents.create({ name: 'Data verifier', role: 'Reviewer', provider: 'codex', preferredModel: 'gpt-6-astra' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Verify the data report',
    acceptance: ['Preserve the accepted report and verify it independently'],
    runPolicy: { models: { [reviewer.id]: { provider: 'codex', model: 'gpt-6-astra', effort: null } } },
  }, 'test');
  rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [reviewer.id] } }, 'test');
  const models = providers.models.bind(providers);
  providers.models = async (provider, force) => {
    const observation = await models(provider, force);
    if (provider === 'codex' && !returned) {
      returned = true;
      // Publish a newer positive observation before the original caller handles its empty list.
      await models(provider, true);
    }
    return observation;
  };
  await rt.orchestrator.recover().orphansStopped;
  await rt.orchestrator.start(item.id, 'test');
  await rt.orchestrator.waitForIdle();
  const before = rt.orchestrator.latestRun(item.id)!;
  expect(before.blockedDetail).toMatchObject({ code: 'no_engine' });
  const attempt = rt.orchestrator.attempts(before.id).find(value => value.phase === 'implementation')!;
  expect(providers.cachedModels('codex')).toMatchObject({ source: 'live', models: expect.arrayContaining(['gpt-6-astra']) });
  expect(attempt.selection.reviewerRouteWaits).toMatchObject([{ agentId: reviewer.id }]);
  rt.orchestrator.resumeFollowups(Date.now() + 31_000);
  await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.latestRun(item.id)).toMatchObject({ id: before.id, state: 'completed', budget: before.budget });
  expect(rt.orchestrator.attempts(before.id).find(value => value.phase === 'implementation')).toMatchObject({ id: attempt.id, artifactId: attempt.artifactId });
  expect(backend.calls.filter(call => call.role === 'lead')).toHaveLength(1);
  expect(backend.calls.filter(call => call.role === 'reviewer')).toHaveLength(1);
});
