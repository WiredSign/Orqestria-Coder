import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EnvironmentManager, PrepareJob } from '../src/environment/manager.ts';
import type { EnvironmentRequirements } from '../src/environment/requirements.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { ROADMAP_RUN_TOKEN_ENV } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });

describe('the prepare_environment agent tool', () => {
  it('prepares what the task folder declares, for that task only, and reports the job', async () => {
    const dir = scratchDir();
    const started: Array<{ owner: string; needs: EnvironmentRequirements; cwd: string }> = [];
    const jobs = new Map<string, PrepareJob>();
    const environments: Pick<EnvironmentManager, 'resolve' | 'prepare' | 'start' | 'job' | 'binForCwd'> = {
      resolve: async () => ({ key: 'k', matches: [], gap: [], offer: null, unsatisfiable: [] }),
      prepare: async () => ({ bin: '/x', resolution: { key: 'k', matches: [], gap: [], offer: null, unsatisfiable: [] } }),
      start(owner, needs, cwd) {
        started.push({ owner, needs, cwd });
        const job: PrepareJob = { id: `job-${started.length}`, owner, state: 'done', lines: ['ok'], error: null, bin: '/bin-of-task',
          summary: { matches: [{ name: 'node', source: 'host', version: '24.22.1' }], gap: [], unsatisfiable: [], needsApproval: false } };
        jobs.set(job.id, job);
        return job;
      },
      job: (id) => jobs.get(id) ?? null,
      binForCwd: () => null,
    };
    const seen: { tools?: string[]; prepared?: unknown; status?: unknown; foreign?: unknown; none?: unknown } = {};
    let rt: Runtime;
    let first = true;
    const backend = new ScriptedBackend({ script: async (request) => {
      if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
      if (request.mode === 'workspace_write' && first) {
        first = false;
        const token = request.mcp?.env?.[ROADMAP_RUN_TOKEN_ENV]
          ?? ((request.mcp?.claude?.definitions.orqestria_roadmap as { headers?: { Authorization?: string } } | undefined)?.headers?.Authorization ?? '').replace(/^Bearer /, '');
        const ctx = rt.roadmapAgent.contextFor(token)!;
        const listed = await rt.roadmapAgent.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } };
        seen.tools = listed.result.tools.map((tool) => tool.name);
        seen.none = await rt.roadmapAgent.call(ctx, 'prepare_environment', {});
        mkdirSync(join(request.cwd, '.orqestria'), { recursive: true });
        writeFileSync(join(request.cwd, '.orqestria', 'launch.json'), JSON.stringify({ environment: { tools: [{ name: 'node', version: '24' }] } }));
        seen.prepared = await rt.roadmapAgent.call(ctx, 'prepare_environment', {});
        seen.status = await rt.roadmapAgent.call(ctx, 'environment_status', { jobId: 'job-1' });
        jobs.set('job-foreign', { ...jobs.get('job-1')!, id: 'job-foreign', owner: 'task:someone-else' });
        seen.foreign = await rt.roadmapAgent.call(ctx, 'environment_status', { jobId: 'job-foreign' }).catch((error: unknown) => (error as { code?: string }).code);
      }
      return { answer: 'done' };
    } });
    rt = makeRuntime(dir, {}, { backend, environments }); runtimes.push(rt);
    rt.roadmapAgent.listening(4317);
    // The project's own settings declare tools too: the tool must still read only the task folder's file.
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { launch: { environment: { tools: [{ name: 'php' }] } } } }, 'test');
    for (const [name, provider] of [['Leo', 'codex'], ['Maya', 'claude-code'], ['Nova', 'antigravity']] as const) {
      rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
    }
    const item = rt.workItems.create({ projectId: project.id, title: 'Build the app', description: 'Make it run.', type: 'task', template: 'small' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(seen.tools).toEqual(expect.arrayContaining(['prepare_environment', 'environment_status']));
    expect(seen.none).toMatchObject({ state: 'none' });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ owner: `task:${item.id}`, needs: { tools: [{ name: 'node', version: '24' }], services: [] } });
    expect(started[0]!.cwd).toBe(rt.worktrees.forWorkItem(item.id)!.path);
    expect(seen.prepared).toMatchObject({ jobId: 'job-1', state: 'done', summary: { matches: [{ name: 'node', source: 'host' }] } });
    expect(seen.status).toMatchObject({ jobId: 'job-1', state: 'done' });
    expect(seen.foreign).toBe('not_found');
  }, 120_000);
});
