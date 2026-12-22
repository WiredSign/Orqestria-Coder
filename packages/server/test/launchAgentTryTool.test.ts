import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { ROADMAP_RUN_TOKEN_ENV } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });

/** A tiny app the recipe starts: it answers with the status its argument names. */
const APP = "require('node:http').createServer((q,s)=>{s.statusCode=Number(process.argv[2]);s.end('hi')}).listen(Number(process.env.PORT),'127.0.0.1')";

describe('the try_launch agent tool', () => {
  it('starts the task folder\'s own recipe the way Open does, and hands a failure back to the agent that can then fix it', async () => {
    const dir = scratchDir();
    const seen: { tools?: string[]; none?: unknown; failed?: unknown; answered?: unknown; foreign?: unknown; kept?: unknown; copies?: string[]; reviewerTools?: string[] } = {};
    let rt: Runtime;
    let first = true;
    const write = (cwd: string, status: number) => {
      mkdirSync(join(cwd, '.orqestria'), { recursive: true });
      writeFileSync(join(cwd, 'app.cjs'), APP);
      writeFileSync(join(cwd, '.orqestria', 'launch.json'), JSON.stringify({
        url: 'http://127.0.0.1:{port}/',
        // A step that takes a moment: the agent goes on editing while it runs.
        steps: [{ id: 'build', run: ['node', '-e', 'setTimeout(() => {}, 1500)'] }],
        services: [{ id: 'web', kind: 'web', run: ['node', 'app.cjs', String(status)], ready: { http: 'http://127.0.0.1:{port}/' } }],
        env: { PORT: '{port}' },
        readyTimeoutSeconds: 5,
      }));
    };
    const backend = new ScriptedBackend({ script: async (request) => {
      if (request.role === 'reviewer') {
        const token = request.mcp?.env?.[ROADMAP_RUN_TOKEN_ENV]
          ?? ((request.mcp?.claude?.definitions.orqestria_roadmap as { headers?: { Authorization?: string } } | undefined)?.headers?.Authorization ?? '').replace(/^Bearer /, '');
        const ctx = rt.roadmapAgent.contextFor(token);
        if (ctx && !seen.reviewerTools) {
          const listed = await rt.roadmapAgent.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } };
          seen.reviewerTools = listed.result.tools.map((tool) => tool.name);
        }
        return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
      }
      if (request.mode === 'workspace_write' && first) {
        first = false;
        const token = request.mcp?.env?.[ROADMAP_RUN_TOKEN_ENV]
          ?? ((request.mcp?.claude?.definitions.orqestria_roadmap as { headers?: { Authorization?: string } } | undefined)?.headers?.Authorization ?? '').replace(/^Bearer /, '');
        const ctx = rt.roadmapAgent.contextFor(token)!;
        const listed = await rt.roadmapAgent.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } };
        seen.tools = listed.result.tools.map((tool) => tool.name);
        const status = async () => {
          const { tryId } = await rt.roadmapAgent.call(ctx, 'try_launch', {}) as { tryId: string };
          return rt.roadmapAgent.call(ctx, 'launch_status', { tryId });
        };
        seen.none = await status();
        // A recipe whose app answers with a server error: not ready, and the agent is told so.
        write(request.cwd, 500);
        seen.failed = await status();
        write(request.cwd, 200);
        const { tryId } = await rt.roadmapAgent.call(ctx, 'try_launch', {}) as { tryId: string };
        // While the try's step runs, the agent changes a tracked file and adds a new one: both must stay.
        await new Promise((r) => setTimeout(r, 800));
        writeFileSync(join(request.cwd, 'README.md'), 'edited during the try\n');
        writeFileSync(join(request.cwd, 'feature.js'), 'export const added = true;\n');
        seen.answered = await rt.roadmapAgent.call(ctx, 'launch_status', { tryId });
        seen.kept = [readFileSync(join(request.cwd, 'README.md'), 'utf8'), existsSync(join(request.cwd, 'feature.js')), existsSync(join(request.cwd, '.orqestria', 'launch.json'))];
        seen.copies = readdirSync(join(rt.config.worktreeRoot, ctx.projectId)).filter((name) => name.startsWith('_agent-try-'));
        seen.foreign = await rt.roadmapAgent.call(ctx, 'launch_status', { tryId: 'not-a-try' }).catch((error: unknown) => (error as { code?: string }).code);
      }
      return { answer: 'done' };
    } });
    rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    rt.roadmapAgent.listening(4317);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    for (const [name, provider] of [['Leo', 'codex'], ['Maya', 'claude-code'], ['Nova', 'antigravity']] as const) {
      rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
    }
    const item = rt.workItems.create({ projectId: project.id, title: 'Make it openable', description: 'Make Open work.', type: 'task', template: 'small' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();

    expect(seen.tools).toEqual(expect.arrayContaining(['try_launch', 'launch_status']));
    // A reviewer may try it too (it changes nothing), but never prepares an environment.
    expect(seen.reviewerTools).toEqual(expect.arrayContaining(['try_launch', 'launch_status']));
    expect(seen.reviewerTools).not.toContain('prepare_environment');
    // Without a recipe the agent is told where it goes and how it looks, only now that it needs it.
    expect(seen.none).toMatchObject({ state: 'not_started', recipeFile: '.orqestria/launch.json', recipeFormat: expect.stringContaining('`environment`') });
    expect(seen.answered).not.toHaveProperty('recipeFormat');
    expect(seen.failed).toMatchObject({ state: 'failed', failed: 'web' });
    expect(String((seen.failed as { report: string }).report)).toMatch(/500/);
    expect(seen.answered).toMatchObject({ state: 'answered', status: 200 });
    expect(seen.foreign).toBe('not_found');
    expect(seen.kept).toEqual(['edited during the try\n', true, true]);
    // The try ran in a copy of the folder, which is gone again.
    expect(seen.copies).toEqual([]);
    // The answered try is what Orqestria saw itself: it proves the work like a Preview, the failed ones prove nothing.
    // Proof made before a later round changed the work stays listed, marked invalidated; the run's own Preview then proves it again.
    const evidence = rt.workItems.get(item.id).evidence.filter((entry) => entry.kind === 'preview');
    const content = (ref: string) => (rt.db.prepare('SELECT content FROM artifacts WHERE id = ?').get(ref) as { content: string }).content;
    const tries = evidence.filter((entry) => /answered with HTTP 200/.test(content(entry.ref)));
    expect(tries).toHaveLength(1);
    expect(tries[0]).toMatchObject({ criterion: null, by: 'orchestrator' });
    expect(evidence.filter((entry) => /HTTP 500/.test(content(entry.ref)))).toEqual([]);
    // Nothing of the tries keeps running.
    expect(rt.db.prepare("SELECT COUNT(*) AS n FROM launch_environments WHERE state IN ('preparing','running')").get()).toEqual({ n: 0 });
  }, 120_000);
});
