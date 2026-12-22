import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const cooperative = (lead?: ScriptFn): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (lead) return lead(req);
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase}\n\nContent.` };
};

async function setup(script: ScriptFn) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }), arenaProtocol: 'fixture' });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const team: Array<Partial<Agent> & { name: string; provider: Agent['provider'] }> = [
    { name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code' },
    { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' },
  ];
  for (const a of team) rt.agents.create({ role: 'Engineer', ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  return { rt, project };
}

/** A process group that is not running: the CLI was started and is gone with the runtime. */
const GONE_PGID = 2_000_000_000;

describe('a write cut off by a restart', () => {
  it('is queued again, not held for a person, when its CLI never started', async () => {
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => { reached = r; });
    // The runtime dies after the execution row was written and before the CLI spawned (no onSpawn, no pgid).
    const { rt, project } = await setup(cooperative((req) => (req.phase === 'implementation' ? (reached(), new Promise(() => {})) : { answer: 'done' })));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await reachedP;
    const backend = new ScriptedBackend({ script: cooperative() });
    const rt2 = makeRuntime(dir!, {}, { backend, arenaProtocol: 'fixture' });
    runtimes.push(rt2);
    const { requeued } = rt2.orchestrator.recover();
    await rt2.orchestrator.waitForIdle();
    expect(requeued).toHaveLength(1);
    const run = rt2.orchestrator.latestRun(item.id)!;
    expect(run.blockedDetail?.code).not.toBe('recovery_required');
    expect(rt2.orchestrator.attempts(run.id).some((a) => a.selection.recoveryRequired === true)).toBe(false);
    expect(backend.calls.some((c) => c.role === 'lead' && c.phase === 'implementation')).toBe(true);
  });

  it('stays held when its CLI had started', async () => {
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => { reached = r; });
    const { rt, project } = await setup(cooperative((req) => {
      if (req.phase !== 'implementation') return { answer: 'done' };
      req.onSpawn?.(GONE_PGID);
      reached();
      return new Promise(() => {});
    }));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await reachedP;
    const backend = new ScriptedBackend({ script: cooperative() });
    const rt2 = makeRuntime(dir!, {}, { backend, arenaProtocol: 'fixture' });
    runtimes.push(rt2);
    const { requeued } = rt2.orchestrator.recover();
    await rt2.orchestrator.waitForIdle();
    expect(requeued).toHaveLength(0);
    expect(rt2.orchestrator.latestRun(item.id)).toMatchObject({ state: 'blocked', blockedDetail: { code: 'recovery_required' } });
  });
});
